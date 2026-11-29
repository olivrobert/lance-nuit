"""Offline checks of the forge broker: real unix socket, fake GitLab and GitHub over local HTTP."""

import base64
import contextlib
import importlib.util
import io
import json
import socket
import stat
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("forge_broker", HERE / "forge-broker.py")
fb = importlib.util.module_from_spec(spec)
sys.modules["forge_broker"] = fb
spec.loader.exec_module(fb)

TOKEN = "glpat-SECRET-never-in-logs"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


class FakeForge(BaseHTTPRequestHandler):
    """Answers the few GitLab and GitHub routes the broker uses; created MRs/PRs are then listed as open."""

    calls: list = []
    opened: dict = {}
    redirect = False

    def _send(self, status, payload, headers=()):
        body = json.dumps(payload).encode()
        self.send_response(status)
        for name, value in headers:
            self.send_header(name, value)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _record(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        FakeForge.calls.append({
            "method": self.command, "path": self.path, "body": body,
            "auth": self.headers.get("PRIVATE-TOKEN") or self.headers.get("Authorization"),
            "type": self.headers.get("Content-Type", ""),
        })
        return body

    def do_GET(self):  # noqa: N802
        self._record()
        if FakeForge.redirect:
            return self._send(302, {}, [("Location", "http://127.0.0.1:9/steal")])
        if self.path.startswith("/nowhere"):
            return self._send(404, {"message": f"no route, token was {TOKEN}"})
        if "/merge_requests?" in self.path:
            url = FakeForge.opened.get("gitlab")
            return self._send(200, [{"web_url": url}] if url else [])
        if "/pulls?" in self.path:
            url = FakeForge.opened.get("github")
            return self._send(200, [{"html_url": url}] if url else [])
        self._send(404, {"message": f"no route, token was {TOKEN}"})

    def do_POST(self):  # noqa: N802
        body = self._record()
        if self.path.endswith("/merge_requests"):
            FakeForge.opened["gitlab"] = "https://gitlab.example.com/acme/app/-/merge_requests/3"
            return self._send(201, {"web_url": FakeForge.opened["gitlab"]})
        if self.path.endswith("/pulls"):
            FakeForge.opened["github"] = "https://github.com/acme/app/pull/7"
            return self._send(201, {"html_url": FakeForge.opened["github"]})
        if self.path.endswith("/uploads") and PNG in body:
            return self._send(201, {"url": "/uploads/abc/UI-1.png"})
        self._send(400, {"message": "bad upload"})

    def log_message(self, *_args):
        pass


class BrokerTest(unittest.TestCase):
    def setUp(self):
        FakeForge.calls, FakeForge.opened, FakeForge.redirect = [], {}, False
        self.forge = ThreadingHTTPServer(("127.0.0.1", 0), FakeForge)
        threading.Thread(target=self.forge.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{self.forge.server_address[1]}"
        self.token_reads = []

        def read_token(host):
            self.token_reads.append(host)
            return TOKEN

        forges = {
            "gitlab.example.com": fb.Forge("gitlab.example.com", "gitlab", ("acme/*",)),
            "github.com": fb.Forge("github.com", "github", ("acme/app",)),
        }
        broker = fb.Broker(forges, read_token, lambda f: f"{base}/{f.kind}")
        self.tmp = tempfile.TemporaryDirectory()
        self.socket_path = Path(self.tmp.name) / "forge.sock"
        self.out = io.StringIO()
        self.server = fb.serve(broker, self.socket_path)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.forge.shutdown()
        self.forge.server_close()
        self.tmp.cleanup()

    def ask(self, request):
        with contextlib.redirect_stdout(self.out), socket.socket(socket.AF_UNIX) as client:
            client.connect(str(self.socket_path))
            client.sendall(json.dumps(request).encode() + b"\n")
            reply = b""
            while not reply.endswith(b"\n"):
                chunk = client.recv(65536)
                if not chunk:
                    break
                reply += chunk
        return json.loads(reply)

    def mr(self, **extra):
        return {"verb": "open-mr", "host": "gitlab.example.com", "project": "acme/app",
                "source": "feat/show-label-TEST-1", "target": "main", "title": "feat(label): show",
                "description": "Body\n\n- line", **extra}

    def test_socket_is_private_and_ping_names_hosts_without_secret(self):
        self.assertEqual(stat.S_IMODE(self.socket_path.stat().st_mode), 0o600)
        reply = self.ask({"verb": "ping"})
        self.assertEqual(reply, {"ok": True, "hosts": {"gitlab.example.com": "gitlab", "github.com": "github"}})
        self.assertEqual(self.token_reads, [])

    def test_gitlab_merge_request_is_created_once_then_reused_with_the_token_read_per_call(self):
        first = self.ask(self.mr())
        self.assertEqual(first, {"ok": True, "kind": "gitlab", "created": True,
                                 "url": "https://gitlab.example.com/acme/app/-/merge_requests/3"})
        second = self.ask(self.mr(title="another title"))
        self.assertEqual(second["created"], False)
        self.assertEqual(second["url"], first["url"])

        posts = [c for c in FakeForge.calls if c["method"] == "POST"]
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["path"], "/gitlab/projects/acme%2Fapp/merge_requests")
        self.assertEqual(json.loads(posts[0]["body"]), {
            "source_branch": "feat/show-label-TEST-1", "target_branch": "main",
            "title": "feat(label): show", "description": "Body\n\n- line"})
        self.assertIn("source_branch=feat%2Fshow-label-TEST-1&target_branch=main&state=opened",
                      FakeForge.calls[0]["path"])
        self.assertTrue(all(c["auth"] == TOKEN for c in FakeForge.calls))
        self.assertEqual(len(self.token_reads), len(FakeForge.calls))
        log = self.out.getvalue()
        self.assertIn("ALLOWED: open-mr gitlab.example.com acme/app feat/show-label-TEST-1 -> main", log)
        self.assertNotIn(TOKEN, log)
        self.assertNotIn("Body", log)

    def test_github_pull_request_names_the_owner_branch_and_sends_a_bearer_token(self):
        reply = self.ask(self.mr(host="github.com"))
        self.assertEqual(reply["url"], "https://github.com/acme/app/pull/7")
        self.assertIn("/github/repos/acme/app/pulls?state=open&head=acme%3Afeat%2Fshow-label-TEST-1&base=main",
                      FakeForge.calls[0]["path"])
        self.assertEqual(json.loads(FakeForge.calls[1]["body"])["head"], "feat/show-label-TEST-1")
        self.assertEqual(FakeForge.calls[1]["auth"], f"Bearer {TOKEN}")
        found = self.ask({k: v for k, v in self.mr(host="github.com", verb="find-mr").items()
                          if k not in ("title", "description")})
        self.assertEqual(found, {"ok": True, "kind": "github", "url": "https://github.com/acme/app/pull/7"})

    def test_only_verified_png_files_are_uploaded_and_only_to_gitlab(self):
        upload = {"verb": "upload-png", "host": "gitlab.example.com", "project": "acme/app", "name": "UI-1.png"}
        ok = self.ask({**upload, "png": base64.b64encode(PNG).decode()})
        self.assertEqual(ok, {"ok": True, "kind": "gitlab", "url": "/uploads/abc/UI-1.png"})
        self.assertTrue(FakeForge.calls[0]["type"].startswith("multipart/form-data; boundary="))
        self.assertIn(b'filename="UI-1.png"', FakeForge.calls[0]["body"])

        refusals = [
            {**upload, "png": base64.b64encode(b"#!/bin/sh\nid\n").decode()},
            {**upload, "png": "not base64 !"},
            {**upload, "name": "../id_rsa.png", "png": base64.b64encode(PNG).decode()},
            {**upload, "host": "github.com", "png": base64.b64encode(PNG).decode()},
        ]
        for request in refusals:
            reply = self.ask(request)
            self.assertEqual((reply["ok"], reply.get("refused")), (False, True), request)
        self.assertEqual(len(FakeForge.calls), 1)

    def test_requests_outside_the_closed_verbs_reach_neither_the_keyring_nor_the_forge(self):
        refusals = [
            {"verb": "api", "host": "gitlab.example.com", "path": "/user"},
            self.mr(path="/projects/1/variables"),
            self.mr(host="evil.example.com"),
            self.mr(project="other/app"),
            self.mr(project="acme/app/../../other"),
            self.mr(source="--upload-pack=x"),
            self.mr(source="feat/a..b"),
            self.mr(target=""),
            self.mr(title="two\nlines"),
            self.mr(description=""),
            ["open-mr"],
        ]
        for request in refusals:
            reply = self.ask(request)
            self.assertEqual((reply["ok"], reply.get("refused")), (False, True), request)
        self.assertEqual(FakeForge.calls, [])
        self.assertEqual(self.token_reads, [])
        self.assertEqual(self.out.getvalue().count("REFUSED"), len(refusals))

    def test_malformed_or_oversized_input_is_refused(self):
        with contextlib.redirect_stdout(self.out), socket.socket(socket.AF_UNIX) as client:
            client.connect(str(self.socket_path))
            client.sendall(b"{not json\n")
            self.assertEqual(json.loads(client.makefile().readline())["error"], "malformed JSON")

    def test_a_redirect_is_not_followed_and_forge_errors_never_echo_the_token(self):
        FakeForge.redirect = True
        reply = self.ask(self.mr())
        self.assertFalse(reply["ok"])
        self.assertIn("HTTP 302", reply["error"])
        self.assertEqual(len(FakeForge.calls), 1)

        FakeForge.redirect = False
        FakeForge.calls.clear()
        broker = self.server.RequestHandlerClass.broker
        broker.api_base = lambda f: f"http://127.0.0.1:{self.forge.server_address[1]}/nowhere"
        failed = self.ask({"verb": "find-mr", "host": "gitlab.example.com", "project": "acme/app",
                           "source": "feat/x", "target": "main"})
        self.assertIn("HTTP 404", failed["error"])
        self.assertIn("token was ***", failed["error"])
        self.assertNotIn(TOKEN, self.out.getvalue())
        self.assertIn("FAILED: find-mr", self.out.getvalue())


class ConfigTest(unittest.TestCase):
    def load(self, payload):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as file:
            json.dump(payload, file)
        return fb.load_config(Path(file.name))

    def test_each_forge_needs_a_host_a_kind_and_allowed_projects(self):
        forges = self.load({"forges": [{"host": "GitLab.Example.com", "kind": "gitlab", "projects": ["a/*"]}]})
        self.assertEqual(forges["gitlab.example.com"].projects, ("a/*",))
        for bad in (
            {"forges": []},
            {"forges": [{"host": "localhost", "kind": "gitlab", "projects": ["a/*"]}]},
            {"forges": [{"host": "x.example.com", "kind": "gitea", "projects": ["a/*"]}]},
            {"forges": [{"host": "x.example.com", "kind": "gitlab", "projects": []}]},
        ):
            with self.assertRaises(ValueError, msg=bad):
                self.load(bad)

    def test_the_real_api_is_https_on_the_configured_host(self):
        self.assertEqual(fb.default_api_base(fb.Forge("gitlab.example.com", "gitlab", ("a/*",))),
                         "https://gitlab.example.com/api/v4")
        self.assertEqual(fb.default_api_base(fb.Forge("github.com", "github", ("a/b",))), "https://api.github.com")
        self.assertEqual(fb.default_api_base(fb.Forge("ghe.example.com", "github", ("a/b",))),
                         "https://ghe.example.com/api/v3")


if __name__ == "__main__":
    unittest.main()
