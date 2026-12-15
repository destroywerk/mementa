"""Private single-family archive and Mementa iPhone receiver."""
import argparse
import base64
import getpass
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import sqlite3
import ssl
import tempfile
import time
import threading
from contextlib import ExitStack
import uuid
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

from archive import (SpeechWorker, check_password, database, digest, exchange_code, initialize,
                     make_code, password_hash, reconcile, register_audio, validate_member)
from speech import LANGUAGES, LocalModels, prepare
from titles import suggest_title

STATIC = Path(__file__).resolve().parent / "static"
FILES = {"/": ("index.html", "text/html; charset=utf-8"),
         "/portal.js": ("portal.js", "text/javascript; charset=utf-8"),
         "/portal.css": ("portal.css", "text/css; charset=utf-8"),
         "/pastel-light.jpg": ("pastel-light.jpg", "image/jpeg"),
         "/pastel-dark.jpg": ("pastel-dark.jpg", "image/jpeg"),
         "/refraction.jpg": ("refraction.jpg", "image/jpeg"),
         "/art.jpg": ("art.jpg", "image/jpeg"),
         "/wordmark.svg": ("wordmark.svg", "image/svg+xml")}
COOKIE = "mementa_session"


class Problem(Exception):
    def __init__(self, status, message):
        self.status, self.message = status, message


class Handler(BaseHTTPRequestHandler):
    server_version = "Mementa"
    sys_version = ""
    timeout = 60

    @property
    def folder(self):
        return self.server.folder

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self'; media-src 'self'; img-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        super().end_headers()

    def respond(self, status, data, content_type, headers=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(data)

    def reply(self, value=None, status=200, headers=None):
        self.respond(status, json.dumps(value or {}, ensure_ascii=False).encode("utf8"), "application/json", headers)

    def read_json(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size < 1 or size > 16384:
                raise ValueError()
            value = json.loads(self.rfile.read(size))
            if not isinstance(value, dict):
                raise ValueError()
            return value
        except (TypeError, ValueError, UnicodeError):
            raise Problem(400, "Enter the required information.")

    def session(self, admin=False):
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie", ""))
        except (ValueError, CookieError):
            pass
        session_key = digest(cookie[COOKIE].value) if COOKIE in cookie else ""
        with database(self.folder) as db:
            member = db.execute("SELECT m.email, m.role FROM members m JOIN sessions s ON m.email=s.email WHERE s.hash=? AND s.expires>?",
                                (session_key, time.time())).fetchone()
        if not member:
            raise Problem(401, "Sign in to your family archive.")
        if admin and member["role"] != "admin":
            raise Problem(403, "Only the archive owner can do this.")
        return dict(member), session_key

    def cookie(self, value, age):
        secure = "; Secure" if self.server.is_https else ""
        return f"{COOKIE}={value}; Path=/; Max-Age={age}; HttpOnly; SameSite=Strict{secure}"

    def sign_in(self, email):
        token = secrets.token_urlsafe(32)
        age = 86400 * 30
        with database(self.folder) as db:
            db.execute("DELETE FROM sessions WHERE expires<?", (time.time(),))
            db.execute("INSERT INTO sessions VALUES (?,?,?)", (digest(token), email, time.time() + age))
        self.reply(headers={"Set-Cookie": self.cookie(token, age)})

    def login(self, body):
        email, password = body.get("email"), body.get("password")
        if not isinstance(email, str) or not isinstance(password, str) or len(password)>1024:
            raise Problem(400, "Enter your email and password.")
        email = email.strip().casefold()
        origin = self.client_address[0]
        with database(self.folder) as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM login_attempts WHERE since<?", (time.time() - 300,))
            fail = db.execute("SELECT count FROM login_attempts WHERE origin=?", (origin,)).fetchone()
            if fail and fail[0] >= 12:
                raise Problem(429, "Try signing in again in five minutes.")
            db.execute("INSERT INTO login_attempts VALUES (?,1,?) ON CONFLICT(origin) DO UPDATE SET count=count+1", (origin, time.time()))
            row = db.execute("SELECT password FROM members WHERE email=?", (email,)).fetchone()
        valid = check_password(password, row[0] if row else self.server.dummy_password)
        if not valid or not row:
            raise Problem(401, "Check your email and password.")
        with database(self.folder) as db:
            db.execute("DELETE FROM login_attempts WHERE origin=?", (origin,))
        self.sign_in(email)

    def join(self, body):
        email = validate_member(body.get("email"), body.get("password"))
        token = body.get("invite")
        if not isinstance(token, str) or len(token) > 128:
            raise Problem(400, "Open the invitation link from your family.")
        with database(self.folder) as db:
            db.execute("BEGIN IMMEDIATE")
            used = db.execute("DELETE FROM invites WHERE hash=? AND expires>?", (digest(token), time.time()))
            if used.rowcount != 1:
                raise Problem(403, "This invitation has expired or has already been used.")
            if db.execute("SELECT 1 FROM members WHERE email=?", (email,)).fetchone():
                raise Problem(409, "This email already has an account. Sign in instead.")
            db.execute("INSERT INTO members VALUES (?,?, 'listener')", (email, password_hash(body["password"])))
        self.sign_in(email)

    def versions(self, db, memory_id, full):
        rows = db.execute("SELECT target,state,result,message FROM versions WHERE id=?", (memory_id,))
        out = {}
        for row in rows:
            version = {"state": row["state"], "message": row["message"]}
            if row["result"]:
                result = json.loads(row["result"])
                version["language"] = result["language"]
                if row["target"] == "original":
                    version["suggestedTitle"] = suggest_title(result["segments"])
                if full:
                    version["segments"] = result["segments"]
                elif row["target"] == "original":
                    version["text"] = " ".join(s["text"] for s in result["segments"])
            out[row["target"]] = version
        return out

    def memory(self, db, mid, full=False):
        path = self.folder / mid / "memory.json"
        if not path.is_file():
            raise Problem(404, "This recording is no longer in the archive.")
        meta = json.loads(path.read_text(encoding="utf8"))
        meta["id"] = mid
        meta["versions"] = self.versions(db, mid, full)
        if not (meta.get("title") or "").strip():
            meta["title"] = meta["versions"].get("original", {}).get("suggestedTitle")
        return meta

    def play(self, mid):
        path = self.folder / mid / "recording.m4a"
        if not path.is_file():
            raise Problem(404, "Audio is unavailable.")
        with path.open("rb") as file:
            size = os.fstat(file.fileno()).st_size
            start, end, status = 0, size - 1, 200
            range_value = self.headers.get("Range")
            if range_value:
                m = re.fullmatch(r"bytes=(\d*)-(\d*)", range_value)
                if not m or not any(m.groups()):
                    self.respond(416, b"", "audio/mp4", {"Content-Range": f"bytes */{size}"})
                    return
                first, last = m.groups()
                if first:
                    start = int(first)
                    end = min(end, int(last)) if last else end
                else:
                    start = max(0, size - int(last))
                if start > end or start >= size:
                    self.respond(416, b"", "audio/mp4", {"Content-Range": f"bytes */{size}"})
                    return
                status = 206
            self.send_response(status)
            self.send_header("Content-Type", "audio/mp4")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(end - start + 1))
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            file.seek(start)
            remaining = end - start + 1
            while remaining:
                chunk = file.read(min(remaining, 256 * 1024))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def require_device(self, db):
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer ") or not db.execute("SELECT 1 FROM devices WHERE hash=?", (digest(auth[7:]),)).fetchone():
            raise Problem(401, "Pair your iPhone again.")

    def device_transcripts(self):
        # The audio digest lets existing installations prove possession without re-uploading audio.
        result = {}
        with database(self.folder) as db:
            self.require_device(db)
            payload = self.read_json()
            recordings = payload.get("recordings")
            if not isinstance(recordings, dict) or len(recordings) > 64:
                raise Problem(400, "Invalid recordings.")
            known = self._known_versions(payload)
            for key, proof in recordings.items():
                if not isinstance(proof, str) or not re.fullmatch(r"[0-9a-f]{64}", proof):
                    raise Problem(400, "Invalid audio fingerprint.")
                mid = str(uuid.UUID(key))
                rows = db.execute("""SELECT target,state,result FROM versions WHERE id=? AND fingerprint=?""", (mid, proof))
                versions = {}
                for row in rows:
                    version = {"state": row["state"]}
                    if row["state"] == "ready" and row["target"] not in known.get(key, []):
                        saved = json.loads(row["result"])
                        if row["target"] == "original":
                            version["suggestedTitle"] = suggest_title(saved["segments"])
                        version.update(language=saved["language"], text="\n\n".join(
                            segment["text"].strip() for segment in saved["segments"] if segment["text"].strip()))
                    versions[row["target"]] = version
                if versions:
                    result[key] = versions
        self.reply({"recordings": result})

    @staticmethod
    def _known_versions(payload):
        known = payload.get("known", {})
        if not isinstance(known, dict) or not all(isinstance(value, list) for value in known.values()):
            raise Problem(400, "Invalid transcript versions.")
        return known

    def upload(self, mid):
        with database(self.folder) as db:
            self.require_device(db)
        try:
            meta = json.loads(base64.b64decode(self.headers["X-Mementa-Metadata"], validate=True))
            if uuid.UUID(meta["id"]) != uuid.UUID(mid) or not isinstance(meta["tags"], list) or not all(isinstance(t, str) for t in meta["tags"]):
                raise ValueError()
            if meta.get("title") is not None and not isinstance(meta["title"], str):
                raise ValueError()
            size = int(self.headers.get("Content-Length", "0"))
            if not 1 <= size <= 1024**3:
                raise Problem(413, "This recording exceeds the archive upload limit.")
        except (TypeError, ValueError, KeyError, AttributeError):
            raise Problem(400, "Invalid recording metadata.")
        fingerprint = hashlib.sha256()
        with tempfile.TemporaryDirectory(dir=self.folder) as tmp:
            stage = Path(tmp)
            with (stage / "audio").open("wb") as recording:
                remaining = size
                while remaining:
                    data = self.rfile.read(min(remaining, 256 * 1024))
                    if not data:
                        raise Problem(400, "Upload interrupted.")
                    fingerprint.update(data)
                    recording.write(data)
                    remaining -= len(data)
                recording.flush()
                os.fsync(recording.fileno())
            (stage / "meta").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf8")
            with database(self.folder) as db:
                db.execute("BEGIN IMMEDIATE")
                if not db.execute("SELECT 1 FROM removed WHERE id=?", (mid,)).fetchone():
                    folder = self.folder / mid
                    folder.mkdir(exist_ok=True)
                    (stage / "audio").replace(folder / "recording.m4a")
                    (stage / "meta").replace(folder / "memory.json")
                    register_audio(db, mid, fingerprint.hexdigest())
        self.server.worker.wake.set()
        self.reply()

    def enqueue_version(self, mid, body, device=False):
        target = body.get("target", "original")
        if not isinstance(target, str) or (target != "original" and target not in LANGUAGES):
            raise Problem(400, "Choose a supported translation language.")
        with database(self.folder) as db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute("SELECT * FROM versions WHERE id=? AND target='original'", (mid,)).fetchone()
            if device:
                self.require_device(db)
                proof = body.get("fingerprint")
                if not current or not isinstance(proof, str) or not secrets.compare_digest(current["fingerprint"], proof):
                    raise Problem(404, "This recording is unavailable.")
            if not current:
                raise Problem(404, "This recording is unavailable.")
            if target != "original" and current["state"] != "ready":
                raise Problem(409, "Wait for the original transcript first.")
            db.execute("""INSERT INTO versions VALUES (?,?,?, 'queued', NULL, NULL)
                        ON CONFLICT(id,target) DO UPDATE SET state='queued',message=NULL
                        WHERE versions.state IN ('failed','setup')""", (mid, target, current["fingerprint"]))
        self.server.worker.wake.set()
        self.reply(status=202)

    def remove(self, mid):
        with database(self.folder) as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM audio WHERE id=?", (mid,)).fetchone():
                raise Problem(404, "This recording has already been removed.")
            db.execute("INSERT OR IGNORE INTO removed VALUES (?)", (mid,))
            db.execute("DELETE FROM audio WHERE id=?", (mid,))
            db.execute("DELETE FROM versions WHERE id=?", (mid,))
        folder = self.folder / mid
        if folder.exists():
            shutil.rmtree(folder)
        self.reply()

    def route(self):
        if not self.server.is_https:
            allowed = {f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}"}
            if self.headers.get("Host") not in allowed:
                raise Problem(403, "Open the local archive on this Mac.")
        path = urlsplit(self.path).path
        method = self.command
        if getattr(self.server, "device_only", False) and not path.startswith("/v1/"):
            raise Problem(404, "Page not found.")
        if method == "GET" and path in FILES:
            name, mime = FILES[path]
            self.respond(200, (STATIC / name).read_bytes(), mime)
            return
        if method == "POST" and path == "/v1/pair":
            code = self.read_json().get("code")
            if not isinstance(code, str) or not re.fullmatch(r"[0-9]{6}", code):
                raise Problem(400, "Enter a six-digit code.")
            token = exchange_code(self.folder, code)
            if not token:
                raise Problem(403, "The pairing code is invalid or expired.")
            self.reply({"token": token, "family": self.server.family})
            return
        if method == "POST" and path.startswith("/v1/memories/") and path.endswith("/versions"):
            mid = str(uuid.UUID(path.removeprefix("/v1/memories/").removesuffix("/versions")))
            self.enqueue_version(mid, self.read_json(), device=True)
            return
        if method == "POST" and path == "/v1/transcripts":
            self.device_transcripts()
            return
        if method == "PUT" and path.startswith("/v1/memories/"):
            self.upload(str(uuid.UUID(path.removeprefix("/v1/memories/"))))
            return
        if not path.startswith("/api/"):
            raise Problem(404, "Page not found.")
        if method != "GET" and self.headers.get("X-Mementa-Action") != "portal":
            raise Problem(403, "Open the family archive to perform this action.")
        if path == "/api/setup" and not self.server.is_https:
            with database(self.folder) as db:
                db.execute("BEGIN IMMEDIATE")
                empty = not db.execute("SELECT 1 FROM members LIMIT 1").fetchone()
                if method == "GET":
                    self.reply({"available": empty})
                    return
                if method != "POST" or not empty:
                    raise Problem(403, "This archive already has an owner.")
                body = self.read_json()
                email = validate_member(body.get("email"), body.get("password"))
                db.execute("INSERT INTO members VALUES (?,?,'admin')", (email, password_hash(body["password"])))
            self.sign_in(email)
            return
        if method == "POST" and path == "/api/login":
            self.login(self.read_json())
            return
        if method == "POST" and path == "/api/join":
            self.join(self.read_json())
            return
        member, session_key = self.session(admin=path in ("/api/pairing", "/api/invitations") or method == "DELETE")
        if method == "GET" and path == "/api/session":
            self.reply({"member": member, "family": self.server.family})
        elif method == "POST" and path == "/api/logout":
            with database(self.folder) as db:
                db.execute("DELETE FROM sessions WHERE hash=?", (session_key,))
            self.reply(headers={"Set-Cookie": self.cookie("", 0)})
        elif method == "POST" and path == "/api/pairing":
            self.reply({"code": make_code(self.folder), "expiresIn": 600})
        elif method == "POST" and path == "/api/invitations":
            invite = secrets.token_urlsafe(32)
            with database(self.folder) as db:
                db.execute("DELETE FROM invites WHERE expires<?", (time.time(),))
                db.execute("INSERT INTO invites VALUES (?,?)", (digest(invite), time.time() + 2*86400))
            self.reply({"invite": invite})
        elif method == "GET" and path == "/api/memories":
            with database(self.folder) as db:
                memories = [self.memory(db, row["id"]) for row in db.execute("SELECT id FROM audio")]
            self.reply({"memories": sorted(memories, key=lambda m: str(m.get("created", "")), reverse=True)})
        else:
            match = re.fullmatch(r"/api/memories/([a-fA-F0-9-]{36})(?:/(audio|versions))?", path)
            if not match:
                raise Problem(404, "Page not found.")
            mid, sub = str(uuid.UUID(match[1])), match[2]
            with database(self.folder) as db:
                if not db.execute("SELECT 1 FROM audio WHERE id=?", (mid,)).fetchone():
                    raise Problem(404, "This recording is no longer in the archive.")
            if method == "GET" and sub == "audio":
                self.play(mid)
            elif method == "GET" and not sub:
                with database(self.folder) as db:
                    self.reply(self.memory(db, mid, full=True))
            elif method == "POST" and sub == "versions":
                self.enqueue_version(mid, self.read_json())
            elif method == "DELETE" and not sub:
                self.remove(mid)
            else:
                raise Problem(405, "Unsupported action.")

    def dispatch(self):
        try:
            self.route()
        except Problem as problem:
            self.reply({"error": problem.message}, problem.status)
        except (BrokenPipeError, ConnectionResetError, socket.timeout):
            pass
        except ValueError as exc:
            self.reply({"error": str(exc) if str(exc).startswith(("Enter ", "Use ")) else "Invalid request."}, 400)
        except (OSError, sqlite3.Error):
            self.reply({"error": "Archive storage is unavailable. Try again."}, 503)

    do_GET = do_POST = do_PUT = do_DELETE = dispatch


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--folder", type=Path, required=True)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("code", help="Issue a one-use pairing code valid for ten minutes")
    owner = actions.add_parser("owner", help="Create the archive owner or reset their password")
    owner.add_argument("--email", required=True)
    models = actions.add_parser("models", help="Install local speech and translation models")
    models.add_argument("--model", choices=("tiny", "base", "small", "medium", "large-v3"), default="small")
    models.add_argument("--languages", nargs="+", choices=LANGUAGES, default=list(LANGUAGES))
    serve = actions.add_parser("serve")
    serve.add_argument("--family", required=True)
    serve.add_argument("--cert")
    serve.add_argument("--key")
    serve.add_argument("--local", action="store_true", help="Preview on HTTP loopback; phones use HTTPS instead")
    serve.add_argument("--phone-port", type=int, help="Also accept HTTPS phone requests alongside the loopback portal")
    serve.add_argument("--bind", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8443)
    args = parser.parse_args()
    args.folder = args.folder.expanduser().resolve()
    os.umask(0o077)
    args.folder.mkdir(parents=True, exist_ok=True)
    initialize(args.folder)
    if args.action == "code":
        print(make_code(args.folder))
        return
    if args.action == "models":
        prepare(args.folder, args.model, args.languages)
        print("Models installed. Restart the archive to process waiting recordings.")
        return
    if args.action == "owner":
        password = getpass.getpass("Owner password (12 or more characters): ")
        email = validate_member(args.email, password)
        if password != getpass.getpass("Repeat password: "):
            parser.error("Passwords differ.")
        with database(args.folder) as db:
            db.execute("INSERT INTO members VALUES (?,?,'admin') ON CONFLICT(email) DO UPDATE SET password=excluded.password,role='admin'",
                       (email, password_hash(password)))
            db.execute("DELETE FROM sessions WHERE email=?", (email,))
        print("Owner access saved.")
        return
    if args.local and args.bind != "127.0.0.1":
        parser.error("--local only accepts the 127.0.0.1 loopback address")
    if not args.local and (not args.cert or not args.key):
        parser.error("Provide --cert and --key for HTTPS, or --local for a loopback preview")
    if args.phone_port and not (args.local and args.cert and args.key):
        parser.error("--phone-port requires --local, --cert and --key")
    reconcile(args.folder)
    with ExitStack() as stack:
        server = stack.enter_context(ThreadingHTTPServer((args.bind, args.port), Handler))
        server.is_https = not args.local
        if server.is_https or args.phone_port:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.minimum_version = ssl.TLSVersion.TLSv1_3
            context.load_cert_chain(args.cert, args.key)
            if server.is_https:
                server.socket = context.wrap_socket(server.socket, server_side=True)
        server.folder, server.family = args.folder, args.family
        server.dummy_password = password_hash(secrets.token_urlsafe(32))
        server.worker = SpeechWorker(args.folder, LocalModels(args.folder))
        if args.phone_port:
            phone = stack.enter_context(ThreadingHTTPServer(("0.0.0.0", args.phone_port), Handler))
            phone.socket = context.wrap_socket(phone.socket, server_side=True)
            phone.is_https = True
            phone.device_only = True
            phone.folder, phone.family, phone.worker = server.folder, server.family, server.worker
            threading.Thread(target=phone.serve_forever, daemon=True).start()
            stack.callback(phone.shutdown)
        server.worker.start()
        print(f"Family archive ready on {'https' if server.is_https else 'http'}://{args.bind}:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        finally:
            server.worker.stopping.set()
            server.worker.wake.set()


if __name__ == "__main__":
    main()
