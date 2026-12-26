"""Integration tests simulating Chrome + Brave separate native host processes."""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from native.core.protocol import PROTOCOL_VERSION
from native.ipc.framing import read_stream_frame, write_socket_frame, write_stream_frame

REPO_ROOT = Path(__file__).resolve().parents[2]
HOST_SCRIPT = REPO_ROOT / "native" / "host" / "nm_host.py"


class BrokerIntegrationTests(unittest.TestCase):
    def test_two_separate_hosts_share_one_broker_and_fan_out(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            env = {**os.environ, "TABBRIDGE_DATA_DIR": tmpdir}

            chrome_host = subprocess.Popen(
                [sys.executable, str(HOST_SCRIPT)],
                cwd=str(REPO_ROOT),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
            brave_host = subprocess.Popen(
                [sys.executable, str(HOST_SCRIPT)],
                cwd=str(REPO_ROOT),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )

            broker_pid = None
            try:
                assert chrome_host.stdin and chrome_host.stdout
                assert brave_host.stdin and brave_host.stdout

                # 1. Chrome sends hello
                write_stream_frame(
                    chrome_host.stdin,
                    {
                        "protocol_version": PROTOCOL_VERSION,
                        "type": "hello",
                        "event_id": "evt-c1",
                        "source_instance_id": "chrome-inst-1",
                        "browser_family": "chrome",
                        "profile_label": "chrome-default",
                        "profile_color": "#2563eb",
                        "created_at": "2026-12-27T00:00:00Z",
                    },
                )
                chrome_ack = read_stream_frame(chrome_host.stdout)
                self.assertIsNotNone(chrome_ack)
                assert chrome_ack is not None
                self.assertEqual(chrome_ack["type"], "ack")
                self.assertEqual(chrome_ack["host_pid"], chrome_host.pid)
                broker_pid = chrome_ack["broker_pid"]

                # 2. Brave sends hello
                write_stream_frame(
                    brave_host.stdin,
                    {
                        "protocol_version": PROTOCOL_VERSION,
                        "type": "hello",
                        "event_id": "evt-b1",
                        "source_instance_id": "brave-inst-1",
                        "browser_family": "brave",
                        "profile_label": "brave-default",
                        "profile_color": "#ea580c",
                        "created_at": "2026-12-27T00:00:00Z",
                    },
                )
                brave_ack = read_stream_frame(brave_host.stdout)
                self.assertIsNotNone(brave_ack)
                assert brave_ack is not None
                self.assertEqual(brave_ack["type"], "ack")
                self.assertEqual(brave_ack["host_pid"], brave_host.pid)
                self.assertEqual(brave_ack["broker_pid"], broker_pid)
                self.assertNotEqual(chrome_host.pid, brave_host.pid)
                self.assertEqual(brave_ack["connected_instances"], 2)

                # Chrome receives remote_state with Brave in connected_peers
                chrome_peer_state = read_stream_frame(chrome_host.stdout)
                self.assertIsNotNone(chrome_peer_state)
                assert chrome_peer_state is not None
                self.assertEqual(chrome_peer_state["type"], "remote_state")
                self.assertEqual(len(chrome_peer_state["connected_peers"]), 1)
                self.assertEqual(
                    chrome_peer_state["connected_peers"][0]["instance_id"], "brave-inst-1"
                )
                chrome_mirror_state = read_stream_frame(chrome_host.stdout)
                self.assertIsNotNone(chrome_mirror_state)
                assert chrome_mirror_state is not None
                self.assertEqual(chrome_mirror_state["type"], "mirror_state")

                # 3. Brave sends a snapshot; Chrome should receive remote_state
                write_stream_frame(
                    brave_host.stdin,
                    {
                        "protocol_version": PROTOCOL_VERSION,
                        "type": "snapshot",
                        "event_id": "evt-b2",
                        "source_instance_id": "brave-inst-1",
                        "sequence": 1,
                        "created_at": "2026-12-27T00:00:01Z",
                        "tabs": [
                            {
                                "tab_instance_id": "btab-1",
                                "window_local_id": 10,
                                "hostname": "developer.chrome.com",
                                "url": "https://developer.chrome.com/docs/extensions",
                                "title": "Chrome Extensions",
                                "is_pinned": False,
                                "last_updated_at": "2026-12-27T00:00:01Z",
                            }
                        ],
                    },
                )
                brave_snap_ack = read_stream_frame(brave_host.stdout)
                self.assertIsNotNone(brave_snap_ack)
                assert brave_snap_ack is not None
                self.assertEqual(brave_snap_ack["type"], "ack")

                chrome_remote = read_stream_frame(chrome_host.stdout)
                self.assertIsNotNone(chrome_remote)
                assert chrome_remote is not None
                self.assertEqual(chrome_remote["type"], "remote_state")
                self.assertEqual(len(chrome_remote["remote_tabs"]), 1)
                self.assertEqual(
                    chrome_remote["remote_tabs"][0]["hostname"], "developer.chrome.com"
                )
                chrome_mirror_state2 = read_stream_frame(chrome_host.stdout)
                self.assertIsNotNone(chrome_mirror_state2)
                assert chrome_mirror_state2 is not None
                self.assertEqual(chrome_mirror_state2["type"], "mirror_state")

                # 3b. Chrome transfers a tab to Brave; Brave receives transfer_deliver once
                transferred_tab = {
                    "tab_instance_id": "ctab-1",
                    "window_local_id": 1,
                    "hostname": "example.org",
                    "url": "https://example.org/transfer",
                    "title": "Transfer Test",
                    "is_pinned": False,
                    "last_updated_at": "2026-12-27T00:00:02Z",
                }
                write_stream_frame(
                    chrome_host.stdin,
                    {
                        "protocol_version": PROTOCOL_VERSION,
                        "type": "transfer_request",
                        "event_id": "evt-xfer-1",
                        "source_instance_id": "chrome-inst-1",
                        "target_instance_id": "brave-inst-1",
                        "created_at": "2026-12-27T00:00:02Z",
                        "tabs": [transferred_tab],
                    },
                )
                xfer_ack = read_stream_frame(chrome_host.stdout)
                self.assertIsNotNone(xfer_ack)
                assert xfer_ack is not None
                self.assertEqual(xfer_ack["type"], "ack")

                brave_deliver = read_stream_frame(brave_host.stdout)
                self.assertIsNotNone(brave_deliver)
                assert brave_deliver is not None
                self.assertEqual(brave_deliver["type"], "transfer_deliver")
                self.assertEqual(brave_deliver["tabs"][0]["url"], "https://example.org/transfer")

                # Duplicate transfer_request event_id is deduplicated (ack only, no second deliver)
                write_stream_frame(
                    chrome_host.stdin,
                    {
                        "protocol_version": PROTOCOL_VERSION,
                        "type": "transfer_request",
                        "event_id": "evt-xfer-1",
                        "source_instance_id": "chrome-inst-1",
                        "target_instance_id": "brave-inst-1",
                        "created_at": "2026-12-27T00:00:02Z",
                        "tabs": [transferred_tab],
                    },
                )
                dup_ack = read_stream_frame(chrome_host.stdout)
                self.assertIsNotNone(dup_ack)
                assert dup_ack is not None
                self.assertEqual(dup_ack["type"], "ack")

                # 4. Unauthenticated UDS client is rejected
                sock_path = Path(tmpdir) / "broker.sock"
                rogue = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                rogue.connect(str(sock_path))
                write_socket_frame(
                    rogue,
                    {"type": "ipc_auth", "token": "wrong-secret", "host_pid": 99999},
                )
                self.assertEqual(rogue.recv(1024), b"")
                rogue.close()

            finally:
                for proc in (chrome_host, brave_host):
                    for stream in (proc.stdin, proc.stdout, proc.stderr):
                        if stream:
                            stream.close()
                    proc.wait(timeout=5)
                if broker_pid:
                    try:
                        os.kill(broker_pid, 15)
                    except ProcessLookupError:
                        pass


if __name__ == "__main__":
    unittest.main()
