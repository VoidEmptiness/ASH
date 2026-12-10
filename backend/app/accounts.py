from __future__ import annotations

import hashlib
import hmac
import json
import logging
import re
import secrets
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

log = logging.getLogger("ash.accounts")

PBKDF2_ITERATIONS = 260_000
SALT_BYTES = 16
SESSION_TTL = 30 * 24 * 3600

USERNAME_RE = re.compile(r"^[A-Za-zА-Яа-яЁё0-9_.-]{2,32}$")
MIN_PASSWORD_LENGTH = 4

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY,
    username      TEXT    NOT NULL,
    username_key  TEXT    NOT NULL UNIQUE,
    salt          TEXT    NOT NULL,
    password_hash TEXT    NOT NULL,
    iterations    INTEGER NOT NULL,
    created_at    REAL    NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL,
    expires_at REAL    NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


class AuthError(Exception):
    def __init__(self, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code


@dataclass
class User:
    id: int
    username: str
    salt: str
    password_hash: str
    iterations: int
    created_at: float

    def public(self) -> dict[str, Any]:
        return {"id": self.id, "username": self.username, "created_at": self.created_at}


def hash_password(password: str, salt: bytes | None = None, iterations: int = PBKDF2_ITERATIONS) -> tuple[str, str]:
    salt = salt or secrets.token_bytes(SALT_BYTES)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return salt.hex(), digest.hex()


def verify_password(password: str, user: User) -> bool:
    try:
        salt = bytes.fromhex(user.salt)
        expected = bytes.fromhex(user.password_hash)
    except ValueError:
        return False
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, user.iterations)
    return hmac.compare_digest(digest, expected)


def validate_credentials(username: str, password: str) -> tuple[str, str]:
    username = (username or "").strip()
    password = password or ""
    if not USERNAME_RE.match(username):
        raise AuthError(
            "Имя пользователя: 2–32 символа, буквы, цифры, точка, дефис или подчёркивание",
        )
    if len(password) < MIN_PASSWORD_LENGTH:
        raise AuthError(f"Пароль должен быть не короче {MIN_PASSWORD_LENGTH} символов")
    if len(password) > 256:
        raise AuthError("Пароль слишком длинный")
    return username, password


class AccountStore:
    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.path = data_dir / "ash.db"
        self._lock = threading.RLock()
        self._conn = self._open()
        with self._lock:
            self._conn.executescript(SCHEMA)
            self._conn.commit()
            self._migrate_legacy()
            self._conn.execute("DELETE FROM sessions WHERE expires_at < ?", (time.time(),))
            self._conn.commit()

    def _open(self) -> sqlite3.Connection:
        try:
            self.data_dir.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(self.path, check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            return conn
        except (OSError, sqlite3.Error) as exc:
            log.error("Не удалось открыть базу аккаунтов %s: %s — работаю в памяти", self.path, exc)
            conn = sqlite3.connect(":memory:", check_same_thread=False)
            conn.row_factory = sqlite3.Row
            return conn

    def _migrate_legacy(self) -> None:
        legacy = self.data_dir / "users.json"
        if not legacy.is_file():
            return
        try:
            raw = json.loads(legacy.read_text("utf-8"))
        except (OSError, ValueError) as exc:
            log.warning("Не удалось прочитать старый users.json: %s", exc)
            return
        items = raw.get("users") if isinstance(raw, dict) else None
        if not isinstance(items, list):
            return
        with self._lock:
            if self.count() > 0:
                return
            imported = 0
            next_id = 0
            for item in items:
                try:
                    user_id = int(item["id"])
                    username = str(item["username"]).strip()
                    salt = str(item["salt"])
                    password_hash = str(item["password_hash"])
                    iterations = int(item.get("iterations", PBKDF2_ITERATIONS))
                    created_at = float(item.get("created_at", time.time()))
                except (KeyError, TypeError, ValueError):
                    log.warning("Пропущена повреждённая запись аккаунта: %s", item)
                    continue
                if not username or not salt or not password_hash:
                    continue
                try:
                    self._conn.execute(
                        "INSERT OR IGNORE INTO users"
                        " (id, username, username_key, salt, password_hash, iterations, created_at)"
                        " VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (user_id, username, username.casefold(), salt, password_hash, iterations, created_at),
                    )
                except sqlite3.Error as exc:
                    log.warning("Не удалось перенести аккаунт %s: %s", username, exc)
                    continue
                imported += 1
                next_id = max(next_id, user_id + 1)
            try:
                stored_next = int(raw.get("next_id") or 0)
            except (TypeError, ValueError):
                stored_next = 0
            next_id = max(next_id, stored_next)
            self._set_meta("next_id", next_id)
            self._conn.commit()
        log.info("Аккаунты перенесены из users.json в SQLite: %s", imported)
        try:
            legacy.replace(legacy.with_name("users.json.migrated"))
        except OSError:
            pass

    def _get_meta(self, key: str, default: int = 0) -> int:
        row = self._conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        try:
            return int(row["value"]) if row else default
        except (TypeError, ValueError):
            return default

    def _set_meta(self, key: str, value: int) -> None:
        self._conn.execute(
            "INSERT INTO meta (key, value) VALUES (?, ?)"
            " ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, str(value)),
        )

    def _next_id(self) -> int:
        stored = self._get_meta("next_id", 0)
        row = self._conn.execute("SELECT MAX(id) AS max_id FROM users").fetchone()
        max_id = row["max_id"] if row and row["max_id"] is not None else -1
        return max(stored, max_id + 1)

    @staticmethod
    def _row_to_user(row: sqlite3.Row) -> User:
        return User(
            id=int(row["id"]),
            username=str(row["username"]),
            salt=str(row["salt"]),
            password_hash=str(row["password_hash"]),
            iterations=int(row["iterations"]),
            created_at=float(row["created_at"]),
        )

    def initialized(self) -> bool:
        with self._lock:
            return bool(self._conn.execute("SELECT 1 FROM users LIMIT 1").fetchone())

    def count(self) -> int:
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) AS total FROM users").fetchone()
            return int(row["total"]) if row else 0

    def all_users(self) -> list[User]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM users ORDER BY id").fetchall()
            return [self._row_to_user(row) for row in rows]

    def get(self, user_id: int) -> User | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
            return self._row_to_user(row) if row else None

    def find_by_username(self, username: str) -> User | None:
        target = username.strip().casefold()
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM users WHERE username_key = ?", (target,)
            ).fetchone()
            return self._row_to_user(row) if row else None

    def create(self, username: str, password: str) -> User:
        username, password = validate_credentials(username, password)
        salt, password_hash = hash_password(password)
        with self._lock:
            if self.find_by_username(username):
                raise AuthError("Это имя уже занято", status_code=409)
            user = User(
                id=self._next_id(),
                username=username,
                salt=salt,
                password_hash=password_hash,
                iterations=PBKDF2_ITERATIONS,
                created_at=time.time(),
            )
            try:
                self._conn.execute(
                    "INSERT INTO users"
                    " (id, username, username_key, salt, password_hash, iterations, created_at)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        user.id,
                        user.username,
                        user.username.casefold(),
                        user.salt,
                        user.password_hash,
                        user.iterations,
                        user.created_at,
                    ),
                )
                self._set_meta("next_id", user.id + 1)
                self._conn.commit()
            except sqlite3.Error as exc:
                self._conn.rollback()
                raise AuthError(f"Не удалось сохранить аккаунт: {exc}", status_code=500) from exc
        log.info("Создан аккаунт %s (id=%s)", user.username, user.id)
        return user

    def authenticate(self, username: str, password: str) -> User:
        user = self.find_by_username(username or "")
        if not user or not verify_password(password or "", user):
            raise AuthError("Неверное имя пользователя или пароль", status_code=401)
        return user

    def create_session(self, user: User) -> str:
        token = secrets.token_urlsafe(32)
        with self._lock:
            self._conn.execute(
                "INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)",
                (token, user.id, time.time() + SESSION_TTL),
            )
            self._conn.commit()
        return token

    def resolve_session(self, token: str | None) -> User | None:
        if not token:
            return None
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM sessions WHERE token = ?", (token,)
            ).fetchone()
            if row is None:
                return None
            if float(row["expires_at"]) < time.time():
                self._conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
                self._conn.commit()
                return None
            user = self.get(int(row["user_id"]))
            if user is None:
                self._conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
                self._conn.commit()
            return user

    def delete_session(self, token: str | None) -> None:
        if not token:
            return
        with self._lock:
            self._conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
            self._conn.commit()
