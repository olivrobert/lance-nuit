#!/usr/bin/env python3
"""Host-side forge broker: opens merge requests for lance-nuit runs that hold no forge token.

A run executes code its agent can write (project.ts, kit pipelines, git config of
the worktree), and any process of the same user reads /proc/<pid>/environ. So the
run never gets the token. It asks this broker, over a unix socket, for a closed set
of operations; the broker reads the token from the keyring for each call, keeps it
in its own memory for that call, and talks HTTPS to the forge itself, without glab
or gh: those binaries and their config live in user-writable places an agent could
replace.

Verbs (one JSON object per line, one JSON reply):
  ping        configured hosts and kinds
  find-mr     open MR/PR from `source` to `target`, if any
  open-mr     reuse that MR/PR, or create it with `title` and `description`
  upload-png  upload one PNG (`name`, base64 `png`) to a GitLab project

Every request names `host` and `project`; both must match the config. Each
verdict is logged as ALLOWED or REFUSED.

Usage: forge-broker.py --config PATH [--socket PATH]
"""

from __future__ import annotations

import argparse
import base64
import binascii
import fnmatch
import json
import os
import re
import socket
import socketserver
import struct
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

MAX_REQUEST_BYTES = 16 * 1024 * 1024
MAX_PNG_BYTES = 10 * 1024 * 1024
MAX_TITLE = 255
MAX_DESCRIPTION = 100_000
HTTP_TIMEOUT_S = 60
SECRET_TOOL = "/usr/bin/secret-tool"
KEYRING_SERVICE = "lancenuit-forge"
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

BRANCH = re.compile(r"^(?!-)(?!.*\.\.)(?!.*//)[\w.\-/]{1,255}(?<![./])$")
PNG_NAME = re.compile(r"^[\w.\-]{1,100}\.png$")
PROJECT = {
    "gitlab": re.compile(r"^[\w.\-]+(?:/[\w.\-]+)+$"),
    "github": re.compile(r"^[\w.\-]+/[\w.\-]+$"),
}
FIELDS = {
    "ping": set(),
    "find-mr": {"host", "project", "source", "target"},
    "open-mr": {"host", "project", "source", "target", "title", "description"},
    "upload-png": {"host", "project", "name", "png"},
}


class Refused(Exception):
    """The request is outside what the broker lends; nothing was sent to the forge."""


class ForgeError(Exception):
    """The forge or the keyring failed an allowed request."""


@dataclass(frozen=True)
class Forge:
    host: str
    kind: str
    projects: tuple[str, ...]


def load_config(path: Path) -> dict[str, Forge]:
    raw = json.loads(path.read_text())
    forges: dict[str, Forge] = {}
    for entry in raw.get("forges", []):
        host = str(entry.get("host", "")).strip().lower()
        kind = entry.get("kind")
        projects = entry.get("projects")
        if not re.fullmatch(r"[a-z0-9.\-]+\.[a-z]{2,}", host):
            raise ValueError(f"config: invalid host {host!r}")
        if kind not in PROJECT:
            raise ValueError(f"config: {host}: kind must be gitlab or github")
        if not isinstance(projects, list) or not projects or not all(isinstance(p, str) and p for p in projects):
            raise ValueError(f"config: {host}: projects must list at least one pattern")
        forges[host] = Forge(host, kind, tuple(projects))
    if not forges:
        raise ValueError("config: no forge configured")
    return forges


def keyring_token(host: str) -> str:
    """Read for one call only: the token is never cached, so revoking it in the keyring takes effect at once."""
    env = {"PATH": "/usr/bin:/bin"}
    if os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
        env["DBUS_SESSION_BUS_ADDRESS"] = os.environ["DBUS_SESSION_BUS_ADDRESS"]
    try:
        completed = subprocess.run(
            [SECRET_TOOL, "lookup", "service", KEYRING_SERVICE, "host", host],
            capture_output=True, text=True, timeout=10, env=env, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ForgeError(f"keyring unreachable: {error}") from None
    token = completed.stdout.strip()
    if completed.returncode != 0 or not token:
        raise ForgeError(f"no token in the keyring for service={KEYRING_SERVICE} host={host}")
    return token


def default_api_base(forge: Forge) -> str:
    if forge.kind == "gitlab":
        return f"https://{forge.host}/api/v4"
    return "https://api.github.com" if forge.host == "github.com" else f"https://{forge.host}/api/v3"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


# No redirect: urllib would replay the auth header to wherever the forge points.
# No proxy: the environment does not choose where the token goes.
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def _text(value: object, field: str, limit: int, single_line: bool = True) -> str:
    if not isinstance(value, str) or not value.strip():
        raise Refused(f"{field} is required")
    if len(value) > limit:
        raise Refused(f"{field} longer than {limit} characters")
    if single_line and ("\n" in value or "\r" in value):
        raise Refused(f"{field} must be one line")
    return value


def _branch(value: object, field: str) -> str:
    if not isinstance(value, str) or not BRANCH.fullmatch(value):
        raise Refused(f"{field} is not a branch name")
    return value


class Broker:
    def __init__(
        self,
        forges: dict[str, Forge],
        token_reader: Callable[[str], str] = keyring_token,
        api_base: Callable[[Forge], str] = default_api_base,
    ) -> None:
        self.forges = forges
        self.token_reader = token_reader
        self.api_base = api_base

    def handle(self, request: object) -> dict:
        if not isinstance(request, dict):
            raise Refused("request must be a JSON object")
        verb = request.get("verb")
        if verb not in FIELDS:
            raise Refused(f"verb {verb!r} is not brokered")
        extra = set(request) - FIELDS[verb] - {"verb"}
        if extra:
            raise Refused(f"{verb}: unexpected fields {sorted(extra)}")
        if verb == "ping":
            return {"hosts": {f.host: f.kind for f in self.forges.values()}}
        forge, project = self._target(request)
        if verb == "find-mr":
            source, target = _branch(request.get("source"), "source"), _branch(request.get("target"), "target")
            return {"kind": forge.kind, "url": self._find(forge, project, source, target)}
        if verb == "open-mr":
            source, target = _branch(request.get("source"), "source"), _branch(request.get("target"), "target")
            title = _text(request.get("title"), "title", MAX_TITLE)
            description = _text(request.get("description"), "description", MAX_DESCRIPTION, single_line=False)
            return {"kind": forge.kind, **self._open(forge, project, source, target, title, description)}
        return {"kind": forge.kind, "url": self._upload(forge, project, request.get("name"), request.get("png"))}

    def describe(self, request: object) -> str:
        """What the log line names: never the description, the PNG nor anything secret."""
        if not isinstance(request, dict):
            return "?"
        parts = [str(request.get(k)) for k in ("verb", "host", "project") if request.get(k) is not None]
        if request.get("source") is not None:
            parts.append(f"{request.get('source')} -> {request.get('target')}")
        if request.get("name") is not None:
            parts.append(str(request.get("name")))
        return " ".join(parts)[:400]

    def _target(self, request: dict) -> tuple[Forge, str]:
        host = request.get("host")
        forge = self.forges.get(host) if isinstance(host, str) else None
        if forge is None:
            raise Refused(f"host {host!r} is not brokered")
        project = request.get("project")
        if (
            not isinstance(project, str)
            or not PROJECT[forge.kind].fullmatch(project)
            or any(segment in (".", "..") for segment in project.split("/"))
        ):
            raise Refused(f"project {project!r} is not a {forge.kind} project path")
        if not any(fnmatch.fnmatchcase(project, pattern) for pattern in forge.projects):
            raise Refused(f"project {project} is not allowed on {forge.host}")
        return forge, project

    def _call(self, forge: Forge, method: str, path: str, body: bytes | None = None, content_type: str = "") -> object:
        headers = {"Accept": "application/json", "User-Agent": "lancenuit-forge"}
        token = self.token_reader(forge.host)
        if forge.kind == "gitlab":
            headers["PRIVATE-TOKEN"] = token
        else:
            headers["Authorization"] = f"Bearer {token}"
            headers["Accept"] = "application/vnd.github+json"
        if content_type:
            headers["Content-Type"] = content_type
        request = urllib.request.Request(f"{self.api_base(forge)}{path}", data=body, headers=headers, method=method)
        try:
            with _OPENER.open(request, timeout=HTTP_TIMEOUT_S) as response:
                payload = response.read()
        except urllib.error.HTTPError as error:
            detail = error.read(500).decode("utf-8", "replace").replace(token, "***")
            raise ForgeError(f"{forge.kind} {method} {path.split('?')[0]}: HTTP {error.code} {detail}") from None
        except (urllib.error.URLError, OSError) as error:
            raise ForgeError(f"{forge.kind} {method}: {error}") from None
        try:
            return json.loads(payload) if payload.strip() else None
        except json.JSONDecodeError:
            raise ForgeError(f"{forge.kind} {method} {path.split('?')[0]}: invalid JSON reply") from None

    def _find(self, forge: Forge, project: str, source: str, target: str) -> str | None:
        q = urllib.parse.quote
        if forge.kind == "gitlab":
            found = self._call(
                forge, "GET",
                f"/projects/{q(project, safe='')}/merge_requests"
                f"?source_branch={q(source, safe='')}&target_branch={q(target, safe='')}&state=opened",
            )
            field = "web_url"
        else:
            owner = project.split("/")[0]
            found = self._call(
                forge, "GET",
                f"/repos/{project}/pulls?state=open&head={q(f'{owner}:{source}', safe='')}&base={q(target, safe='')}",
            )
            field = "html_url"
        return _url(found[0], field) if isinstance(found, list) and found else None

    def _open(self, forge: Forge, project: str, source: str, target: str, title: str, description: str) -> dict:
        existing = self._find(forge, project, source, target)
        if existing:
            return {"url": existing, "created": False}
        if forge.kind == "gitlab":
            path = f"/projects/{urllib.parse.quote(project, safe='')}/merge_requests"
            fields = {"source_branch": source, "target_branch": target, "title": title, "description": description}
            field = "web_url"
        else:
            path = f"/repos/{project}/pulls"
            fields = {"head": source, "base": target, "title": title, "body": description}
            field = "html_url"
        created = self._call(forge, "POST", path, json.dumps(fields).encode(), "application/json")
        url = _url(created, field)
        if not url:
            raise ForgeError(f"{forge.kind}: no URL in the created merge request")
        return {"url": url, "created": True}

    def _upload(self, forge: Forge, project: str, name: object, png: object) -> str:
        if forge.kind != "gitlab":
            raise Refused(f"upload-png is only brokered for GitLab, not {forge.kind}")
        if not isinstance(name, str) or not PNG_NAME.fullmatch(name):
            raise Refused("name must be a plain .png file name")
        if not isinstance(png, str) or len(png) > (MAX_PNG_BYTES * 4) // 3 + 4:
            raise Refused(f"png missing or larger than {MAX_PNG_BYTES} bytes")
        try:
            data = base64.b64decode(png, validate=True)
        except (binascii.Error, ValueError):
            raise Refused("png is not base64") from None
        if not data.startswith(PNG_SIGNATURE) or len(data) > MAX_PNG_BYTES:
            raise Refused("png is not a PNG image")
        boundary = uuid.uuid4().hex
        body = (
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
            f"Content-Type: image/png\r\n\r\n"
        ).encode() + data + f"\r\n--{boundary}--\r\n".encode()
        uploaded = self._call(
            forge, "POST", f"/projects/{urllib.parse.quote(project, safe='')}/uploads",
            body, f"multipart/form-data; boundary={boundary}",
        )
        url = _url(uploaded, "url")
        if not url:
            raise ForgeError("gitlab: no URL in the upload reply")
        return url


def _url(value: object, field: str) -> str | None:
    url = value.get(field) if isinstance(value, dict) else None
    return url.strip() if isinstance(url, str) and url.strip() else None


def log(verdict: str, what: str, reason: str = "") -> None:
    stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
    suffix = f" — {reason}" if reason else ""
    print(f"{stamp} {verdict}: {what}{suffix}", flush=True)


class Handler(socketserver.StreamRequestHandler):
    broker: Broker

    def handle(self) -> None:
        peer_uid = struct.unpack("3i", self.connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1]
        if peer_uid != os.getuid():
            log("REFUSED", f"uid {peer_uid}", "peer is another user")
            return self._reply({"ok": False, "error": "peer is another user"})
        line = self.rfile.readline(MAX_REQUEST_BYTES + 1)
        if len(line) > MAX_REQUEST_BYTES or not line.endswith(b"\n"):
            log("REFUSED", "?", "missing or oversized request")
            return self._reply({"ok": False, "error": "missing or oversized request"})
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            log("REFUSED", "?", "malformed JSON")
            return self._reply({"ok": False, "error": "malformed JSON"})
        what = self.broker.describe(request)
        try:
            result = self.broker.handle(request)
        except Refused as error:
            log("REFUSED", what, str(error))
            return self._reply({"ok": False, "refused": True, "error": str(error)})
        except ForgeError as error:
            log("FAILED", what, str(error))
            return self._reply({"ok": False, "error": str(error)})
        log("ALLOWED", what)
        self._reply({"ok": True, **result})

    def _reply(self, payload: dict) -> None:
        self.wfile.write(json.dumps(payload).encode() + b"\n")


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def server_bind(self) -> None:
        path = Path(self.server_address)
        if path.is_socket():
            path.unlink()
        previous = os.umask(0o177)
        try:
            super().server_bind()
        finally:
            os.umask(previous)
        os.chmod(path, 0o600)


def serve(broker: Broker, socket_path: Path) -> Server:
    handler = type("BoundHandler", (Handler,), {"broker": broker})
    return Server(str(socket_path), handler)


def default_socket() -> Path:
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    if not runtime:
        raise SystemExit("XDG_RUNTIME_DIR is not set: pass --socket")
    return Path(runtime) / "lancenuit-forge.sock"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--socket", type=Path)
    opts = parser.parse_args()
    try:
        forges = load_config(opts.config)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    socket_path = opts.socket or default_socket()
    server = serve(Broker(forges), socket_path)
    hosts = ", ".join(f"{f.host} ({f.kind}: {' '.join(f.projects)})" for f in forges.values())
    print(f"forge broker on {socket_path} for {hosts}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("stopped", flush=True)
    finally:
        server.server_close()
        socket_path.unlink(missing_ok=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
