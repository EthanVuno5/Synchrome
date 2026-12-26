#!/usr/bin/env python3
"""Native Messaging host adapter for Chrome and Brave.

Reads length-prefixed JSON from stdin, forwards to the local TabBridge UDS broker,
and writes broker responses back to stdout. Never write logs to stdout.
"""

from __future__ import annotations

import fcntl
import logging
import os
import socket
import subprocess
import sys
import threading
import time
from logging.handlers import RotatingFileHandler
from pathlib import Path

# Ensure repo root is on sys.path when launched directly by Chrome/Brave.
REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from native.core.auth import (  # noqa: E402
    get_or_create_ipc_secret,
    get_runtime_dir,
    get_socket_path,
)
from native.core.protocol import PROTOCOL_VERSION  # noqa: E402
from native.ipc.framing import (  # noqa: E402
    FramingError,
    read_socket_frame,
    read_stream_frame,
    write_socket_frame,
    write_stream_frame,
)


def _setup_logger() -> logging.Logger:
    logger = logging.getLogger("tabbridge.host")
    if logger.handlers:
        return logger
    logger.setLevel(logging.INFO)
    log_path = get_runtime_dir() / "host.log"
    handler = RotatingFileHandler(log_path, maxBytes=256 * 1024, backupCount=2)
    os.chmod(log_path, 0o600)
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    logger.addHandler(handler)
    return logger


def _connect_or_spawn_broker(logger: logging.Logger) -> socket.socket:
    sock_path = get_socket_path()
    secret = get_or_create_ipc_secret()
    host_pid = os.getpid()
    lock_path = get_runtime_dir() / "broker.lock"

    for attempt in range(25):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            sock.connect(str(sock_path))
            write_socket_frame(
                sock,
                {"type": "ipc_auth", "token": secret, "host_pid": host_pid},
            )
            return sock
        except OSError:
            sock.close()
            if attempt == 0:
                lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
                try:
                    fcntl.flock(lock_fd, fcntl.LOCK_EX)
                    # Re-check under lock before spawning a broker
                    probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    try:
                        probe.connect(str(sock_path))
                        probe.close()
                    except OSError:
                        probe.close()
                        logger.info("spawning_broker host_pid=%d", host_pid)
                        subprocess.Popen(
                            [sys.executable, "-m", "native.core.broker"],
                            cwd=str(REPO_ROOT),
                            stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            start_new_session=True,
                        )
                finally:
                    fcntl.flock(lock_fd, fcntl.LOCK_UN)
                    os.close(lock_fd)
            time.sleep(0.1)

    raise RuntimeError("Timed out connecting to TabBridge broker")


def main() -> int:
    logger = _setup_logger()
    host_pid = os.getpid()
    logger.info("host_started pid=%d", host_pid)

    try:
        broker_sock = _connect_or_spawn_broker(logger)
    except Exception as exc:
        logger.error("broker_connect_failed error=%s", type(exc).__name__)
        write_stream_frame(
            sys.stdout.buffer,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "error",
                "code": "broker_unavailable",
                "message": "Could not connect to local TabBridge broker",
            },
        )
        return 1

    stop_event = threading.Event()
    stdout_lock = threading.Lock()

    def _broker_to_stdout() -> None:
        try:
            while not stop_event.is_set():
                frame = read_socket_frame(broker_sock)
                if frame is None:
                    break
                with stdout_lock:
                    write_stream_frame(sys.stdout.buffer, frame)
        except (FramingError, OSError) as exc:
            logger.warning("broker_read_ended error=%s", type(exc).__name__)
        finally:
            stop_event.set()

    reader_thread = threading.Thread(target=_broker_to_stdout, daemon=True)
    reader_thread.start()

    try:
        while not stop_event.is_set():
            frame = read_stream_frame(sys.stdin.buffer)
            if frame is None:
                break
            write_socket_frame(broker_sock, frame)
    except (FramingError, OSError) as exc:
        logger.warning("stdin_read_ended error=%s", type(exc).__name__)
    finally:
        stop_event.set()
        try:
            broker_sock.close()
        except OSError:
            pass
        logger.info("host_stopped pid=%d", host_pid)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
