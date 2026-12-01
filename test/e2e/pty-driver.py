#!/usr/bin/env python3
"""Drive a command in a real pseudo-terminal, the way a person at a keyboard would, and record it.

Reads a JSON plan on stdin:
  {"argv": ["node", "dist/cli.js", "setup"], "env": {...}, "cwd": "...", "cols": 120, "rows": 40,
   "steps": [{"expect": "Which agents", "timeout": 20}, {"send": " "}, {"sleep": 0.2}],
   "cast": "/path/session.cast", "exitTimeout": 20}

"expect" waits until the text appears in the output after the previous match, with escape codes removed.
"send" types the text into the terminal. Each step runs only after the one before it succeeded.

Writes JSON to stdout:
  {"exitCode": 0, "signal": null, "error": null, "screen": "<all output, escape codes removed>"}

The cast file is asciicast v2, the format asciinema records and plays (`asciinema play session.cast`).
Python's pty module works on Linux and macOS, so this needs no native Node module.
"""
import codecs
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

ESCAPES = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]")


def plain(text):
    return ESCAPES.sub("", text).replace("\r", "")


def main():
    plan = json.load(sys.stdin)
    cols, rows = int(plan.get("cols", 120)), int(plan.get("rows", 40))

    pid, fd = pty.fork()
    if pid == 0:
        # Child: size the terminal before the program reads it, then become the program.
        fcntl.ioctl(sys.stdout.fileno(), termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        if plan.get("cwd"):
            os.chdir(plan["cwd"])
        os.execvpe(plan["argv"][0], plan["argv"], plan["env"])

    start = time.time()
    events = []
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    output = []
    closed = False

    def pump(seconds):
        """Read whatever the program writes for up to `seconds`. Returns False once the terminal closes."""
        nonlocal closed
        if closed:
            return False
        ready, _, _ = select.select([fd], [], [], max(seconds, 0))
        if not ready:
            return True
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b""
        if not data:
            closed = True
            return False
        text = decoder.decode(data)
        if text:
            events.append([round(time.time() - start, 6), "o", text])
            output.append(text)
        return True

    error = None
    matched_to = 0
    for step in plan.get("steps", []):
        if "expect" in step:
            needle = step["expect"]
            deadline = time.time() + float(step.get("timeout", 20))
            while True:
                screen = plain("".join(output))
                at = screen.find(needle, matched_to)
                if at != -1:
                    matched_to = at + len(needle)
                    break
                if time.time() > deadline or not pump(min(0.1, deadline - time.time())):
                    if time.time() <= deadline:
                        error = "the program exited before printing %r" % needle
                    else:
                        error = "timed out after %ss waiting for %r" % (step.get("timeout", 20), needle)
                    break
            if error:
                break
        elif "send" in step:
            os.write(fd, step["send"].encode())
            events.append([round(time.time() - start, 6), "i", step["send"]])
            # Let the program draw its reaction before the next key, as a person would.
            end = time.time() + float(step.get("pause", 0.15))
            while time.time() < end and pump(end - time.time()):
                pass
        elif "sleep" in step:
            end = time.time() + float(step["sleep"])
            while time.time() < end and pump(end - time.time()):
                pass

    if error:
        os.kill(pid, signal.SIGTERM)
    deadline = time.time() + float(plan.get("exitTimeout", 20))
    status = None
    while status is None:
        done, st = os.waitpid(pid, os.WNOHANG)
        if done:
            status = st
            break
        if time.time() > deadline:
            if not error:
                error = "the program did not exit within %ss" % plan.get("exitTimeout", 20)
            os.kill(pid, signal.SIGKILL)
            _, status = os.waitpid(pid, 0)
            break
        pump(0.1)
    while pump(0.05):
        pass
    os.close(fd)

    if plan.get("cast"):
        with open(plan["cast"], "w", encoding="utf-8") as f:
            header = {"version": 2, "width": cols, "height": rows, "timestamp": int(start), "env": {"TERM": plan["env"].get("TERM", "")}}
            f.write(json.dumps(header) + "\n")
            for e in events:
                f.write(json.dumps(e, ensure_ascii=False) + "\n")

    json.dump(
        {
            "exitCode": os.WEXITSTATUS(status) if os.WIFEXITED(status) else None,
            "signal": os.WTERMSIG(status) if os.WIFSIGNALED(status) else None,
            "error": error,
            "screen": plain("".join(output)),
        },
        sys.stdout,
    )


if __name__ == "__main__":
    main()
