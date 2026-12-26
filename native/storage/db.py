"""SQLite durable storage and snapshot reconciliation for TabBridge."""

from __future__ import annotations

import os
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from native.core.auth import get_runtime_dir

DEFAULT_RETENTION_DAYS = 7


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class TabBridgeStore:
    """Durable SQLite state for browser instances, tabs, and event deduplication."""

    def __init__(self, db_path: Path | None = None, retention_days: int = DEFAULT_RETENTION_DAYS) -> None:
        self.db_path = db_path or (get_runtime_dir() / "tabbridge.db")
        self.retention_days = max(1, retention_days)
        self.conn = sqlite3.connect(str(self.db_path), isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        if self.db_path.exists():
            os.chmod(self.db_path, 0o600)
        self._init_schema()
        os.chmod(self.db_path, 0o600)

    def _init_schema(self) -> None:
        self.conn.execute("PRAGMA journal_mode=WAL;")
        self.conn.execute("PRAGMA foreign_keys=ON;")
        self.conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS instances (
                browser_instance_id TEXT PRIMARY KEY,
                browser_family TEXT NOT NULL,
                profile_label TEXT NOT NULL,
                profile_color TEXT NOT NULL DEFAULT '#2563eb',
                instance_created_at TEXT NOT NULL,
                last_seen_at TEXT NOT NULL,
                last_sequence INTEGER NOT NULL DEFAULT 0,
                is_paused INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS tabs (
                tab_instance_id TEXT PRIMARY KEY,
                browser_instance_id TEXT NOT NULL REFERENCES instances(browser_instance_id) ON DELETE CASCADE,
                window_local_id INTEGER NOT NULL,
                hostname TEXT NOT NULL,
                url TEXT NOT NULL,
                title TEXT NOT NULL,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                last_updated_at TEXT NOT NULL,
                is_available INTEGER NOT NULL DEFAULT 1,
                removed_at TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_tabs_instance_avail
                ON tabs(browser_instance_id, is_available);

            CREATE TABLE IF NOT EXISTS seen_events (
                event_id TEXT PRIMARY KEY,
                source_instance_id TEXT NOT NULL,
                event_type TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            """
        )
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(instances)").fetchall()}
        if "profile_color" not in cols:
            self.conn.execute(
                "ALTER TABLE instances ADD COLUMN profile_color TEXT NOT NULL DEFAULT '#2563eb'"
            )

    def close(self) -> None:
        self.conn.close()

    def record_event_if_new(self, event_id: str, source_instance_id: str, event_type: str) -> bool:
        """Return True if event_id has not been seen before; False if duplicate."""
        cur = self.conn.execute(
            "INSERT OR IGNORE INTO seen_events (event_id, source_instance_id, event_type, created_at) VALUES (?, ?, ?, ?)",
            (event_id, source_instance_id, event_type, _utc_now_iso()),
        )
        return cur.rowcount == 1

    def upsert_instance(
        self,
        browser_instance_id: str,
        browser_family: str,
        profile_label: str,
        profile_color: str = "#2563eb",
        is_paused: bool = False,
    ) -> None:
        now = _utc_now_iso()
        with self.conn:
            self.conn.execute(
                """
                INSERT INTO instances (
                    browser_instance_id, browser_family, profile_label, profile_color,
                    instance_created_at, last_seen_at, last_sequence, is_paused
                ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
                ON CONFLICT(browser_instance_id) DO UPDATE SET
                    browser_family = excluded.browser_family,
                    profile_label = excluded.profile_label,
                    profile_color = excluded.profile_color,
                    last_seen_at = excluded.last_seen_at,
                    is_paused = excluded.is_paused
                """,
                (
                    browser_instance_id,
                    browser_family,
                    profile_label,
                    profile_color,
                    now,
                    now,
                    int(is_paused),
                ),
            )

    def reconcile_snapshot(
        self,
        event_id: str,
        browser_instance_id: str,
        sequence: int,
        tabs: list[dict[str, Any]],
    ) -> bool:
        """Transactionally reconcile a full filtered snapshot for an instance.

        Returns False if the event_id was already processed (idempotent).
        """
        now = _utc_now_iso()
        with self.conn:
            if not self.record_event_if_new(event_id, browser_instance_id, "snapshot"):
                return False

            self.conn.execute(
                """
                UPDATE instances
                SET last_seen_at = ?, last_sequence = ?, is_paused = 0
                WHERE browser_instance_id = ?
                """,
                (now, sequence, browser_instance_id),
            )

            # Delete tabs no longer in the current snapshot, then upsert current tabs
            self.conn.execute(
                "DELETE FROM tabs WHERE browser_instance_id = ?",
                (browser_instance_id,),
            )

            for tab in tabs:
                self.conn.execute(
                    """
                    INSERT INTO tabs (
                        tab_instance_id, browser_instance_id, window_local_id,
                        hostname, url, title, is_pinned, last_updated_at,
                        is_available, removed_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL)
                    ON CONFLICT(tab_instance_id) DO UPDATE SET
                        browser_instance_id = excluded.browser_instance_id,
                        window_local_id = excluded.window_local_id,
                        hostname = excluded.hostname,
                        url = excluded.url,
                        title = excluded.title,
                        is_pinned = excluded.is_pinned,
                        last_updated_at = excluded.last_updated_at,
                        is_available = 1,
                        removed_at = NULL
                    """,
                    (
                        tab["tab_instance_id"],
                        browser_instance_id,
                        tab["window_local_id"],
                        tab["hostname"],
                        tab["url"],
                        tab["title"],
                        int(tab["is_pinned"]),
                        tab["last_updated_at"],
                    ),
                )

            self._prune_expired_locked()
        return True

    def set_paused(self, event_id: str, browser_instance_id: str, paused: bool) -> bool:
        now = _utc_now_iso()
        with self.conn:
            if not self.record_event_if_new(event_id, browser_instance_id, "pause"):
                return False
            self.conn.execute(
                "UPDATE instances SET is_paused = ?, last_seen_at = ? WHERE browser_instance_id = ?",
                (int(paused), now, browser_instance_id),
            )
            if paused:
                self.conn.execute(
                    "DELETE FROM tabs WHERE browser_instance_id = ?",
                    (browser_instance_id,),
                )
        return True

    def mark_instance_offline(self, browser_instance_id: str) -> None:
        """Delete tabs immediately when a browser disconnects."""
        with self.conn:
            self.conn.execute(
                "DELETE FROM tabs WHERE browser_instance_id = ?",
                (browser_instance_id,),
            )

    def get_remote_tabs(self, exclude_instance_id: str) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            """
            SELECT
                t.tab_instance_id,
                t.browser_instance_id AS source_instance_id,
                i.browser_family,
                i.profile_label,
                i.profile_color,
                t.hostname,
                t.url,
                t.title,
                t.is_pinned,
                t.last_updated_at
            FROM tabs t
            JOIN instances i ON i.browser_instance_id = t.browser_instance_id
            WHERE t.is_available = 1
              AND t.browser_instance_id != ?
              AND i.is_paused = 0
            ORDER BY i.browser_family ASC, i.profile_label ASC, t.hostname ASC, t.title ASC
            """,
            (exclude_instance_id,),
        ).fetchall()
        return [
            {
                "tab_instance_id": r["tab_instance_id"],
                "source_instance_id": r["source_instance_id"],
                "browser_family": r["browser_family"],
                "profile_label": r["profile_label"],
                "profile_color": r["profile_color"],
                "hostname": r["hostname"],
                "url": r["url"],
                "title": r["title"],
                "is_pinned": bool(r["is_pinned"]),
                "last_updated_at": r["last_updated_at"],
            }
            for r in rows
        ]

    def _prune_expired_locked(self) -> None:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=self.retention_days)).isoformat()
        self.conn.execute("DELETE FROM seen_events WHERE created_at < ?", (cutoff,))
