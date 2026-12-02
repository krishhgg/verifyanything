"""The HTTP service. Run with: python3 -m ratelimiter"""
import json
import math
import signal
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote

from .config import Settings
from .store import Store


class BadRequest(Exception):
    pass


def make_handler(settings, store):
    class Handler(BaseHTTPRequestHandler):
        # A client that opens a connection and sends nothing gives up its thread after this many seconds.
        timeout = 10

        def log_message(self, *args):
            pass

        def _send(self, status, body, headers=None):
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            for k, v in (headers or {}).items():
                self.send_header(k, str(v))
            self.end_headers()
            self.wfile.write(data)

        def _body(self):
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                raise BadRequest("Content-Length must be a number")
            if length < 0 or length > 16 * 1024:
                raise BadRequest("request body too large")
            try:
                body = json.loads(self.rfile.read(length) or b"{}")
            except (ValueError, UnicodeDecodeError):
                raise BadRequest("the body must be JSON")
            if not isinstance(body, dict):
                raise BadRequest("the body must be a JSON object")
            return body

        def _key(self, value):
            if not isinstance(value, str) or not value or len(value) > 200:
                raise BadRequest("key must be a string of 1 to 200 characters")
            return value

        def _route(self):
            if self.command == "GET" and self.path == "/healthz":
                return self._send(200, {"ok": True})
            if self.command == "POST" and self.path == "/v1/check":
                body = self._body()
                key = self._key(body.get("key"))
                cost = body.get("cost", 1)
                if not isinstance(cost, int) or isinstance(cost, bool) or cost < 1:
                    raise BadRequest("cost must be a whole number, at least 1")
                plan, capacity, rate = settings.plan_for(key)
                if cost > capacity:
                    raise BadRequest(f"cost {cost} is more than the {plan} plan's bucket holds ({capacity})")
                allowed, left, retry_after = store.take(key, cost, capacity, rate)
                headers = {"X-RateLimit-Limit": capacity, "X-RateLimit-Remaining": math.floor(left)}
                body = {"allowed": allowed, "plan": plan, "limit": capacity, "remaining": math.floor(left), "retry_after": retry_after}
                if allowed:
                    return self._send(200, body, headers)
                headers["Retry-After"] = retry_after
                return self._send(429, body, headers)
            if self.path.startswith("/v1/buckets/"):
                key = self._key(unquote(self.path[len("/v1/buckets/"):]))
                plan, capacity, rate = settings.plan_for(key)
                if self.command == "GET":
                    tokens = store.peek(key, capacity, rate)
                    return self._send(200, {"key": key, "plan": plan, "limit": capacity, "remaining": math.floor(tokens)})
                if self.command == "DELETE":
                    store.reset(key)
                    return self._send(200, {"key": key, "reset": True})
            return self._send(404, {"error": "not found"})

        def _handle(self):
            try:
                self._route()
            except BadRequest as err:
                self._send(400, {"error": str(err)})
            except Exception as err:  # noqa: BLE001
                self.log_error("internal error: %r", err)
                self._send(500, {"error": "internal error"})

        do_GET = do_POST = do_DELETE = _handle

    return Handler


def main():
    settings = Settings()
    store = Store(settings.db, clock=time.time)
    server = ThreadingHTTPServer(("127.0.0.1", settings.port), make_handler(settings, store))
    server.daemon_threads = True

    def stop(*_):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    print(f"ratelimiter on http://127.0.0.1:{server.server_address[1]}", flush=True)
    try:
        server.serve_forever()
    except (KeyboardInterrupt, SystemExit):
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
