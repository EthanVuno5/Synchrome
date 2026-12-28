from __future__ import annotations

import socket
import tempfile
import threading
import time
import unittest
from pathlib import Path

from native.core.broker import TabBridgeBroker
from native.core.protocol import ProtocolValidationError, validate_message
from native.ipc.framing import read_socket_frame, write_socket_frame


class AudioSyncProtocolTests(unittest.TestCase):
    def test_valid_audio_state_update(self) -> None:
        msg = validate_message(
            {
                "protocol_version": 1,
                "type": "audio_state_update",
                "event_id": "evt-audio-1",
                "source_instance_id": "inst-chrome",
                "devices": [
                    {
                        "deviceId": "dev-1",
                        "label": "External Headphones",
                        "isDefault": False,
                    }
                ],
                "sessions": [
                    {
                        "tabId": 42,
                        "title": "YouTube Music",
                        "hostname": "music.youtube.com",
                        "sinkId": "dev-1",
                        "deviceLabel": "External Headphones",
                        "volume": 0.75,
                        "muted": False,
                        "eq": {
                            "enabled": True,
                            "preset": "Bass Boost",
                            "gains": [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
                        },
                        "status": "active",
                    }
                ],
                "created_at": "2026-12-28T00:00:00.000Z",
            }
        )
        self.assertEqual(msg["type"], "audio_state_update")
        self.assertEqual(len(msg["sessions"]), 1)

    def test_rejects_invalid_audio_control_command(self) -> None:
        with self.assertRaises(ProtocolValidationError):
            validate_message(
                {
                    "protocol_version": 1,
                    "type": "audio_control",
                    "event_id": "evt-audio-2",
                    "source_instance_id": "inst-brave",
                    "target_instance_id": "inst-chrome",
                    "tab_id": 42,
                    "command": "invalid_cmd",
                    "payload": {},
                    "created_at": "2026-12-28T00:00:00.000Z",
                }
            )

    def test_broker_persists_and_broadcasts_audio_prefs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            sock_path = tmp_path / "broker.sock"
            db_path = tmp_path / "tabbridge.db"
            broker_holder: list[TabBridgeBroker] = []

            def run_broker() -> None:
                b = TabBridgeBroker(
                    socket_path=sock_path,
                    db_path=db_path,
                    idle_exit_seconds=10.0,
                )
                broker_holder.append(b)
                b.run_forever()

            t = threading.Thread(target=run_broker, daemon=True)
            t.start()
            for _ in range(40):
                if sock_path.exists() and broker_holder:
                    break
                time.sleep(0.05)
            broker = broker_holder[0]

            try:
                c1 = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                c2 = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                c1.connect(str(sock_path))
                c2.connect(str(sock_path))

                for c, inst_id, fam in ((c1, "inst-brave", "brave"), (c2, "inst-chrome", "chrome")):
                    write_socket_frame(c, {"type": "ipc_auth", "token": broker.secret, "host_pid": 1})
                    write_socket_frame(
                        c,
                        {
                            "protocol_version": 1,
                            "type": "hello",
                            "event_id": f"hello-{inst_id}",
                            "source_instance_id": inst_id,
                            "browser_family": fam,
                            "profile_label": fam,
                            "profile_color": "#2563eb",
                            "created_at": "2026-12-28T00:00:00.000Z",
                        },
                    )

                # Drain initial acks/state
                time.sleep(0.1)
                c1.settimeout(1.0)
                c2.settimeout(1.0)

                preset = {
                    "id": "preset-1",
                    "name": "BT Sync",
                    "outputs": [
                        {"sinkId": "dev-1", "deviceLabel": "Speakers", "delayMs": 180, "volume": 1.0}
                    ],
                    "volume": 1.0,
                    "muted": False,
                    "eq": {"enabled": False, "preset": "Flat", "gains": [0] * 10},
                    "updatedAt": "2026-12-28T00:00:00.000Z",
                }
                write_socket_frame(
                    c1,
                    {
                        "protocol_version": 1,
                        "type": "audio_prefs_update",
                        "event_id": "evt-prefs-1",
                        "source_instance_id": "inst-brave",
                        "mix_presets": [preset],
                        "master_volumes": {"dev-1": {"volume": 0.8, "muted": False}},
                        "created_at": "2026-12-28T00:00:00.000Z",
                    },
                )

                received = None
                for _ in range(10):
                    frame = read_socket_frame(c2)
                    if frame and frame.get("type") == "shared_audio_prefs":
                        received = frame
                        break
                self.assertIsNotNone(received)
                assert received is not None
                self.assertEqual(received["mix_presets"][0]["name"], "BT Sync")
                self.assertTrue((tmp_path / "shared_audio_prefs.json").exists())

                # Test audio_control delivery from Chrome (c2) -> Brave (c1)
                write_socket_frame(
                    c2,
                    {
                        "protocol_version": 1,
                        "type": "audio_control",
                        "event_id": "evt-ctrl-1",
                        "source_instance_id": "inst-chrome",
                        "target_instance_id": "inst-brave",
                        "tab_id": 77,
                        "command": "stop",
                        "payload": {},
                        "created_at": "2026-12-28T00:00:00.000Z",
                    },
                )
                delivered = None
                for _ in range(10):
                    frame = read_socket_frame(c1)
                    if frame and frame.get("type") == "audio_control_deliver":
                        delivered = frame
                        break
                self.assertIsNotNone(delivered)
                assert delivered is not None
                self.assertEqual(delivered["tab_id"], 77)
                self.assertEqual(delivered["command"], "stop")

                c1.close()
                c2.close()
            finally:
                broker.running = False
                t.join(timeout=2.0)


if __name__ == "__main__":
    unittest.main()
