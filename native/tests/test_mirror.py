"""Unit tests for Milestone 3 opt-in one-way mirroring, loop prevention, and conflicts."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from native.core.protocol import PROTOCOL_VERSION, ProtocolValidationError, validate_message
from native.storage.db import TabBridgeStore


class MirrorTests(unittest.TestCase):
    def test_mirror_lifecycle_ownership_sequence_pause_unpair(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = TabBridgeStore(db_path=Path(tmpdir) / "mirror.db")
            try:
                store.upsert_instance("chrome-1", "chrome", "Chrome Work", "#2563eb")
                store.upsert_instance("brave-1", "brave", "Brave Personal", "#ea580c")

                # 1. Create mirror
                self.assertTrue(
                    store.create_mirror(
                        event_id="evt-m1",
                        mirror_id="mir-1",
                        source_instance_id="chrome-1",
                        source_tab_instance_id="ctab-1",
                        target_instance_id="brave-1",
                        url="https://example.com/start",
                        hostname="example.com",
                        title="Start",
                    )
                )
                self.assertTrue(store.bind_mirror_target("mir-1", "brave-1", "btab-99"))

                # 2. Target cannot send mirror_update in 1-way mode (prevents bounce/loops)
                self.assertIsNone(
                    store.apply_mirror_update(
                        event_id="evt-loop",
                        mirror_id="mir-1",
                        actor_instance_id="brave-1",
                        sequence=1,
                        url="https://evil-bounce.example.com",
                        hostname="evil-bounce.example.com",
                        title="Loop",
                    )
                )

                # 3. Valid forward update (seq 1)
                res1 = store.apply_mirror_update(
                    event_id="evt-u1",
                    mirror_id="mir-1",
                    actor_instance_id="chrome-1",
                    sequence=1,
                    url="https://example.com/step1",
                    hostname="example.com",
                    title="Step 1",
                )
                self.assertIsNotNone(res1)
                assert res1 is not None
                self.assertEqual(res1["target_tab_instance_id"], "btab-99")

                # 4. Duplicate event_id & stale sequence are ignored
                self.assertIsNone(
                    store.apply_mirror_update(
                        event_id="evt-u1",
                        mirror_id="mir-1",
                        actor_instance_id="chrome-1",
                        sequence=2,
                        url="https://example.com/dup",
                        hostname="example.com",
                        title="Dup",
                    )
                )
                self.assertIsNone(
                    store.apply_mirror_update(
                        event_id="evt-u-stale",
                        mirror_id="mir-1",
                        actor_instance_id="chrome-1",
                        sequence=1,
                        url="https://example.com/stale",
                        hostname="example.com",
                        title="Stale",
                    )
                )

                # 4b. Force sync (Sync Now) re-pushes even when URL/sequence unchanged
                res_force = store.apply_mirror_update(
                    event_id="evt-force",
                    mirror_id="mir-1",
                    actor_instance_id="chrome-1",
                    sequence=1,
                    url="https://example.com/step1",
                    hostname="example.com",
                    title="Step 1",
                    force=True,
                )
                self.assertIsNotNone(res_force)

                # 4c. Enable 2-way and auto-focus; target can now update source even with seq=1
                self.assertIsNotNone(store.control_mirror("evt-2way", "chrome-1", "mir-1", "toggle_two_way"))
                self.assertIsNotNone(store.control_mirror("evt-focus", "chrome-1", "mir-1", "toggle_focus"))
                res_2way = store.apply_mirror_update(
                    event_id="evt-u-2way",
                    mirror_id="mir-1",
                    actor_instance_id="brave-1",
                    sequence=1,
                    url="https://example.com/from-brave",
                    hostname="example.com",
                    title="From Brave",
                )
                self.assertIsNotNone(res_2way)
                assert res_2way is not None
                self.assertEqual(res_2way["target_instance_id"], "chrome-1")
                self.assertEqual(res_2way["target_tab_instance_id"], "ctab-1")
                self.assertTrue(res_2way["focus_on_update"])

                # 5. Pause blocks updates; Resume restores updates
                self.assertIsNotNone(store.control_mirror("evt-p1", "chrome-1", "mir-1", "pause"))
                self.assertIsNone(
                    store.apply_mirror_update(
                        event_id="evt-u2",
                        mirror_id="mir-1",
                        actor_instance_id="chrome-1",
                        sequence=6,
                        url="https://example.com/while-paused",
                        hostname="example.com",
                        title="Paused",
                    )
                )
                self.assertIsNotNone(store.control_mirror("evt-r1", "chrome-1", "mir-1", "resume"))
                self.assertIsNotNone(
                    store.apply_mirror_update(
                        event_id="evt-u3",
                        mirror_id="mir-1",
                        actor_instance_id="chrome-1",
                        sequence=7,
                        url="https://example.com/resumed",
                        hostname="example.com",
                        title="Resumed",
                    )
                )

                # 6. Enable sync_close and close tab -> deletes mirror & returns other tab info
                self.assertIsNotNone(store.control_mirror("evt-sc", "chrome-1", "mir-1", "toggle_sync_close"))
                closed = store.control_mirror("evt-close", "brave-1", "mir-1", "tab_closed")
                self.assertIsNotNone(closed)
                assert closed is not None
                self.assertTrue(closed["sync_close"])
                self.assertEqual(closed["other_instance_id"], "chrome-1")
                self.assertEqual(closed["other_tab_instance_id"], "ctab-1")
                self.assertEqual(store.get_mirrors_for_instance("chrome-1"), [])
                self.assertIsNone(
                    store.apply_mirror_update(
                        event_id="evt-u4",
                        mirror_id="mir-1",
                        actor_instance_id="chrome-1",
                        sequence=8,
                        url="https://example.com/after-unpair",
                        hostname="example.com",
                        title="After Unpair",
                    )
                )
            finally:
                store.close()

    def test_mirror_protocol_validation(self) -> None:
        valid = validate_message(
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "mirror_control",
                "event_id": "evt-mc0",
                "source_instance_id": "chrome-1",
                "mirror_id": "mir-1",
                "action": "toggle_sync_close",
                "created_at": "2026-12-27T00:00:00Z",
            }
        )
        self.assertEqual(valid["action"], "toggle_sync_close")
        with self.assertRaises(ProtocolValidationError) as ctx:
            validate_message(
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "mirror_control",
                    "event_id": "evt-mc1",
                    "source_instance_id": "chrome-1",
                    "mirror_id": "mir-1",
                    "action": "destroy_all",
                    "created_at": "2026-12-27T00:00:00Z",
                }
            )
        self.assertEqual(ctx.exception.code, "invalid_mirror_action")

    def test_browser_mirror_lifecycle(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = TabBridgeStore(db_path=Path(tmpdir) / "bm.db")
            try:
                store.upsert_instance("chrome-1", "chrome", "Chrome Work", "#2563eb")
                store.upsert_instance("brave-1", "brave", "Brave Personal", "#ea580c")

                self.assertTrue(store.upsert_browser_mirror("evt-bm1", "rule-1", "chrome-1", "brave-1"))
                # Clicking start again for same pair does not duplicate
                self.assertTrue(store.upsert_browser_mirror("evt-bm1b", "rule-2", "chrome-1", "brave-1"))
                rules = store.get_browser_mirrors_for_instance("chrome-1")
                self.assertEqual(len(rules), 1)
                self.assertFalse(rules[0]["is_paused"])

                # Toggling whole-browser options cascades to new and existing mirrors
                self.assertIsNotNone(
                    store.control_browser_mirror("evt-bm-2w", "chrome-1", "rule-1", "toggle_two_way")
                )
                self.assertIsNotNone(
                    store.control_browser_mirror("evt-bm-sc", "chrome-1", "rule-1", "toggle_sync_close")
                )
                self.assertTrue(
                    store.create_mirror(
                        "evt-bm-tab1",
                        "mir-bm-1",
                        "chrome-1",
                        "ctab-1",
                        "brave-1",
                        "https://example.com",
                        "example.com",
                        "Example",
                    )
                )
                mir_row = store.get_mirrors_for_instance("chrome-1")[0]
                self.assertTrue(mir_row["is_two_way"])
                self.assertTrue(mir_row["sync_close"])

                self.assertIsNotNone(store.control_browser_mirror("evt-bm2", "chrome-1", "rule-1", "pause"))
                self.assertTrue(store.get_browser_mirrors_for_instance("brave-1")[0]["is_paused"])

                self.assertIsNotNone(store.control_browser_mirror("evt-bm3", "chrome-1", "rule-1", "unpair"))
                self.assertEqual(store.get_browser_mirrors_for_instance("chrome-1"), [])
                self.assertEqual(store.get_mirrors_for_instance("chrome-1"), [])
            finally:
                store.close()


if __name__ == "__main__":
    unittest.main()
