"""Length-prefixed JSON framing for Native Messaging and Unix domain sockets."""

from __future__ import annotations

import json
import socket
import struct
from typing import Any, BinaryIO

from native.core.protocol import MAX_MESSAGE_BYTES


class FramingError(ValueError):
    """Raised when a frame is malformed or exceeds size bounds."""


def encode_frame(payload: dict[str, Any]) -> bytes:
    body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(body) > MAX_MESSAGE_BYTES:
        raise FramingError(f"Outbound frame exceeds {MAX_MESSAGE_BYTES} bytes")
    return struct.pack("<I", len(body)) + body


def read_stream_frame(stream: BinaryIO) -> dict[str, Any] | None:
    """Read one 4-byte little-endian length-prefixed JSON frame from a binary stream."""
    header = stream.read(4)
    if not header:
        return None
    if len(header) < 4:
        raise FramingError("Truncated frame length header")
    (length,) = struct.unpack("<I", header)
    if length == 0 or length > MAX_MESSAGE_BYTES:
        raise FramingError(f"Frame length out of bounds: {length}")
    body = stream.read(length)
    if len(body) < length:
        raise FramingError("Truncated frame body")
    try:
        decoded = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise FramingError("Invalid UTF-8 or JSON payload") from exc
    if not isinstance(decoded, dict):
        raise FramingError("Frame payload must be a JSON object")
    return decoded


def write_stream_frame(stream: BinaryIO, payload: dict[str, Any]) -> None:
    stream.write(encode_frame(payload))
    stream.flush()


def recv_exact(sock: socket.socket, n: int) -> bytes | None:
    chunks: list[bytes] = []
    remaining = n
    while remaining > 0:
        chunk = sock.recv(remaining)
        if not chunk:
            if not chunks:
                return None
            raise FramingError("Socket closed mid-frame")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def read_socket_frame(sock: socket.socket) -> dict[str, Any] | None:
    header = recv_exact(sock, 4)
    if header is None:
        return None
    (length,) = struct.unpack("<I", header)
    if length == 0 or length > MAX_MESSAGE_BYTES:
        raise FramingError(f"Socket frame length out of bounds: {length}")
    body = recv_exact(sock, length)
    if body is None:
        raise FramingError("Socket closed before frame body")
    try:
        decoded = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise FramingError("Invalid UTF-8 or JSON socket payload") from exc
    if not isinstance(decoded, dict):
        raise FramingError("Socket frame payload must be a JSON object")
    return decoded


def write_socket_frame(sock: socket.socket, payload: dict[str, Any]) -> None:
    sock.sendall(encode_frame(payload))
