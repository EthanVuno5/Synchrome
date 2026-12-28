"""Single-process Unix domain socket broker for TabBridge (Milestone 1)."""

from __future__ import annotations

import json
import logging
import os
import selectors
import signal
import socket
import time
from dataclasses import dataclass
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

from native.core.auth import (
    get_or_create_ipc_secret,
    get_runtime_dir,
    get_socket_path,
    verify_ipc_secret,
)
from native.core.protocol import (
    PROTOCOL_VERSION,
    ProtocolValidationError,
    validate_message,
)
from native.ipc.framing import FramingError, read_socket_frame, write_socket_frame
from native.storage.db import TabBridgeStore


def _setup_logger() -> logging.Logger:
    logger = logging.getLogger("tabbridge.broker")
    if logger.handlers:
        return logger
    logger.setLevel(logging.INFO)
    log_path = get_runtime_dir() / "broker.log"
    handler = RotatingFileHandler(log_path, maxBytes=256 * 1024, backupCount=2)
    os.chmod(log_path, 0o600)
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    logger.addHandler(handler)
    return logger


@dataclass
class ClientSession:
    sock: socket.socket
    authenticated: bool = False
    host_pid: int = 0
    instance_id: str | None = None
    browser_family: str = "chrome"
    profile_label: str = "chrome-default"
    profile_color: str = "#2563eb"


class TabBridgeBroker:
    """Event-driven local UDS broker coordinating native-host adapters and SQLite state."""

    def __init__(
        self,
        socket_path: Path | None = None,
        db_path: Path | None = None,
        idle_exit_seconds: float = 5.0,
    ) -> None:
        self.socket_path = socket_path or get_socket_path()
        self.secret = get_or_create_ipc_secret()
        self.logger = _setup_logger()
        self.store = TabBridgeStore(db_path=db_path)
        self.selector = selectors.DefaultSelector()
        self.clients: dict[socket.socket, ClientSession] = {}
        self.peer_audio: dict[str, dict[str, Any]] = {}
        self.audio_prefs_path = self.socket_path.parent / "shared_audio_prefs.json"
        self.shared_audio_prefs = self._load_audio_prefs()
        self.server_sock: socket.socket | None = None
        self.running = False
        self.broker_pid = os.getpid()
        self.idle_exit_seconds = idle_exit_seconds
        self._last_nonempty_at: float | None = None

    def start(self) -> None:
        if self.socket_path.exists():
            probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                probe.connect(str(self.socket_path))
                probe.close()
                raise RuntimeError("Another TabBridge broker is already running")
            except OSError:
                probe.close()
                self.socket_path.unlink(missing_ok=True)

        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(str(self.socket_path))
        os.chmod(self.socket_path, 0o600)
        srv.listen(16)
        srv.setblocking(False)
        self.server_sock = srv
        self.selector.register(srv, selectors.EVENT_READ, data=None)
        self.running = True
        self.logger.info("broker_started pid=%d", self.broker_pid)

    def stop(self) -> None:
        self.running = False
        for sock in list(self.clients.keys()):
            self._close_client(sock, broadcast=False)
        if self.server_sock is not None:
            try:
                self.selector.unregister(self.server_sock)
            except KeyError:
                pass
            self.server_sock.close()
            self.server_sock = None
        self.selector.close()
        self.store.close()
        self.socket_path.unlink(missing_ok=True)
        self.logger.info("broker_stopped pid=%d", self.broker_pid)

    def run_forever(self) -> None:
        self.start()
        try:
            while self.running:
                events = self.selector.select(timeout=1.0)
                for key, _ in events:
                    if key.fileobj is self.server_sock:
                        self._accept_client()
                    else:
                        self._handle_client_read(key.fileobj)  # type: ignore[arg-type]
                if self.clients:
                    self._last_nonempty_at = time.monotonic()
                elif (
                    self._last_nonempty_at is not None
                    and self.idle_exit_seconds > 0
                    and (time.monotonic() - self._last_nonempty_at) >= self.idle_exit_seconds
                ):
                    self.logger.info("broker_idle_exit pid=%d", self.broker_pid)
                    self.running = False
        finally:
            self.stop()

    def _accept_client(self) -> None:
        assert self.server_sock is not None
        conn, _ = self.server_sock.accept()
        conn.setblocking(True)
        self.clients[conn] = ClientSession(sock=conn)
        self.selector.register(conn, selectors.EVENT_READ, data=conn)

    def _close_client(self, sock: socket.socket, broadcast: bool = True) -> None:
        session = self.clients.pop(sock, None)
        try:
            self.selector.unregister(sock)
        except (KeyError, ValueError):
            pass
        try:
            sock.close()
        except OSError:
            pass
        if session and session.instance_id:
            still_connected = any(
                c.instance_id == session.instance_id for c in self.clients.values()
            )
            if not still_connected:
                self.store.mark_instance_offline(session.instance_id)
                self.peer_audio.pop(session.instance_id, None)
                self.logger.info("instance_disconnected instance=%s", session.instance_id[:8])
                if broadcast:
                    self._broadcast_remote_state(exclude_sock=None)
                    self._broadcast_remote_audio_state(exclude_sock=None)

    def _connected_instance_count(self) -> int:
        return len(
            {c.instance_id for c in self.clients.values() if c.authenticated and c.instance_id}
        )

    def _handle_client_read(self, sock: socket.socket) -> None:
        session = self.clients.get(sock)
        if session is None:
            return
        try:
            frame = read_socket_frame(sock)
        except FramingError as exc:
            self.logger.warning("framing_error code=framing_error msg=%s", str(exc))
            self._safe_send(
                sock,
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "error",
                    "code": "framing_error",
                    "message": "Invalid frame",
                },
            )
            self._close_client(sock)
            return

        if frame is None:
            self._close_client(sock)
            return

        if not session.authenticated:
            if frame.get("type") != "ipc_auth" or not verify_ipc_secret(
                str(frame.get("token", "")), self.secret
            ):
                self.logger.warning("ipc_auth_failed")
                self._close_client(sock)
                return
            host_pid = frame.get("host_pid")
            session.authenticated = True
            session.host_pid = host_pid if isinstance(host_pid, int) else 0
            self.logger.info("ipc_auth_ok host_pid=%d", session.host_pid)
            return

        try:
            msg = validate_message(frame)
        except ProtocolValidationError as exc:
            self.logger.warning("validation_error code=%s", exc.code)
            self._safe_send(
                sock,
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "error",
                    "code": exc.code,
                    "message": exc.message,
                },
            )
            return

        self._dispatch(session, msg)

    def _dispatch(self, session: ClientSession, msg: dict[str, Any]) -> None:
        msg_type = msg["type"]
        instance_id = msg["source_instance_id"]
        session.instance_id = instance_id

        is_new_instance = False
        if msg_type == "hello":
            family = msg["browser_family"]
            session.browser_family = family
            session.profile_label = msg["profile_label"]
            session.profile_color = msg["profile_color"]
            is_new_instance = self.store.upsert_instance(
                browser_instance_id=instance_id,
                browser_family=family,
                profile_label=msg["profile_label"],
                profile_color=msg["profile_color"],
            )
            self.logger.info(
                "hello instance=%s family=%s host_pid=%d",
                instance_id[:8],
                family,
                session.host_pid,
            )
            self._broadcast_remote_state(exclude_sock=session.sock)

        elif msg_type == "transfer_request":
            self._handle_transfer(session, msg)
            return

        elif msg_type == "mirror_start":
            self._handle_mirror_start(session, msg)
            return

        elif msg_type == "mirror_bind":
            self._handle_mirror_bind(session, msg)
            return

        elif msg_type == "mirror_update":
            self._handle_mirror_update(session, msg)
            return

        elif msg_type == "mirror_control":
            self._handle_mirror_control(session, msg)
            return

        elif msg_type == "browser_mirror_start":
            self._handle_browser_mirror_start(session, msg)
            return

        elif msg_type == "browser_mirror_control":
            self._handle_browser_mirror_control(session, msg)
            return

        elif msg_type == "settings_update":
            self._handle_settings_update(session, msg)
            return

        elif msg_type == "audio_state_update":
            self._handle_audio_state_update(session, msg)
            return

        elif msg_type == "audio_control":
            self._handle_audio_control(session, msg)
            return

        elif msg_type == "audio_prefs_update":
            self._handle_audio_prefs_update(session, msg)
            return

        elif msg_type == "snapshot":
            applied = self.store.reconcile_snapshot(
                event_id=msg["event_id"],
                browser_instance_id=instance_id,
                sequence=msg["sequence"],
                tabs=msg["tabs"],
            )
            if applied:
                self.logger.info(
                    "snapshot instance=%s seq=%d tab_count=%d",
                    instance_id[:8],
                    msg["sequence"],
                    len(msg["tabs"]),
                )
                self._broadcast_remote_state(exclude_sock=session.sock)

        elif msg_type == "pause":
            applied = self.store.set_paused(
                event_id=msg["event_id"],
                browser_instance_id=instance_id,
                paused=msg["paused"],
            )
            if applied:
                self.logger.info(
                    "pause instance=%s paused=%s",
                    instance_id[:8],
                    msg["paused"],
                )
                self._broadcast_remote_state(exclude_sock=session.sock)

        remote_tabs = self.store.get_remote_tabs(instance_id)
        if msg_type == "get_state":
            self._send_remote_state(session, remote_tabs, msg["event_id"])
            return

        reply_type = "pong" if msg_type == "ping" else "ack"
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": reply_type,
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )
        if msg_type == "hello":
            pending = self.store.get_pending_shared_settings(
                instance_id, is_new_instance=is_new_instance
            )
            if pending is not None:
                self._send_shared_settings(session, msg["event_id"], pending)
                self.store.mark_settings_synced(instance_id, pending["version"])
            if remote_tabs:
                self._send_remote_state(session, remote_tabs, msg["event_id"])
            if self.peer_audio:
                self._send_remote_audio_state(session, msg["event_id"])
            if self.shared_audio_prefs:
                self._send_shared_audio_prefs(session, msg["event_id"])

    def _connected_peers_for(self, exclude_instance_id: str) -> list[dict[str, str]]:
        seen: dict[str, dict[str, str]] = {}
        for client in self.clients.values():
            if (
                not client.authenticated
                or not client.instance_id
                or client.instance_id == exclude_instance_id
            ):
                continue
            seen[client.instance_id] = {
                "instance_id": client.instance_id,
                "browser_family": client.browser_family,
                "profile_label": client.profile_label,
                "profile_color": client.profile_color,
            }
        return list(seen.values())

    def _handle_transfer(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        event_id = msg["event_id"]
        raw_target = msg["target_instance_id"]
        target_id = raw_target
        target_window_number: int | None = None
        if "@win:" in raw_target:
            base_id, win_part = raw_target.split("@win:", 1)
            target_id = base_id
            if win_part.isdigit():
                target_window_number = int(win_part)

        if not self.store.record_event_if_new(event_id, instance_id, "transfer_request"):
            remote_tabs = self.store.get_remote_tabs(instance_id)
            self._safe_send(
                session.sock,
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "ack",
                    "event_id": event_id,
                    "host_pid": session.host_pid,
                    "broker_pid": self.broker_pid,
                    "connected_instances": self._connected_instance_count(),
                    "remote_tab_count": len(remote_tabs),
                },
            )
            return

        target_peer: ClientSession | None = None
        for client in self.clients.values():
            if not client.authenticated or not client.instance_id or client.instance_id == instance_id:
                continue
            if not target_id or client.instance_id == target_id:
                target_peer = client
                break

        if target_peer is None:
            self._safe_send(
                session.sock,
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "error",
                    "code": "no_target_browser",
                    "message": "No connected destination browser",
                },
            )
            return

        self.logger.info(
            "transfer src=%s dst=%s count=%d",
            instance_id[:8],
            (target_peer.instance_id or "")[:8],
            len(msg["tabs"]),
        )
        self._safe_send(
            target_peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "transfer_deliver",
                "event_id": event_id,
                "source_instance_id": instance_id,
                "source_browser_family": session.browser_family,
                "source_profile_label": session.profile_label,
                "target_window_number": target_window_number,
                "tabs": msg["tabs"],
            },
        )
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": event_id,
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _find_peer(self, target_instance_id: str, exclude_instance_id: str) -> ClientSession | None:
        base_target_id = target_instance_id.split("@win:", 1)[0] if "@win:" in target_instance_id else target_instance_id
        for client in self.clients.values():
            if not client.authenticated or not client.instance_id or client.instance_id == exclude_instance_id:
                continue
            if not base_target_id or client.instance_id == base_target_id:
                return client
        return None

    def _send_mirror_state(self, peer: ClientSession, event_id: str) -> None:
        if not peer.instance_id:
            return
        mirrors = self.store.get_mirrors_for_instance(peer.instance_id)
        browser_mirrors = self.store.get_browser_mirrors_for_instance(peer.instance_id)
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "mirror_state",
                "event_id": event_id,
                "mirrors": mirrors,
                "browser_mirrors": browser_mirrors,
            },
        )

    def _notify_mirror_peers(self, instance_ids: tuple[str, ...], event_id: str) -> None:
        for client in list(self.clients.values()):
            if client.authenticated and client.instance_id in instance_ids:
                self._send_mirror_state(client, event_id)

    def _handle_mirror_start(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        target_id = msg["target_instance_id"]
        target_peer = self._find_peer(target_id, instance_id)
        if target_peer is None or not target_peer.instance_id:
            self._safe_send(
                session.sock,
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "error",
                    "code": "no_target_browser",
                    "message": "Destination browser for mirror is not connected",
                },
            )
            return

        tab = msg["tab"]
        created = self.store.create_mirror(
            event_id=msg["event_id"],
            mirror_id=msg["mirror_id"],
            source_instance_id=instance_id,
            source_tab_instance_id=tab["tab_instance_id"],
            target_instance_id=target_peer.instance_id,
            url=tab["url"],
            hostname=tab["hostname"],
            title=tab["title"],
        )
        if created:
            bm_rules = self.store.get_browser_mirrors_for_instance(instance_id)
            focus_on_open = any(
                b["focus_on_update"]
                and b["source_instance_id"] == instance_id
                and b["target_instance_id"] == target_peer.instance_id
                for b in bm_rules
            )
            self._safe_send(
                target_peer.sock,
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "mirror_deliver",
                    "event_id": msg["event_id"],
                    "causation_id": msg["event_id"],
                    "mirror_id": msg["mirror_id"],
                    "mode": "open",
                    "focus_on_update": focus_on_open,
                    "source_instance_id": instance_id,
                    "target_tab_instance_id": None,
                    "url": tab["url"],
                    "title": tab["title"],
                },
            )
            self._notify_mirror_peers((instance_id, target_peer.instance_id), msg["event_id"])

        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _send_shared_settings(
        self, peer: ClientSession, event_id: str, settings: dict[str, Any]
    ) -> None:
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_settings",
                "event_id": event_id,
                "excluded_domains": settings["excluded_domains"],
                "show_full_url": settings["show_full_url"],
                "duplicate_policy": settings["duplicate_policy"],
            },
        )

    def _handle_settings_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        updated = self.store.update_shared_settings(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            excluded_domains=msg["excluded_domains"],
            show_full_url=msg["show_full_url"],
            duplicate_policy=msg["duplicate_policy"],
        )
        if updated:
            for sock, client in list(self.clients.items()):
                if sock is not session.sock and client.authenticated and client.instance_id:
                    self._send_shared_settings(client, msg["event_id"], updated)
                    self.store.mark_settings_synced(client.instance_id, updated["version"])
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _handle_browser_mirror_start(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        target_peer = self._find_peer(msg["target_instance_id"], instance_id)
        if target_peer is None or not target_peer.instance_id:
            self._safe_send(
                session.sock,
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "error",
                    "code": "no_target_browser",
                    "message": "Destination browser for whole-browser mirror is not connected",
                },
            )
            return

        created = self.store.upsert_browser_mirror(
            event_id=msg["event_id"],
            rule_id=msg["rule_id"],
            source_instance_id=instance_id,
            target_instance_id=target_peer.instance_id,
        )
        if created:
            self._notify_mirror_peers((instance_id, target_peer.instance_id), msg["event_id"])

        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _send_shared_settings(
        self, peer: ClientSession, event_id: str, settings: dict[str, Any]
    ) -> None:
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_settings",
                "event_id": event_id,
                "excluded_domains": settings["excluded_domains"],
                "show_full_url": settings["show_full_url"],
                "duplicate_policy": settings["duplicate_policy"],
            },
        )

    def _handle_settings_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        updated = self.store.update_shared_settings(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            excluded_domains=msg["excluded_domains"],
            show_full_url=msg["show_full_url"],
            duplicate_policy=msg["duplicate_policy"],
        )
        if updated:
            for sock, client in list(self.clients.items()):
                if sock is not session.sock and client.authenticated and client.instance_id:
                    self._send_shared_settings(client, msg["event_id"], updated)
                    self.store.mark_settings_synced(client.instance_id, updated["version"])
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _handle_browser_mirror_control(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        controlled = self.store.control_browser_mirror(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            rule_id=msg["rule_id"],
            action=msg["action"],
        )
        if controlled:
            self._notify_mirror_peers(
                (controlled["source_instance_id"], controlled["target_instance_id"]),
                msg["event_id"],
            )
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _send_shared_settings(
        self, peer: ClientSession, event_id: str, settings: dict[str, Any]
    ) -> None:
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_settings",
                "event_id": event_id,
                "excluded_domains": settings["excluded_domains"],
                "show_full_url": settings["show_full_url"],
                "duplicate_policy": settings["duplicate_policy"],
            },
        )

    def _handle_settings_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        updated = self.store.update_shared_settings(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            excluded_domains=msg["excluded_domains"],
            show_full_url=msg["show_full_url"],
            duplicate_policy=msg["duplicate_policy"],
        )
        if updated:
            for sock, client in list(self.clients.items()):
                if sock is not session.sock and client.authenticated and client.instance_id:
                    self._send_shared_settings(client, msg["event_id"], updated)
                    self.store.mark_settings_synced(client.instance_id, updated["version"])
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _handle_mirror_bind(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        self.store.bind_mirror_target(
            mirror_id=msg["mirror_id"],
            target_instance_id=instance_id,
            target_tab_instance_id=msg["target_tab_instance_id"],
        )
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _send_shared_settings(
        self, peer: ClientSession, event_id: str, settings: dict[str, Any]
    ) -> None:
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_settings",
                "event_id": event_id,
                "excluded_domains": settings["excluded_domains"],
                "show_full_url": settings["show_full_url"],
                "duplicate_policy": settings["duplicate_policy"],
            },
        )

    def _handle_settings_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        updated = self.store.update_shared_settings(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            excluded_domains=msg["excluded_domains"],
            show_full_url=msg["show_full_url"],
            duplicate_policy=msg["duplicate_policy"],
        )
        if updated:
            for sock, client in list(self.clients.items()):
                if sock is not session.sock and client.authenticated and client.instance_id:
                    self._send_shared_settings(client, msg["event_id"], updated)
                    self.store.mark_settings_synced(client.instance_id, updated["version"])
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _handle_browser_mirror_start(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        target_peer = self._find_peer(msg["target_instance_id"], instance_id)
        if target_peer is None or not target_peer.instance_id:
            self._safe_send(
                session.sock,
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "error",
                    "code": "no_target_browser",
                    "message": "Destination browser for whole-browser mirror is not connected",
                },
            )
            return

        created = self.store.upsert_browser_mirror(
            event_id=msg["event_id"],
            rule_id=msg["rule_id"],
            source_instance_id=instance_id,
            target_instance_id=target_peer.instance_id,
        )
        if created:
            self._notify_mirror_peers((instance_id, target_peer.instance_id), msg["event_id"])

        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _send_shared_settings(
        self, peer: ClientSession, event_id: str, settings: dict[str, Any]
    ) -> None:
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_settings",
                "event_id": event_id,
                "excluded_domains": settings["excluded_domains"],
                "show_full_url": settings["show_full_url"],
                "duplicate_policy": settings["duplicate_policy"],
            },
        )

    def _handle_settings_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        updated = self.store.update_shared_settings(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            excluded_domains=msg["excluded_domains"],
            show_full_url=msg["show_full_url"],
            duplicate_policy=msg["duplicate_policy"],
        )
        if updated:
            for sock, client in list(self.clients.items()):
                if sock is not session.sock and client.authenticated and client.instance_id:
                    self._send_shared_settings(client, msg["event_id"], updated)
                    self.store.mark_settings_synced(client.instance_id, updated["version"])
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _handle_browser_mirror_control(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        controlled = self.store.control_browser_mirror(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            rule_id=msg["rule_id"],
            action=msg["action"],
        )
        if controlled:
            self._notify_mirror_peers(
                (controlled["source_instance_id"], controlled["target_instance_id"]),
                msg["event_id"],
            )
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _send_shared_settings(
        self, peer: ClientSession, event_id: str, settings: dict[str, Any]
    ) -> None:
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_settings",
                "event_id": event_id,
                "excluded_domains": settings["excluded_domains"],
                "show_full_url": settings["show_full_url"],
                "duplicate_policy": settings["duplicate_policy"],
            },
        )

    def _handle_settings_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        updated = self.store.update_shared_settings(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            excluded_domains=msg["excluded_domains"],
            show_full_url=msg["show_full_url"],
            duplicate_policy=msg["duplicate_policy"],
        )
        if updated:
            for sock, client in list(self.clients.items()):
                if sock is not session.sock and client.authenticated and client.instance_id:
                    self._send_shared_settings(client, msg["event_id"], updated)
                    self.store.mark_settings_synced(client.instance_id, updated["version"])
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _handle_mirror_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        tab = msg["tab"]
        updated = self.store.apply_mirror_update(
            event_id=msg["event_id"],
            mirror_id=msg["mirror_id"],
            actor_instance_id=instance_id,
            sequence=msg["sequence"],
            url=tab["url"],
            hostname=tab["hostname"],
            title=tab["title"],
            force=msg["force"],
        )
        if updated:
            target_peer = self._find_peer(updated["target_instance_id"], instance_id)
            if target_peer is not None:
                self._safe_send(
                    target_peer.sock,
                    {
                        "protocol_version": PROTOCOL_VERSION,
                        "type": "mirror_deliver",
                        "event_id": msg["event_id"],
                        "causation_id": msg["event_id"],
                        "mirror_id": updated["mirror_id"],
                        "mode": "update",
                        "focus_on_update": updated["focus_on_update"],
                        "source_instance_id": instance_id,
                        "target_tab_instance_id": updated["target_tab_instance_id"],
                        "url": updated["url"],
                        "title": updated["title"],
                    },
                )
            self._notify_mirror_peers((instance_id, updated["target_instance_id"]), msg["event_id"])

        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _send_shared_settings(
        self, peer: ClientSession, event_id: str, settings: dict[str, Any]
    ) -> None:
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_settings",
                "event_id": event_id,
                "excluded_domains": settings["excluded_domains"],
                "show_full_url": settings["show_full_url"],
                "duplicate_policy": settings["duplicate_policy"],
            },
        )

    def _handle_settings_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        updated = self.store.update_shared_settings(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            excluded_domains=msg["excluded_domains"],
            show_full_url=msg["show_full_url"],
            duplicate_policy=msg["duplicate_policy"],
        )
        if updated:
            for sock, client in list(self.clients.items()):
                if sock is not session.sock and client.authenticated and client.instance_id:
                    self._send_shared_settings(client, msg["event_id"], updated)
                    self.store.mark_settings_synced(client.instance_id, updated["version"])
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _handle_browser_mirror_start(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        target_peer = self._find_peer(msg["target_instance_id"], instance_id)
        if target_peer is None or not target_peer.instance_id:
            self._safe_send(
                session.sock,
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "error",
                    "code": "no_target_browser",
                    "message": "Destination browser for whole-browser mirror is not connected",
                },
            )
            return

        created = self.store.upsert_browser_mirror(
            event_id=msg["event_id"],
            rule_id=msg["rule_id"],
            source_instance_id=instance_id,
            target_instance_id=target_peer.instance_id,
        )
        if created:
            self._notify_mirror_peers((instance_id, target_peer.instance_id), msg["event_id"])

        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _send_shared_settings(
        self, peer: ClientSession, event_id: str, settings: dict[str, Any]
    ) -> None:
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_settings",
                "event_id": event_id,
                "excluded_domains": settings["excluded_domains"],
                "show_full_url": settings["show_full_url"],
                "duplicate_policy": settings["duplicate_policy"],
            },
        )

    def _handle_settings_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        updated = self.store.update_shared_settings(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            excluded_domains=msg["excluded_domains"],
            show_full_url=msg["show_full_url"],
            duplicate_policy=msg["duplicate_policy"],
        )
        if updated:
            for sock, client in list(self.clients.items()):
                if sock is not session.sock and client.authenticated and client.instance_id:
                    self._send_shared_settings(client, msg["event_id"], updated)
                    self.store.mark_settings_synced(client.instance_id, updated["version"])
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _handle_browser_mirror_control(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        controlled = self.store.control_browser_mirror(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            rule_id=msg["rule_id"],
            action=msg["action"],
        )
        if controlled:
            self._notify_mirror_peers(
                (controlled["source_instance_id"], controlled["target_instance_id"]),
                msg["event_id"],
            )
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _send_shared_settings(
        self, peer: ClientSession, event_id: str, settings: dict[str, Any]
    ) -> None:
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_settings",
                "event_id": event_id,
                "excluded_domains": settings["excluded_domains"],
                "show_full_url": settings["show_full_url"],
                "duplicate_policy": settings["duplicate_policy"],
            },
        )

    def _handle_settings_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        updated = self.store.update_shared_settings(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            excluded_domains=msg["excluded_domains"],
            show_full_url=msg["show_full_url"],
            duplicate_policy=msg["duplicate_policy"],
        )
        if updated:
            for sock, client in list(self.clients.items()):
                if sock is not session.sock and client.authenticated and client.instance_id:
                    self._send_shared_settings(client, msg["event_id"], updated)
                    self.store.mark_settings_synced(client.instance_id, updated["version"])
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _handle_mirror_control(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        controlled = self.store.control_mirror(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            mirror_id=msg["mirror_id"],
            action=msg["action"],
        )
        if controlled:
            if msg["action"] == "focus_target":
                other_peer = self._find_peer(controlled["other_instance_id"], instance_id)
                if other_peer is not None:
                    self._safe_send(
                        other_peer.sock,
                        {
                            "protocol_version": PROTOCOL_VERSION,
                            "type": "mirror_deliver",
                            "event_id": msg["event_id"],
                            "causation_id": msg["event_id"],
                            "mirror_id": controlled["mirror_id"],
                            "mode": "focus",
                            "focus_on_update": True,
                            "source_instance_id": instance_id,
                            "target_tab_instance_id": controlled["other_tab_instance_id"],
                            "url": "https://tabbridge.invalid/focus",
                            "title": "",
                        },
                    )
                return
            if msg["action"] == "tab_closed" and controlled["sync_close"]:
                other_peer = self._find_peer(controlled["other_instance_id"], instance_id)
                if other_peer is not None:
                    self._safe_send(
                        other_peer.sock,
                        {
                            "protocol_version": PROTOCOL_VERSION,
                            "type": "mirror_deliver",
                            "event_id": msg["event_id"],
                            "causation_id": msg["event_id"],
                            "mirror_id": controlled["mirror_id"],
                            "mode": "close",
                            "focus_on_update": False,
                            "source_instance_id": instance_id,
                            "target_tab_instance_id": controlled["other_tab_instance_id"],
                            "url": "https://tabbridge.invalid/close",
                            "title": "",
                        },
                    )
            self._notify_mirror_peers(
                (controlled["source_instance_id"], controlled["target_instance_id"]),
                msg["event_id"],
            )
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _send_shared_settings(
        self, peer: ClientSession, event_id: str, settings: dict[str, Any]
    ) -> None:
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_settings",
                "event_id": event_id,
                "excluded_domains": settings["excluded_domains"],
                "show_full_url": settings["show_full_url"],
                "duplicate_policy": settings["duplicate_policy"],
            },
        )

    def _handle_settings_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        updated = self.store.update_shared_settings(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            excluded_domains=msg["excluded_domains"],
            show_full_url=msg["show_full_url"],
            duplicate_policy=msg["duplicate_policy"],
        )
        if updated:
            for sock, client in list(self.clients.items()):
                if sock is not session.sock and client.authenticated and client.instance_id:
                    self._send_shared_settings(client, msg["event_id"], updated)
                    self.store.mark_settings_synced(client.instance_id, updated["version"])
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _handle_browser_mirror_start(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        target_peer = self._find_peer(msg["target_instance_id"], instance_id)
        if target_peer is None or not target_peer.instance_id:
            self._safe_send(
                session.sock,
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "error",
                    "code": "no_target_browser",
                    "message": "Destination browser for whole-browser mirror is not connected",
                },
            )
            return

        created = self.store.upsert_browser_mirror(
            event_id=msg["event_id"],
            rule_id=msg["rule_id"],
            source_instance_id=instance_id,
            target_instance_id=target_peer.instance_id,
        )
        if created:
            self._notify_mirror_peers((instance_id, target_peer.instance_id), msg["event_id"])

        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _send_shared_settings(
        self, peer: ClientSession, event_id: str, settings: dict[str, Any]
    ) -> None:
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_settings",
                "event_id": event_id,
                "excluded_domains": settings["excluded_domains"],
                "show_full_url": settings["show_full_url"],
                "duplicate_policy": settings["duplicate_policy"],
            },
        )

    def _handle_settings_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        updated = self.store.update_shared_settings(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            excluded_domains=msg["excluded_domains"],
            show_full_url=msg["show_full_url"],
            duplicate_policy=msg["duplicate_policy"],
        )
        if updated:
            for sock, client in list(self.clients.items()):
                if sock is not session.sock and client.authenticated and client.instance_id:
                    self._send_shared_settings(client, msg["event_id"], updated)
                    self.store.mark_settings_synced(client.instance_id, updated["version"])
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _handle_browser_mirror_control(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        controlled = self.store.control_browser_mirror(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            rule_id=msg["rule_id"],
            action=msg["action"],
        )
        if controlled:
            self._notify_mirror_peers(
                (controlled["source_instance_id"], controlled["target_instance_id"]),
                msg["event_id"],
            )
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _send_shared_settings(
        self, peer: ClientSession, event_id: str, settings: dict[str, Any]
    ) -> None:
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_settings",
                "event_id": event_id,
                "excluded_domains": settings["excluded_domains"],
                "show_full_url": settings["show_full_url"],
                "duplicate_policy": settings["duplicate_policy"],
            },
        )

    def _handle_settings_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        updated = self.store.update_shared_settings(
            event_id=msg["event_id"],
            actor_instance_id=instance_id,
            excluded_domains=msg["excluded_domains"],
            show_full_url=msg["show_full_url"],
            duplicate_policy=msg["duplicate_policy"],
        )
        if updated:
            for sock, client in list(self.clients.items()):
                if sock is not session.sock and client.authenticated and client.instance_id:
                    self._send_shared_settings(client, msg["event_id"], updated)
                    self.store.mark_settings_synced(client.instance_id, updated["version"])
        remote_tabs = self.store.get_remote_tabs(instance_id)
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _load_audio_prefs(self) -> dict[str, Any] | None:
        try:
            if self.audio_prefs_path.exists():
                data = json.loads(self.audio_prefs_path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    return data
        except Exception:
            pass
        return None

    def _save_audio_prefs(self, prefs: dict[str, Any]) -> None:
        try:
            self.audio_prefs_path.write_text(json.dumps(prefs), encoding="utf-8")
            os.chmod(self.audio_prefs_path, 0o600)
        except OSError:
            pass

    def _send_shared_audio_prefs(self, peer: ClientSession, event_id: str) -> None:
        if not self.shared_audio_prefs:
            return
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "shared_audio_prefs",
                "event_id": event_id,
                "mix_presets": self.shared_audio_prefs.get("mix_presets", []),
                "master_volumes": self.shared_audio_prefs.get("master_volumes", {}),
            },
        )

    def _handle_audio_prefs_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        self.shared_audio_prefs = {
            "mix_presets": msg["mix_presets"],
            "master_volumes": msg["master_volumes"],
        }
        self._save_audio_prefs(self.shared_audio_prefs)
        for sock, client in list(self.clients.items()):
            if sock is not session.sock and client.authenticated and client.instance_id:
                self._send_shared_audio_prefs(client, msg["event_id"])
        remote_tabs = self.store.get_remote_tabs(msg["source_instance_id"])
        self._safe_send(
            session.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "ack",
                "event_id": msg["event_id"],
                "host_pid": session.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "remote_tab_count": len(remote_tabs),
            },
        )

    def _handle_audio_state_update(self, session: ClientSession, msg: dict[str, Any]) -> None:
        instance_id = msg["source_instance_id"]
        self.peer_audio[instance_id] = {
            "instance_id": instance_id,
            "browser_family": session.browser_family,
            "profile_label": session.profile_label or f"{session.browser_family}-default",
            "profile_color": session.profile_color or "",
            "devices": msg["devices"],
            "sessions": msg["sessions"],
        }
        self.logger.info(
            "audio_state_update instance=%s sessions=%d",
            instance_id[:8],
            len(msg["sessions"]),
        )
        self._broadcast_remote_audio_state(exclude_sock=session.sock)

    def _handle_audio_control(self, session: ClientSession, msg: dict[str, Any]) -> None:
        target_id = msg["target_instance_id"]
        delivered = False
        for client in self.clients.values():
            if client.authenticated and client.instance_id == target_id:
                self._safe_send(
                    client.sock,
                    {
                        "protocol_version": PROTOCOL_VERSION,
                        "type": "audio_control_deliver",
                        "event_id": msg["event_id"],
                        "source_instance_id": msg["source_instance_id"],
                        "tab_id": msg["tab_id"],
                        "command": msg["command"],
                        "payload": msg["payload"],
                    },
                )
                delivered = True
        self.logger.info(
            "audio_control from=%s to=%s tab=%d cmd=%s delivered=%s",
            msg["source_instance_id"][:8],
            target_id[:8],
            msg["tab_id"],
            msg["command"],
            delivered,
        )

    def _send_remote_audio_state(self, peer: ClientSession, event_id: str) -> None:
        if not peer.instance_id:
            return
        peers_payload = [
            entry
            for inst_id, entry in self.peer_audio.items()
            if inst_id != peer.instance_id and entry.get("sessions")
        ]
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "remote_audio_state",
                "event_id": event_id,
                "peers": peers_payload,
            },
        )

    def _broadcast_remote_audio_state(self, exclude_sock: socket.socket | None) -> None:
        for sock, peer in list(self.clients.items()):
            if sock is exclude_sock or not peer.authenticated or not peer.instance_id:
                continue
            self._send_remote_audio_state(peer, f"audio-{self.broker_pid}")

    def _send_remote_state(
        self, peer: ClientSession, remote_tabs: list[dict[str, Any]], event_id: str
    ) -> None:
        peers = self._connected_peers_for(peer.instance_id or "")
        self._safe_send(
            peer.sock,
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "remote_state",
                "event_id": event_id,
                "host_pid": peer.host_pid,
                "broker_pid": self.broker_pid,
                "connected_instances": self._connected_instance_count(),
                "connected_peers": peers,
                "remote_tabs": remote_tabs,
            },
        )
        self._send_mirror_state(peer, event_id)

    def _broadcast_remote_state(self, exclude_sock: socket.socket | None) -> None:
        for sock, peer in list(self.clients.items()):
            if sock is exclude_sock or not peer.authenticated or not peer.instance_id:
                continue
            remote_tabs = self.store.get_remote_tabs(peer.instance_id)
            self._send_remote_state(peer, remote_tabs, f"broadcast-{self.broker_pid}")

    def _safe_send(self, sock: socket.socket, payload: dict[str, Any]) -> None:
        try:
            write_socket_frame(sock, payload)
        except OSError:
            self._close_client(sock, broadcast=False)


def main() -> int:
    broker = TabBridgeBroker()

    def _handle_sig(_signum: int, _frame: Any) -> None:
        broker.running = False

    signal.signal(signal.SIGINT, _handle_sig)
    signal.signal(signal.SIGTERM, _handle_sig)
    broker.run_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
