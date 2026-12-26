"""Unit tests for TabBridge protocol schema validation and URL policy."""

from __future__ import annotations

import unittest

from native.core.protocol import (
    PROTOCOL_VERSION,
    ProtocolValidationError,
    validate_message,
)


def _valid_tab() -> dict:
    return {
        "tab_instance_id": "tab-1",
        "window_local_id": 1,
        "hostname": "example.com",
        "url": "https://example.com/docs",
        "title": "Example Docs",
        "is_pinned": False,
        "last_updated_at": "2026-12-27T00:00:00Z",
    }


class ProtocolValidationTests(unittest.TestCase):
    def test_valid_hello(self) -> None:
        msg = validate_message(
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "hello",
                "event_id": "evt-1",
                "source_instance_id": "inst-1",
                "browser_family": "chrome",
                "profile_label": "chrome-default",
                "profile_color": "#2563eb",
                "created_at": "2026-12-27T00:00:00Z",
            }
        )
        self.assertEqual(msg["type"], "hello")

    def test_valid_snapshot(self) -> None:
        msg = validate_message(
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "snapshot",
                "event_id": "evt-2",
                "source_instance_id": "inst-1",
                "sequence": 1,
                "created_at": "2026-12-27T00:00:00Z",
                "tabs": [_valid_tab()],
            }
        )
        self.assertEqual(len(msg["tabs"]), 1)

    def test_rejects_unknown_root_field(self) -> None:
        with self.assertRaises(ProtocolValidationError) as ctx:
            validate_message(
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "ping",
                    "event_id": "evt-3",
                    "source_instance_id": "inst-1",
                    "created_at": "2026-12-27T00:00:00Z",
                    "extra": "nope",
                }
            )
        self.assertEqual(ctx.exception.code, "unknown_fields")

    def test_rejects_wrong_version(self) -> None:
        with self.assertRaises(ProtocolValidationError) as ctx:
            validate_message(
                {
                    "protocol_version": 99,
                    "type": "ping",
                    "event_id": "evt-4",
                    "source_instance_id": "inst-1",
                    "created_at": "2026-12-27T00:00:00Z",
                }
            )
        self.assertEqual(ctx.exception.code, "unsupported_version")

    def test_rejects_non_http_scheme(self) -> None:
        bad_tab = _valid_tab()
        bad_tab["url"] = "chrome://settings"
        with self.assertRaises(ProtocolValidationError) as ctx:
            validate_message(
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "snapshot",
                    "event_id": "evt-5",
                    "source_instance_id": "inst-1",
                    "sequence": 2,
                    "created_at": "2026-12-27T00:00:00Z",
                    "tabs": [bad_tab],
                }
            )
        self.assertEqual(ctx.exception.code, "disallowed_scheme")

    def test_rejects_embedded_credentials(self) -> None:
        bad_tab = _valid_tab()
        bad_tab["url"] = "https://user:secret@example.com/private"
        with self.assertRaises(ProtocolValidationError) as ctx:
            validate_message(
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "snapshot",
                    "event_id": "evt-6",
                    "source_instance_id": "inst-1",
                    "sequence": 3,
                    "created_at": "2026-12-27T00:00:00Z",
                    "tabs": [bad_tab],
                }
            )
        self.assertEqual(ctx.exception.code, "embedded_credentials")

    def test_rejects_sensitive_auth_path(self) -> None:
        bad_tab = _valid_tab()
        bad_tab["url"] = "https://example.com/oauth/callback?foo=bar"
        with self.assertRaises(ProtocolValidationError) as ctx:
            validate_message(
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "snapshot",
                    "event_id": "evt-7",
                    "source_instance_id": "inst-1",
                    "sequence": 4,
                    "created_at": "2026-12-27T00:00:00Z",
                    "tabs": [bad_tab],
                }
            )
        self.assertEqual(ctx.exception.code, "sensitive_path")


    def test_valid_transfer_request(self) -> None:
        msg = validate_message(
            {
                "protocol_version": PROTOCOL_VERSION,
                "type": "transfer_request",
                "event_id": "evt-t1",
                "source_instance_id": "inst-1",
                "target_instance_id": "inst-2",
                "created_at": "2026-12-27T00:00:00Z",
                "tabs": [_valid_tab()],
            }
        )
        self.assertEqual(msg["type"], "transfer_request")

    def test_rejects_empty_transfer_request(self) -> None:
        with self.assertRaises(ProtocolValidationError) as ctx:
            validate_message(
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "transfer_request",
                    "event_id": "evt-t2",
                    "source_instance_id": "inst-1",
                    "target_instance_id": "",
                    "created_at": "2026-12-27T00:00:00Z",
                    "tabs": [],
                }
            )
        self.assertEqual(ctx.exception.code, "invalid_tabs")


    def test_rejects_invalid_profile_color(self) -> None:
        with self.assertRaises(ProtocolValidationError) as ctx:
            validate_message(
                {
                    "protocol_version": PROTOCOL_VERSION,
                    "type": "hello",
                    "event_id": "evt-color-1",
                    "source_instance_id": "inst-1",
                    "browser_family": "chrome",
                    "profile_label": "chrome-default",
                    "profile_color": "red",
                    "created_at": "2026-12-27T00:00:00Z",
                }
            )
        self.assertEqual(ctx.exception.code, "invalid_profile_color")


if __name__ == "__main__":
    unittest.main()
