"""Unit tests for SQLite TabBridgeStore reconciliation, pause, and deduplication."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from native.storage.db import TabBridgeStore


class StoreTests(unittest.TestCase):
    def test_snapshot_reconciliation_dedup_and_pause(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = TabBridgeStore(db_path=Path(tmpdir) / "test.db")
            try:
                store.upsert_instance("chrome-1", "chrome", "chrome-work")
                store.upsert_instance("brave-1", "brave", "brave-personal")

                tabs = [
                    {
                        "tab_instance_id": "t1",
                        "window_local_id": 1,
                        "hostname": "example.com",
                        "url": "https://example.com/a",
                        "title": "Example A",
                        "is_pinned": False,
                        "last_updated_at": "2026-12-27T00:00:00Z",
                    },
                    {
                        "tab_instance_id": "t2",
                        "window_local_id": 1,
                        "hostname": "docs.python.org",
                        "url": "https://docs.python.org/3/",
                        "title": "Python Docs",
                        "is_pinned": True,
                        "last_updated_at": "2026-12-27T00:00:00Z",
                    },
                ]

                self.assertTrue(store.reconcile_snapshot("evt-1", "brave-1", 1, tabs))
                # Duplicate event_id is ignored
                self.assertFalse(store.reconcile_snapshot("evt-1", "brave-1", 1, tabs))

                remote = store.get_remote_tabs("chrome-1")
                self.assertEqual(len(remote), 2)
                self.assertEqual(remote[0]["profile_label"], "brave-personal")
                # Self tabs are excluded
                self.assertEqual(store.get_remote_tabs("brave-1"), [])

                # Closing one tab reconciles it away
                self.assertTrue(store.reconcile_snapshot("evt-2", "brave-1", 2, [tabs[0]]))
                remote_after_close = store.get_remote_tabs("chrome-1")
                self.assertEqual(len(remote_after_close), 1)
                self.assertEqual(remote_after_close[0]["tab_instance_id"], "t1")

                # Pausing deletes tabs immediately; resuming via snapshot restores them
                self.assertTrue(store.set_paused("evt-3", "brave-1", True))
                self.assertEqual(store.get_remote_tabs("chrome-1"), [])
                row_count = store.conn.execute(
                    "SELECT COUNT(*) FROM tabs WHERE browser_instance_id = ?", ("brave-1",)
                ).fetchone()[0]
                self.assertEqual(row_count, 0)

                self.assertTrue(store.reconcile_snapshot("evt-4", "brave-1", 3, [tabs[0]]))
                self.assertEqual(len(store.get_remote_tabs("chrome-1")), 1)

                # Disconnecting deletes tabs immediately
                store.mark_instance_offline("brave-1")
                row_count_offline = store.conn.execute(
                    "SELECT COUNT(*) FROM tabs WHERE browser_instance_id = ?", ("brave-1",)
                ).fetchone()[0]
                self.assertEqual(row_count_offline, 0)
            finally:
                store.close()


if __name__ == "__main__":
    unittest.main()
