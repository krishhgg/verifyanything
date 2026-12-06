"""The scheduler: reads a jobs file, starts each job on time, and logs every run."""
import fcntl
import json
import math
import os
import signal
import subprocess
import threading
import time
import tomllib
from dataclasses import dataclass
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from .expr import Cron, latest_between, next_after

OUTPUT_LIMIT = 64 * 1024
DEFAULT_LOG_MAX = 1024 * 1024


class ConfigError(Exception):
    pass


class AlreadyRunning(Exception):
    pass


@dataclass
class Job:
    name: str
    cron: Cron
    command: str
    timeout: float | None
    catch_up: bool


def iso(dt):
    return dt.isoformat(timespec="seconds")


def utcnow():
    return datetime.now(timezone.utc)


def local_zone():
    """The machine's time zone with its daylight-saving rules: from TZ, else from /etc/localtime."""
    tz = os.environ.get("TZ", "")
    name = tz[1:] if tz.startswith(":") else tz
    candidates = [name] if name else []
    real = os.path.realpath("/etc/localtime")
    if not name and "zoneinfo/" in real:
        candidates.append(real.split("zoneinfo/", 1)[1])
    for key in candidates:
        try:
            if os.path.isabs(key):
                with open(key, "rb") as f:
                    return ZoneInfo.from_file(f, key=key)
            return ZoneInfo(key)
        except Exception:
            pass
    if not name:
        try:
            with open("/etc/localtime", "rb") as f:
                return ZoneInfo.from_file(f, key="localtime")
        except OSError:
            pass
    return datetime.now().astimezone().tzinfo


def load_jobs(path):
    try:
        with open(path, "rb") as f:
            data = tomllib.load(f)
    except (OSError, tomllib.TOMLDecodeError) as e:
        raise ConfigError(f"cannot read {path}: {e}") from e
    try:
        tz = ZoneInfo(data["timezone"]) if "timezone" in data else local_zone()
    except Exception as e:
        raise ConfigError(f"unknown time zone {data.get('timezone')!r}") from e
    jobs = []
    if not isinstance(data.get("jobs", {}), dict):
        raise ConfigError("jobs must be a table of jobs, such as [jobs.backup]")
    for name, spec in data.get("jobs", {}).items():
        if not isinstance(spec, dict) or not isinstance(spec.get("schedule"), str) or not isinstance(spec.get("command"), str):
            raise ConfigError(f"job {name} needs a schedule and a command, both written as text in quotes")
        timeout = spec.get("timeout")
        if timeout is not None and (isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0):
            raise ConfigError(f"job {name}: timeout must be a number of seconds above 0, without quotes")
        catch_up = spec.get("catch_up", True)
        if not isinstance(catch_up, bool):
            raise ConfigError(f"job {name}: catch_up must be true or false")
        cron = Cron(spec["schedule"])
        next_after(cron, utcnow(), tz)  # a schedule that never runs, such as 30 February, is refused here
        jobs.append(Job(name, cron, spec["command"], timeout, catch_up))
    log_max = data.get("log_max_bytes", DEFAULT_LOG_MAX)
    if isinstance(log_max, bool) or not isinstance(log_max, int) or log_max <= 0:
        raise ConfigError("log_max_bytes must be a whole number above 0")
    return tz, jobs, log_max


class Log:
    """JSON lines, one per run. When the file reaches max_bytes it moves to <log>.1 and a new file starts."""

    def __init__(self, path, max_bytes):
        self.path = path
        self.max_bytes = max_bytes
        self.lock = threading.Lock()
        self.f = open(path, "a", encoding="utf-8")

    def write(self, entry):
        line = json.dumps(entry, ensure_ascii=False) + "\n"
        with self.lock:
            if os.fstat(self.f.fileno()).st_size >= self.max_bytes:
                self.f.close()
                if os.path.exists(self.path):
                    os.replace(self.path, self.path + ".1")
                self.f = open(self.path, "a", encoding="utf-8")
            self.f.write(line)
            self.f.flush()


class State:
    """The last scheduled time each job ran for, kept in a JSON file across restarts."""

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        try:
            with open(path, encoding="utf-8") as f:
                self.data = json.load(f)
        except FileNotFoundError:
            self.data = {}

    def last(self, name):
        value = self.data.get(name)
        return datetime.fromisoformat(value) if value else None

    def record(self, name, when):
        with self.lock:
            self.data[name] = iso(when)
            tmp = self.path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(self.data, f, indent=2)
            os.replace(tmp, self.path)


class Tail:
    """Keeps only the last `limit` bytes read from a stream, so a job that prints without end uses bounded memory."""

    def __init__(self, limit):
        self.limit = limit
        self.data = bytearray()

    def drain(self, stream):
        with stream:
            while chunk := stream.read1(65536):
                self.data += chunk
                if len(self.data) > self.limit:
                    del self.data[: len(self.data) - self.limit]


def signal_group(proc, sig):
    try:
        os.killpg(proc.pid, sig)
    except ProcessLookupError:
        pass


class Scheduler:
    def __init__(self, jobs_path, state_path=None, log_path=None, out=print):
        self.jobs_path = os.path.abspath(jobs_path)
        folder = os.path.dirname(self.jobs_path)
        self.state_path = state_path or os.path.join(folder, "cronlite.state.json")
        self.log_path = log_path or os.path.join(folder, "cronlite.log")
        self.tz, self.jobs, log_max = load_jobs(self.jobs_path)
        self.out = out
        self.cwd = folder
        self.running = {}
        self.interrupted = set()  # jobs that were still running when cronlite stopped them
        self.workers = set()
        self.stopping = threading.Event()
        self._lock_file = open(self.state_path + ".lock", "a")
        try:
            fcntl.flock(self._lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise AlreadyRunning(f"another cronlite is already running with {self.state_path}") from None
        self.state = State(self.state_path)
        self.log = Log(self.log_path, log_max)

    def start(self, job, scheduled):
        if job.name in self.running:
            self.log.write({"job": job.name, "scheduled": iso(scheduled), "skipped": "the previous run is still going"})
            return
        started = utcnow()
        proc = subprocess.Popen(job.command, shell=True, cwd=self.cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        self.running[job.name] = proc
        self.state.record(job.name, scheduled)
        worker = threading.Thread(target=self._collect, args=(job, scheduled, started, proc), daemon=True)
        self.workers.add(worker)
        worker.start()

    def _collect(self, job, scheduled, started, proc):
        output = Tail(OUTPUT_LIMIT)
        # Read the output while the job runs: a job that fills the pipe would otherwise wait forever.
        reader = threading.Thread(target=output.drain, args=(proc.stdout,), daemon=True)
        reader.start()
        deadline = None if job.timeout is None else time.monotonic() + job.timeout
        try:
            code = proc.wait(timeout=job.timeout)
            # Something the job started in the background may still hold its output open. Until that closes,
            # the run is still going, and the timeout covers it too.
            reader.join(None if deadline is None else max(0.0, deadline - time.monotonic()))
            if reader.is_alive():
                raise subprocess.TimeoutExpired(job.command, job.timeout)
        except subprocess.TimeoutExpired:
            # Stop the whole job, including anything its shell started.
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            code = "timeout"
        reader.join()
        if job.name in self.interrupted:
            code = "stopped"
        text = bytes(output.data).decode("utf-8", "replace")
        self.log.write({"job": job.name, "scheduled": iso(scheduled), "started": iso(started), "finished": iso(utcnow()), "exit": code, "output": text})
        self.running.pop(job.name, None)
        self.workers.discard(threading.current_thread())

    def run(self):
        now = utcnow()
        self.out(f"cronlite: {len(self.jobs)} job(s), times in {self.tz}, log in {self.log_path}")
        upcoming = {}
        for job in self.jobs:
            last = self.state.last(job.name)
            # Missed while cronlite was stopped: run once, for the latest missed time.
            if last is not None and job.catch_up:
                missed = latest_between(job.cron, last, now, self.tz)
                if missed is not None:
                    self.start(job, missed)
            upcoming[job.name] = next_after(job.cron, now, self.tz)
        while not self.stopping.is_set():
            now = utcnow()
            for job in self.jobs:
                due = upcoming[job.name]
                if due > now:
                    continue
                # Fell behind (the computer slept): run once, for the latest time that has passed.
                latest = latest_between(job.cron, due, now, self.tz) or due
                self.start(job, latest)
                upcoming[job.name] = next_after(job.cron, latest, self.tz)
            wait = min(upcoming.values(), default=None)
            delay = 0.5 if wait is None else (wait - utcnow()).total_seconds()
            self.stopping.wait(min(max(delay, 0.005), 0.5))
        # Stopping: stop the jobs still running, and log them before exiting. A job that ignores SIGTERM gets
        # SIGKILL after a grace period.
        for name, proc in list(self.running.items()):
            self.interrupted.add(name)
            signal_group(proc, signal.SIGTERM)
        deadline = time.monotonic() + 5
        for worker in list(self.workers):
            worker.join(timeout=max(0, deadline - time.monotonic()))
        for proc in list(self.running.values()):
            signal_group(proc, signal.SIGKILL)
        for worker in list(self.workers):
            worker.join(timeout=10)

    def stop(self, *_):
        self.stopping.set()
