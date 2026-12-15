"""Persistent state shared by the iPhone receiver, website and speech worker."""
import base64
import hashlib
import hmac
import json
import secrets
import shutil
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager

from speech import ModelUnavailable

SCHEMA = """
CREATE TABLE IF NOT EXISTS pairing (hash TEXT, expires INT, attempts INT);
CREATE TABLE IF NOT EXISTS devices (hash TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS members (
    email TEXT PRIMARY KEY, password TEXT NOT NULL, role TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
    hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires INT NOT NULL);
CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, expires INT NOT NULL);
CREATE TABLE IF NOT EXISTS login_attempts (origin TEXT PRIMARY KEY, count INT, since INT);
CREATE TABLE IF NOT EXISTS audio (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS removed (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS versions (
    id TEXT NOT NULL, target TEXT NOT NULL, fingerprint TEXT NOT NULL,
    state TEXT NOT NULL, result TEXT, message TEXT, PRIMARY KEY (id, target));
"""


def digest(value):
    return hashlib.sha256(value.encode("utf8")).hexdigest()


@contextmanager
def database(folder):
    db = sqlite3.connect(folder / "devices.sqlite3", timeout=20)
    db.row_factory = sqlite3.Row
    try:
        with db:
            yield db
    finally:
        db.close()


def initialize(folder):
    with database(folder) as db:
        db.executescript(SCHEMA)


def make_code(folder):
    code = f"{secrets.randbelow(1_000_000):06d}"
    with database(folder) as db:
        db.execute("DELETE FROM pairing")
        db.execute("INSERT INTO pairing VALUES (?, ?, 0)", (digest(code), time.time() + 600))
    return code


def exchange_code(folder, code):
    with database(folder) as db:
        db.execute("BEGIN IMMEDIATE")
        entry = db.execute("SELECT hash, expires, attempts FROM pairing").fetchone()
        if not entry or entry["expires"] <= time.time() or entry["attempts"] >= 8:
            return None
        if not hmac.compare_digest(entry["hash"], digest(code)):
            db.execute("UPDATE pairing SET attempts = attempts + 1")
            return None
        token = secrets.token_urlsafe(32)
        db.execute("DELETE FROM pairing")
        db.execute("INSERT INTO devices VALUES (?)", (digest(token),))
        return token


def password_hash(password, salt=None):
    salt = salt or secrets.token_bytes(16)
    key = hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=1,
                         dklen=32, maxmem=64 * 1024**2)
    return base64.b64encode(salt + key).decode()


def check_password(password, reference):
    return hmac.compare_digest(reference, password_hash(password, base64.b64decode(reference)[:16]))


def validate_member(email, password):
    if not isinstance(email, str) or not isinstance(password, str):
        raise ValueError("Enter an email and password.")
    email = email.strip().casefold()
    if not 3 <= len(email) <= 254 or "@" not in email or any(c.isspace() for c in email):
        raise ValueError("Enter a valid email address.")
    if not 12 <= len(password) <= 1024:
        raise ValueError("Use a password of 12 to 1,024 characters.")
    return email


def register_audio(db, memory_id, fingerprint):
    previous = db.execute("SELECT fingerprint FROM audio WHERE id=?", (memory_id,)).fetchone()
    if previous and previous[0] == fingerprint:
        return
    db.execute("INSERT OR REPLACE INTO audio VALUES (?,?)", (memory_id, fingerprint))
    db.execute("DELETE FROM versions WHERE id=?", (memory_id,))
    db.execute("INSERT INTO versions VALUES (?, 'original', ?, 'queued', NULL, NULL)",
               (memory_id, fingerprint))


def reconcile(folder):
    """Recover uploads interrupted between filesystem replacement and SQLite commit."""
    with database(folder) as db:
        db.execute("UPDATE versions SET state='queued' WHERE state='running' OR state='setup'")
        for path in folder.iterdir():
            try:
                memory_id = str(uuid.UUID(path.name))
            except ValueError:
                continue
            if db.execute("SELECT 1 FROM removed WHERE id=?", (memory_id,)).fetchone():
                shutil.rmtree(path)
                continue
            if not (path / "memory.json").is_file() or not (path / "recording.m4a").is_file():
                continue
            with (path / "recording.m4a").open("rb") as audio:
                checksum = hashlib.sha256()
                for chunk in iter(lambda: audio.read(256 * 1024), b""):
                    checksum.update(chunk)
            register_audio(db, memory_id, checksum.hexdigest())


class SpeechWorker(threading.Thread):
    def __init__(self, folder, models):
        super().__init__(name="mementa-speech", daemon=True)
        self.folder, self.models = folder, models
        self.wake = threading.Event()
        self.stopping = threading.Event()

    def next_job(self):
        with database(self.folder) as db:
            db.execute("BEGIN IMMEDIATE")
            job = db.execute("SELECT * FROM versions WHERE state='queued' ORDER BY rowid LIMIT 1").fetchone()
            if job:
                db.execute("UPDATE versions SET state='running' WHERE id=? AND target=?",
                           (job["id"], job["target"]))
            return job

    def process(self, job):
        result, message, state = None, None, "ready"
        try:
            if job["target"] == "original":
                result = self.models.transcribe(self.folder / job["id"] / "recording.m4a")
            else:
                with database(self.folder) as db:
                    row = db.execute("SELECT result FROM versions WHERE id=? AND target='original' AND fingerprint=?",
                                     (job["id"], job["fingerprint"])).fetchone()
                if not row or not row["result"]:
                    return
                result = self.models.translate(json.loads(row["result"]), job["target"])
        except ModelUnavailable as exc:
            message, state = str(exc), "setup"
        except Exception as exc:
            # Family audio, paths and provider output should never appear in browser errors.
            print("Speech processing failed:", type(exc).__name__, flush=True)
            message, state = "Processing could not finish. Check the models and retry.", "failed"
        with database(self.folder) as db:
            db.execute("UPDATE versions SET state=?, message=?, result=? WHERE id=? AND target=? AND fingerprint=?",
                       (state, message, json.dumps(result, ensure_ascii=False) if result else None,
                        job["id"], job["target"], job["fingerprint"]))

    def run(self):
        while not self.stopping.is_set():
            self.wake.clear()
            job = self.next_job()
            if job:
                self.process(job)
            else:
                self.wake.wait(10)
