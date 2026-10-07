#!/usr/bin/env python3
"""Signup service for deloan.xyz behind nginx: POST /api/subscribe -> SQLite.

Standard library only. Listens on 127.0.0.1 (nginx terminates TLS, limits
rates and body size). Same checks as functions/api/subscribe.js, so the site
behaves the same on a VPS or on Cloudflare Pages.

  DELOAN_SIGNUP_DB=/var/lib/deloan-signup/signups.db DELOAN_SIGNUP_PORT=8787 signup.py
"""
import json
import os
import re
import sqlite3
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DB_PATH = os.environ.get("DELOAN_SIGNUP_DB", "signups.db")
PORT = int(os.environ.get("DELOAN_SIGNUP_PORT", "8787"))
EMAIL = re.compile(r"^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$")
ADDR = re.compile(r"^g1[02-9ac-hj-np-z]{38}$")
INTERESTS = {"lend", "borrow", "lp", "season", "build"}
SCHEMA = """CREATE TABLE IF NOT EXISTS signups (
  email      TEXT PRIMARY KEY,
  address    TEXT NOT NULL DEFAULT '',
  interests  TEXT NOT NULL DEFAULT '[]',
  source     TEXT NOT NULL DEFAULT '',
  consent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)"""
UPSERT = """INSERT INTO signups (email, address, interests, source, consent_at, created_at, updated_at)
VALUES (:email, :address, :interests, :source, :consent, :now, :now)
ON CONFLICT(email) DO UPDATE SET
  address = COALESCE(NULLIF(excluded.address, ''), signups.address),
  interests = CASE WHEN excluded.interests = '[]' THEN signups.interests ELSE excluded.interests END,
  consent_at = COALESCE(excluded.consent_at, signups.consent_at),
  updated_at = excluded.updated_at"""

_lock = threading.Lock()


def db():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


def validate(d):
    """Returns (row, error). A filled honeypot returns (None, None): accept silently."""
    if not isinstance(d, dict):
        return None, "bad json"
    if d.get("company"):
        return None, None
    email = str(d.get("email") or "").strip().lower()
    address = str(d.get("address") or "").strip().lower()
    interests = d.get("interests") if isinstance(d.get("interests"), list) else []
    interests = [i for i in interests if i in INTERESTS][:5]
    source = str(d.get("source") or "")[:16]
    if not EMAIL.match(email):
        return None, "email"
    if address and not ADDR.match(address):
        return None, "address"
    if source == "join" and not d.get("consentAt"):
        return None, "consent"
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    return {"email": email, "address": address, "interests": json.dumps(interests), "source": source,
            "consent": now if d.get("consentAt") else None, "now": now}, None


class Handler(BaseHTTPRequestHandler):
    server_version = "deloan"
    sys_version = ""

    def reply(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if self.path != "/api/subscribe":
            return self.reply(404, {"error": "not found"})
        n = int(self.headers.get("content-length") or 0)
        if n <= 0 or n > 4096:
            return self.reply(413, {"error": "size"})
        try:
            d = json.loads(self.rfile.read(n))
        except ValueError:
            return self.reply(400, {"error": "bad json"})
        row, err = validate(d)
        if err:
            return self.reply(400, {"error": err})
        if row:
            with _lock, db() as conn:
                conn.execute(UPSERT, row)
        return self.reply(200, {"ok": True})

    def do_GET(self):
        self.reply(405, {"error": "POST only"})

    def log_message(self, *args):
        pass  # no access log here: nginx logs requests, and this holds personal data


def main():
    with db() as conn:
        conn.execute(SCHEMA)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
