"""Local IPC runtime directory, permissions, and peer authentication helpers."""

from __future__ import annotations

import fcntl
import hmac
import os
import secrets
from pathlib import Path


def get_runtime_dir() -> Path:
    """Return the runtime data directory, creating it with user-only permissions."""
    override = os.environ.get("TABBRIDGE_DATA_DIR")
    if override:
        base = Path(override)
    else:
        base = Path.home() / "Library" / "Application Support" / "TabBridge" / "data"
    base.mkdir(parents=True, exist_ok=True)
    os.chmod(base, 0o700)
    return base


def get_socket_path() -> Path:
    return get_runtime_dir() / "broker.sock"


def get_or_create_ipc_secret() -> str:
    """Load or generate a per-install 256-bit secret with 0600 permissions."""
    runtime_dir = get_runtime_dir()
    lock_path = runtime_dir / "ipc.lock"
    secret_path = runtime_dir / "ipc.secret"

    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        if secret_path.exists():
            os.chmod(secret_path, 0o600)
            token = secret_path.read_text(encoding="utf-8").strip()
            if len(token) >= 32:
                return token

        token = secrets.token_hex(32)
        fd = os.open(secret_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, (token + "\n").encode("utf-8"))
        finally:
            os.close(fd)
        return token
    finally:
        fcntl.flock(lock_fd, fcntl.LOCK_UN)
        os.close(lock_fd)


def verify_ipc_secret(candidate: str, expected: str) -> bool:
    if not isinstance(candidate, str) or not candidate:
        return False
    return hmac.compare_digest(candidate, expected)
