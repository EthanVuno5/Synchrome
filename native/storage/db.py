"""SQLite durable storage and snapshot reconciliation for TabBridge."""

from __future__ import annotations

import json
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
                is_paused INTEGER NOT NULL DEFAULT 0,
                last_settings_version INTEGER NOT NULL DEFAULT 0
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

            CREATE TABLE IF NOT EXISTS mirrors (
                mirror_id TEXT PRIMARY KEY,
                source_instance_id TEXT NOT NULL,
                source_tab_instance_id TEXT NOT NULL,
                target_instance_id TEXT NOT NULL,
                target_tab_instance_id TEXT,
                last_url TEXT NOT NULL,
                last_hostname TEXT NOT NULL,
                last_title TEXT NOT NULL,
                last_sequence INTEGER NOT NULL DEFAULT 0,
                last_target_sequence INTEGER NOT NULL DEFAULT 0,
                is_paused INTEGER NOT NULL DEFAULT 0,
                is_two_way INTEGER NOT NULL DEFAULT 0,
                focus_on_update INTEGER NOT NULL DEFAULT 0,
                sync_close INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS browser_mirrors (
                rule_id TEXT PRIMARY KEY,
                source_instance_id TEXT NOT NULL,
                target_instance_id TEXT NOT NULL,
                is_paused INTEGER NOT NULL DEFAULT 0,
                is_two_way INTEGER NOT NULL DEFAULT 0,
                focus_on_update INTEGER NOT NULL DEFAULT 0,
                sync_close INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS shared_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                version INTEGER NOT NULL DEFAULT 0,
                excluded_domains_json TEXT NOT NULL DEFAULT '[]',
                show_full_url INTEGER NOT NULL DEFAULT 0,
                duplicate_policy TEXT NOT NULL DEFAULT 'always_new',
                updated_at TEXT NOT NULL
            );
            """
        )
        cols = {r["name"] for r in self.conn.execute("PRAGMA table_info(instances)").fetchall()}
        if "profile_color" not in cols:
            self.conn.execute(
                "ALTER TABLE instances ADD COLUMN profile_color TEXT NOT NULL DEFAULT '#2563eb'"
            )
        if "last_settings_version" not in cols:
            self.conn.execute(
                "ALTER TABLE instances ADD COLUMN last_settings_version INTEGER NOT NULL DEFAULT 0"
            )
        scols = {r["name"] for r in self.conn.execute("PRAGMA table_info(shared_settings)").fetchall()}
        if "version" not in scols:
            self.conn.execute(
                "ALTER TABLE shared_settings ADD COLUMN version INTEGER NOT NULL DEFAULT 0"
            )
        mcols = {r["name"] for r in self.conn.execute("PRAGMA table_info(mirrors)").fetchall()}
        for col_name in ("last_target_sequence", "is_two_way", "focus_on_update", "sync_close"):
            if col_name not in mcols:
                self.conn.execute(
                    f"ALTER TABLE mirrors ADD COLUMN {col_name} INTEGER NOT NULL DEFAULT 0"
                )
        bmcols = {r["name"] for r in self.conn.execute("PRAGMA table_info(browser_mirrors)").fetchall()}
        for col_name in ("is_two_way", "focus_on_update", "sync_close"):
            if col_name not in bmcols:
                self.conn.execute(
                    f"ALTER TABLE browser_mirrors ADD COLUMN {col_name} INTEGER NOT NULL DEFAULT 0"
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
    ) -> bool:
        """Insert or update a browser instance. Returns True if this is a brand-new instance."""
        now = _utc_now_iso()
        with self.conn:
            existing = self.conn.execute(
                "SELECT 1 FROM instances WHERE browser_instance_id = ?",
                (browser_instance_id,),
            ).fetchone()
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
            return existing is None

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
                t.window_local_id,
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
            ORDER BY i.browser_family ASC, i.profile_label ASC, t.window_local_id ASC, t.hostname ASC, t.title ASC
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
                "window_local_id": r["window_local_id"],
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

    def create_mirror(
        self,
        event_id: str,
        mirror_id: str,
        source_instance_id: str,
        source_tab_instance_id: str,
        target_instance_id: str,
        url: str,
        hostname: str,
        title: str,
    ) -> bool:
        now = _utc_now_iso()
        with self.conn:
            if not self.record_event_if_new(event_id, source_instance_id, "mirror_start"):
                return False
            existing = self.conn.execute(
                """
                SELECT 1 FROM mirrors
                WHERE source_instance_id = ? AND source_tab_instance_id = ? AND target_instance_id = ?
                """,
                (source_instance_id, source_tab_instance_id, target_instance_id),
            ).fetchone()
            if existing is not None:
                return False

            # Inherit options from an active whole-browser mirror rule if present
            bm = self.conn.execute(
                """
                SELECT is_two_way, focus_on_update, sync_close
                FROM browser_mirrors
                WHERE source_instance_id = ? AND target_instance_id = ?
                """,
                (source_instance_id, target_instance_id),
            ).fetchone()
            two_way = int(bm["is_two_way"]) if bm else 0
            focus = int(bm["focus_on_update"]) if bm else 0
            sync_close = int(bm["sync_close"]) if bm else 0

            self.conn.execute(
                """
                INSERT INTO mirrors (
                    mirror_id, source_instance_id, source_tab_instance_id,
                    target_instance_id, target_tab_instance_id,
                    last_url, last_hostname, last_title,
                    last_sequence, last_target_sequence, is_paused,
                    is_two_way, focus_on_update, sync_close, created_at
                ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?)
                """,
                (
                    mirror_id,
                    source_instance_id,
                    source_tab_instance_id,
                    target_instance_id,
                    url,
                    hostname,
                    title,
                    two_way,
                    focus,
                    sync_close,
                    now,
                ),
            )
        return True

    def bind_mirror_target(self, mirror_id: str, target_instance_id: str, target_tab_instance_id: str) -> bool:
        with self.conn:
            cur = self.conn.execute(
                """
                UPDATE mirrors
                SET target_tab_instance_id = ?
                WHERE mirror_id = ? AND target_instance_id = ?
                """,
                (target_tab_instance_id, mirror_id, target_instance_id),
            )
            return cur.rowcount == 1

    def apply_mirror_update(
        self,
        event_id: str,
        mirror_id: str,
        actor_instance_id: str,
        sequence: int,
        url: str,
        hostname: str,
        title: str,
        force: bool = False,
    ) -> dict[str, Any] | None:
        """Validate ownership (1-way or 2-way), deduplicate, and update mirror."""
        with self.conn:
            if not self.record_event_if_new(event_id, actor_instance_id, "mirror_update"):
                return None
            row = self.conn.execute(
                "SELECT * FROM mirrors WHERE mirror_id = ?", (mirror_id,)
            ).fetchone()
            if row is None:
                return None
            is_source = row["source_instance_id"] == actor_instance_id
            is_target = row["target_instance_id"] == actor_instance_id
            if not is_source and not (row["is_two_way"] and is_target):
                return None
            if row["is_paused"] and not force:
                return None
            seq_col = "last_sequence" if is_source else "last_target_sequence"
            if not force and sequence <= row[seq_col]:
                return None
            if not force and url == row["last_url"]:
                return None
            new_seq = max(int(row[seq_col]) + 1, sequence)
            self.conn.execute(
                f"""
                UPDATE mirrors
                SET last_url = ?, last_hostname = ?, last_title = ?, {seq_col} = ?
                WHERE mirror_id = ?
                """,
                (url, hostname, title, new_seq, mirror_id),
            )
            dest_instance_id = row["target_instance_id"] if is_source else row["source_instance_id"]
            dest_tab_instance_id = (
                row["target_tab_instance_id"] if is_source else row["source_tab_instance_id"]
            )
            return {
                "mirror_id": row["mirror_id"],
                "source_instance_id": actor_instance_id,
                "target_instance_id": dest_instance_id,
                "target_tab_instance_id": dest_tab_instance_id,
                "focus_on_update": bool(row["focus_on_update"]),
                "url": url,
                "hostname": hostname,
                "title": title,
            }

    def control_mirror(
        self, event_id: str, actor_instance_id: str, mirror_id: str, action: str
    ) -> dict[str, Any] | None:
        with self.conn:
            if not self.record_event_if_new(event_id, actor_instance_id, f"mirror_{action}"):
                return None
            row = self.conn.execute(
                "SELECT * FROM mirrors WHERE mirror_id = ?", (mirror_id,)
            ).fetchone()
            if row is None:
                return None
            if actor_instance_id not in (row["source_instance_id"], row["target_instance_id"]):
                return None
            is_source = row["source_instance_id"] == actor_instance_id
            other_instance = row["target_instance_id"] if is_source else row["source_instance_id"]
            other_tab = row["target_tab_instance_id"] if is_source else row["source_tab_instance_id"]
            result = {
                "mirror_id": row["mirror_id"],
                "source_instance_id": row["source_instance_id"],
                "target_instance_id": row["target_instance_id"],
                "other_instance_id": other_instance,
                "other_tab_instance_id": other_tab,
                "sync_close": bool(row["sync_close"]),
            }
            if action in ("unpair", "tab_closed"):
                self.conn.execute("DELETE FROM mirrors WHERE mirror_id = ?", (mirror_id,))
            elif action == "pause":
                self.conn.execute("UPDATE mirrors SET is_paused = 1 WHERE mirror_id = ?", (mirror_id,))
            elif action == "resume":
                self.conn.execute("UPDATE mirrors SET is_paused = 0 WHERE mirror_id = ?", (mirror_id,))
            elif action == "toggle_two_way":
                self.conn.execute(
                    "UPDATE mirrors SET is_two_way = 1 - is_two_way WHERE mirror_id = ?",
                    (mirror_id,),
                )
            elif action == "toggle_focus":
                self.conn.execute(
                    "UPDATE mirrors SET focus_on_update = 1 - focus_on_update WHERE mirror_id = ?",
                    (mirror_id,),
                )
            elif action == "toggle_sync_close":
                self.conn.execute(
                    "UPDATE mirrors SET sync_close = 1 - sync_close WHERE mirror_id = ?",
                    (mirror_id,),
                )
            return result

    def get_mirrors_for_instance(self, instance_id: str) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            """
            SELECT m.*,
                   src.browser_family AS source_browser_family,
                   src.profile_label AS source_profile_label,
                   dst.browser_family AS target_browser_family,
                   dst.profile_label AS target_profile_label
            FROM mirrors m
            LEFT JOIN instances src ON src.browser_instance_id = m.source_instance_id
            LEFT JOIN instances dst ON dst.browser_instance_id = m.target_instance_id
            WHERE m.source_instance_id = ? OR m.target_instance_id = ?
            ORDER BY m.created_at DESC
            """,
            (instance_id, instance_id),
        ).fetchall()
        return [
            {
                "mirror_id": r["mirror_id"],
                "source_instance_id": r["source_instance_id"],
                "source_tab_instance_id": r["source_tab_instance_id"],
                "source_profile_label": r["source_profile_label"] or r["source_browser_family"] or "source",
                "target_instance_id": r["target_instance_id"],
                "target_tab_instance_id": r["target_tab_instance_id"],
                "target_profile_label": r["target_profile_label"] or r["target_browser_family"] or "target",
                "last_hostname": r["last_hostname"],
                "last_title": r["last_title"],
                "is_paused": bool(r["is_paused"]),
                "is_two_way": bool(r["is_two_way"]),
                "focus_on_update": bool(r["focus_on_update"]),
                "sync_close": bool(r["sync_close"]),
            }
            for r in rows
        ]

    def get_shared_settings(self) -> dict[str, Any]:
        row = self.conn.execute(
            "SELECT version, excluded_domains_json, show_full_url, duplicate_policy FROM shared_settings WHERE id = 1"
        ).fetchone()
        if row is None:
            return {
                "version": 0,
                "excluded_domains": [],
                "show_full_url": False,
                "duplicate_policy": "always_new",
            }
        try:
            domains = json.loads(row["excluded_domains_json"])
            if not isinstance(domains, list):
                domains = []
        except json.JSONDecodeError:
            domains = []
        return {
            "version": int(row["version"]),
            "excluded_domains": domains,
            "show_full_url": bool(row["show_full_url"]),
            "duplicate_policy": row["duplicate_policy"],
        }

    def get_pending_shared_settings(
        self, instance_id: str, is_new_instance: bool = False
    ) -> dict[str, Any] | None:
        settings = self.get_shared_settings()
        has_custom = bool(
            settings["excluded_domains"]
            or settings["show_full_url"]
            or settings["duplicate_policy"] != "always_new"
        )
        if is_new_instance and has_custom:
            return settings
        if settings["version"] == 0:
            return None
        row = self.conn.execute(
            "SELECT last_settings_version FROM instances WHERE browser_instance_id = ?",
            (instance_id,),
        ).fetchone()
        if row is not None and int(row["last_settings_version"]) >= settings["version"]:
            return None
        return settings

    def _reset_settings_version_if_all_synced_locked(self) -> None:
        row = self.conn.execute("SELECT version FROM shared_settings WHERE id = 1").fetchone()
        if row is None or int(row["version"]) == 0:
            return
        current_ver = int(row["version"])
        behind = self.conn.execute(
            "SELECT 1 FROM instances WHERE last_settings_version < ? LIMIT 1",
            (current_ver,),
        ).fetchone()
        if behind is None:
            self.conn.execute("UPDATE shared_settings SET version = 0 WHERE id = 1")
            self.conn.execute("UPDATE instances SET last_settings_version = 0")

    def mark_settings_synced(self, instance_id: str, version: int) -> None:
        with self.conn:
            self.conn.execute(
                "UPDATE instances SET last_settings_version = ? WHERE browser_instance_id = ?",
                (version, instance_id),
            )
            self._reset_settings_version_if_all_synced_locked()

    def update_shared_settings(
        self,
        event_id: str,
        actor_instance_id: str,
        excluded_domains: list[str],
        show_full_url: bool,
        duplicate_policy: str,
    ) -> dict[str, Any] | None:
        now = _utc_now_iso()
        with self.conn:
            if not self.record_event_if_new(event_id, actor_instance_id, "settings_update"):
                return None
            self.conn.execute(
                """
                INSERT INTO shared_settings (id, version, excluded_domains_json, show_full_url, duplicate_policy, updated_at)
                VALUES (1, 1, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    version = shared_settings.version + 1,
                    excluded_domains_json = excluded.excluded_domains_json,
                    show_full_url = excluded.show_full_url,
                    duplicate_policy = excluded.duplicate_policy,
                    updated_at = excluded.updated_at
                """,
                (json.dumps(excluded_domains), int(show_full_url), duplicate_policy, now),
            )
            row = self.conn.execute("SELECT version FROM shared_settings WHERE id = 1").fetchone()
            new_version = int(row["version"]) if row else 1
            self.conn.execute(
                "UPDATE instances SET last_settings_version = ? WHERE browser_instance_id = ?",
                (new_version, actor_instance_id),
            )
            self._reset_settings_version_if_all_synced_locked()
        return {
            "version": new_version,
            "excluded_domains": excluded_domains,
            "show_full_url": show_full_url,
            "duplicate_policy": duplicate_policy,
        }

    def upsert_browser_mirror(
        self, event_id: str, rule_id: str, source_instance_id: str, target_instance_id: str
    ) -> bool:
        now = _utc_now_iso()
        with self.conn:
            if not self.record_event_if_new(event_id, source_instance_id, "browser_mirror_start"):
                return False
            existing = self.conn.execute(
                """
                SELECT rule_id FROM browser_mirrors
                WHERE source_instance_id = ? AND target_instance_id = ?
                """,
                (source_instance_id, target_instance_id),
            ).fetchone()
            if existing is not None:
                self.conn.execute(
                    "UPDATE browser_mirrors SET is_paused = 0 WHERE rule_id = ?",
                    (existing["rule_id"],),
                )
                return True
            self.conn.execute(
                """
                INSERT INTO browser_mirrors (
                    rule_id, source_instance_id, target_instance_id,
                    is_paused, is_two_way, focus_on_update, sync_close, created_at
                ) VALUES (?, ?, ?, 0, 0, 0, 0, ?)
                """,
                (rule_id, source_instance_id, target_instance_id, now),
            )
        return True

    def control_browser_mirror(
        self, event_id: str, actor_instance_id: str, rule_id: str, action: str
    ) -> dict[str, Any] | None:
        with self.conn:
            if not self.record_event_if_new(event_id, actor_instance_id, f"bmirror_{action}"):
                return None
            row = self.conn.execute(
                "SELECT * FROM browser_mirrors WHERE rule_id = ?", (rule_id,)
            ).fetchone()
            if row is None:
                return None
            if actor_instance_id not in (row["source_instance_id"], row["target_instance_id"]):
                return None
            src = row["source_instance_id"]
            dst = row["target_instance_id"]
            result = {
                "rule_id": row["rule_id"],
                "source_instance_id": src,
                "target_instance_id": dst,
            }
            if action == "unpair":
                self.conn.execute("DELETE FROM browser_mirrors WHERE rule_id = ?", (rule_id,))
                self.conn.execute(
                    "DELETE FROM mirrors WHERE source_instance_id = ? AND target_instance_id = ?",
                    (src, dst),
                )
            elif action == "pause":
                self.conn.execute(
                    "UPDATE browser_mirrors SET is_paused = 1 WHERE rule_id = ?", (rule_id,)
                )
                self.conn.execute(
                    "UPDATE mirrors SET is_paused = 1 WHERE source_instance_id = ? AND target_instance_id = ?",
                    (src, dst),
                )
            elif action == "resume":
                self.conn.execute(
                    "UPDATE browser_mirrors SET is_paused = 0 WHERE rule_id = ?", (rule_id,)
                )
                self.conn.execute(
                    "UPDATE mirrors SET is_paused = 0 WHERE source_instance_id = ? AND target_instance_id = ?",
                    (src, dst),
                )
            elif action == "toggle_two_way":
                new_val = 0 if row["is_two_way"] else 1
                self.conn.execute(
                    "UPDATE browser_mirrors SET is_two_way = ? WHERE rule_id = ?", (new_val, rule_id)
                )
                self.conn.execute(
                    "UPDATE mirrors SET is_two_way = ? WHERE source_instance_id = ? AND target_instance_id = ?",
                    (new_val, src, dst),
                )
            elif action == "toggle_focus":
                new_val = 0 if row["focus_on_update"] else 1
                self.conn.execute(
                    "UPDATE browser_mirrors SET focus_on_update = ? WHERE rule_id = ?",
                    (new_val, rule_id),
                )
                self.conn.execute(
                    "UPDATE mirrors SET focus_on_update = ? WHERE source_instance_id = ? AND target_instance_id = ?",
                    (new_val, src, dst),
                )
            elif action == "toggle_sync_close":
                new_val = 0 if row["sync_close"] else 1
                self.conn.execute(
                    "UPDATE browser_mirrors SET sync_close = ? WHERE rule_id = ?",
                    (new_val, rule_id),
                )
                self.conn.execute(
                    "UPDATE mirrors SET sync_close = ? WHERE source_instance_id = ? AND target_instance_id = ?",
                    (new_val, src, dst),
                )
            return result

    def get_browser_mirrors_for_instance(self, instance_id: str) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            """
            SELECT b.*,
                   src.browser_family AS source_browser_family,
                   src.profile_label AS source_profile_label,
                   dst.browser_family AS target_browser_family,
                   dst.profile_label AS target_profile_label
            FROM browser_mirrors b
            LEFT JOIN instances src ON src.browser_instance_id = b.source_instance_id
            LEFT JOIN instances dst ON dst.browser_instance_id = b.target_instance_id
            WHERE b.source_instance_id = ? OR b.target_instance_id = ?
            ORDER BY b.created_at DESC
            """,
            (instance_id, instance_id),
        ).fetchall()
        return [
            {
                "rule_id": r["rule_id"],
                "source_instance_id": r["source_instance_id"],
                "source_profile_label": r["source_profile_label"] or r["source_browser_family"] or "source",
                "target_instance_id": r["target_instance_id"],
                "target_profile_label": r["target_profile_label"] or r["target_browser_family"] or "target",
                "is_paused": bool(r["is_paused"]),
                "is_two_way": bool(r["is_two_way"]),
                "focus_on_update": bool(r["focus_on_update"]),
                "sync_close": bool(r["sync_close"]),
            }
            for r in rows
        ]

    def get_shared_settings(self) -> dict[str, Any]:
        row = self.conn.execute(
            "SELECT version, excluded_domains_json, show_full_url, duplicate_policy FROM shared_settings WHERE id = 1"
        ).fetchone()
        if row is None:
            return {
                "version": 0,
                "excluded_domains": [],
                "show_full_url": False,
                "duplicate_policy": "always_new",
            }
        try:
            domains = json.loads(row["excluded_domains_json"])
            if not isinstance(domains, list):
                domains = []
        except json.JSONDecodeError:
            domains = []
        return {
            "version": int(row["version"]),
            "excluded_domains": domains,
            "show_full_url": bool(row["show_full_url"]),
            "duplicate_policy": row["duplicate_policy"],
        }

    def get_pending_shared_settings(
        self, instance_id: str, is_new_instance: bool = False
    ) -> dict[str, Any] | None:
        settings = self.get_shared_settings()
        has_custom = bool(
            settings["excluded_domains"]
            or settings["show_full_url"]
            or settings["duplicate_policy"] != "always_new"
        )
        if is_new_instance and has_custom:
            return settings
        if settings["version"] == 0:
            return None
        row = self.conn.execute(
            "SELECT last_settings_version FROM instances WHERE browser_instance_id = ?",
            (instance_id,),
        ).fetchone()
        if row is not None and int(row["last_settings_version"]) >= settings["version"]:
            return None
        return settings

    def _reset_settings_version_if_all_synced_locked(self) -> None:
        row = self.conn.execute("SELECT version FROM shared_settings WHERE id = 1").fetchone()
        if row is None or int(row["version"]) == 0:
            return
        current_ver = int(row["version"])
        behind = self.conn.execute(
            "SELECT 1 FROM instances WHERE last_settings_version < ? LIMIT 1",
            (current_ver,),
        ).fetchone()
        if behind is None:
            self.conn.execute("UPDATE shared_settings SET version = 0 WHERE id = 1")
            self.conn.execute("UPDATE instances SET last_settings_version = 0")

    def mark_settings_synced(self, instance_id: str, version: int) -> None:
        with self.conn:
            self.conn.execute(
                "UPDATE instances SET last_settings_version = ? WHERE browser_instance_id = ?",
                (version, instance_id),
            )
            self._reset_settings_version_if_all_synced_locked()

    def update_shared_settings(
        self,
        event_id: str,
        actor_instance_id: str,
        excluded_domains: list[str],
        show_full_url: bool,
        duplicate_policy: str,
    ) -> dict[str, Any] | None:
        now = _utc_now_iso()
        with self.conn:
            if not self.record_event_if_new(event_id, actor_instance_id, "settings_update"):
                return None
            self.conn.execute(
                """
                INSERT INTO shared_settings (id, version, excluded_domains_json, show_full_url, duplicate_policy, updated_at)
                VALUES (1, 1, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    version = shared_settings.version + 1,
                    excluded_domains_json = excluded.excluded_domains_json,
                    show_full_url = excluded.show_full_url,
                    duplicate_policy = excluded.duplicate_policy,
                    updated_at = excluded.updated_at
                """,
                (json.dumps(excluded_domains), int(show_full_url), duplicate_policy, now),
            )
            row = self.conn.execute("SELECT version FROM shared_settings WHERE id = 1").fetchone()
            new_version = int(row["version"]) if row else 1
            self.conn.execute(
                "UPDATE instances SET last_settings_version = ? WHERE browser_instance_id = ?",
                (new_version, actor_instance_id),
            )
            self._reset_settings_version_if_all_synced_locked()
        return {
            "version": new_version,
            "excluded_domains": excluded_domains,
            "show_full_url": show_full_url,
            "duplicate_policy": duplicate_policy,
        }
