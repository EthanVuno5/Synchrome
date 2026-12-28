"""Strict schema validation and URL policy checks for TabBridge protocol v1."""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import urlparse

PROTOCOL_VERSION = 1
MAX_MESSAGE_BYTES = 256 * 1024
MAX_TABS_PER_SNAPSHOT = 500
MAX_TABS_PER_TRANSFER = 50
MAX_ID_LENGTH = 128
MAX_LABEL_LENGTH = 64
MAX_HOSTNAME_LENGTH = 253
MAX_URL_LENGTH = 2048
MAX_TITLE_LENGTH = 256
MAX_TIMESTAMP_LENGTH = 64

ALLOWED_BROWSER_FAMILIES = frozenset({"chrome", "brave", "chromium"})
ALLOWED_SCHEMES = frozenset({"http", "https"})
SENSITIVE_PATH_HINTS = (
    "/oauth",
    "/callback",
    "/auth/",
    "/reset-password",
    "/password-reset",
    "/magic-link",
)

HELLO_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "browser_family",
        "profile_label",
        "profile_color",
        "created_at",
    }
)
HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
PING_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "created_at",
    }
)
SNAPSHOT_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "sequence",
        "created_at",
        "tabs",
    }
)
PAUSE_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "paused",
        "created_at",
    }
)
GET_STATE_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "created_at",
    }
)
TRANSFER_REQUEST_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "target_instance_id",
        "created_at",
        "tabs",
    }
)
MIRROR_START_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "target_instance_id",
        "mirror_id",
        "created_at",
        "tab",
    }
)
MIRROR_BIND_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "mirror_id",
        "target_tab_instance_id",
        "created_at",
    }
)
MIRROR_UPDATE_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "mirror_id",
        "sequence",
        "force",
        "created_at",
        "tab",
    }
)
MIRROR_CONTROL_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "mirror_id",
        "action",
        "created_at",
    }
)
ALLOWED_MIRROR_ACTIONS = frozenset(
    {
        "pause",
        "resume",
        "unpair",
        "tab_closed",
        "focus_target",
        "toggle_two_way",
        "toggle_focus",
        "toggle_sync_close",
    }
)
BROWSER_MIRROR_START_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "target_instance_id",
        "rule_id",
        "created_at",
    }
)
BROWSER_MIRROR_CONTROL_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "rule_id",
        "action",
        "created_at",
    }
)
ALLOWED_BROWSER_MIRROR_ACTIONS = frozenset(
    {"pause", "resume", "unpair", "toggle_two_way", "toggle_focus", "toggle_sync_close"}
)
SETTINGS_UPDATE_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "excluded_domains",
        "show_full_url",
        "duplicate_policy",
        "created_at",
    }
)
ALLOWED_DUPLICATE_POLICIES = frozenset({"always_new", "focus_existing", "ask"})
MAX_EXCLUDED_DOMAINS = 200
MAX_AUDIO_DEVICES = 32
MAX_AUDIO_SESSIONS = 32
AUDIO_STATE_UPDATE_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "devices",
        "sessions",
        "created_at",
    }
)
AUDIO_CONTROL_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "target_instance_id",
        "tab_id",
        "command",
        "payload",
        "created_at",
    }
)
ALLOWED_AUDIO_COMMANDS = frozenset(
    {
        "set_sink",
        "add_output",
        "remove_output",
        "set_delay",
        "set_output_volume",
        "set_volume",
        "set_mute",
        "set_eq",
        "apply_preset",
        "stop",
    }
)
AUDIO_PREFS_UPDATE_FIELDS = frozenset(
    {
        "protocol_version",
        "type",
        "event_id",
        "source_instance_id",
        "mix_presets",
        "master_volumes",
        "created_at",
    }
)
MAX_MIX_PRESETS = 50
TAB_FIELDS = frozenset(
    {
        "tab_instance_id",
        "window_local_id",
        "hostname",
        "url",
        "title",
        "is_pinned",
        "last_updated_at",
    }
)


class ProtocolValidationError(ValueError):
    """Raised when an incoming message violates the TabBridge schema or limits."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _require_str(obj: dict[str, Any], key: str, max_len: int) -> str:
    val = obj.get(key)
    if not isinstance(val, str) or not val or len(val) > max_len:
        raise ProtocolValidationError(
            "invalid_field", f"Field '{key}' must be a non-empty string (<= {max_len} chars)"
        )
    return val


def validate_tab_url(url: str) -> None:
    """Defense-in-depth URL policy check on the core side."""
    if len(url) > MAX_URL_LENGTH:
        raise ProtocolValidationError("url_too_long", "Tab URL exceeds maximum length")
    parsed = urlparse(url)
    if parsed.scheme.lower() not in ALLOWED_SCHEMES:
        raise ProtocolValidationError("disallowed_scheme", "Only HTTP(S) URLs are allowed")
    if not parsed.hostname:
        raise ProtocolValidationError("missing_hostname", "Tab URL must include a hostname")
    if parsed.username or parsed.password:
        raise ProtocolValidationError("embedded_credentials", "Embedded URL credentials are disallowed")
    lower_path = parsed.path.lower()
    if any(hint in lower_path for hint in SENSITIVE_PATH_HINTS):
        raise ProtocolValidationError("sensitive_path", "Sensitive authentication path disallowed")


def _validate_tab(raw_tab: Any) -> dict[str, Any]:
    if not isinstance(raw_tab, dict):
        raise ProtocolValidationError("invalid_tab", "Each tab entry must be an object")
    unknown = set(raw_tab.keys()) - TAB_FIELDS
    if unknown:
        raise ProtocolValidationError("unknown_tab_fields", f"Unexpected tab fields: {sorted(unknown)}")
    missing = TAB_FIELDS - set(raw_tab.keys())
    if missing:
        raise ProtocolValidationError("missing_tab_fields", f"Missing tab fields: {sorted(missing)}")

    tab_id = _require_str(raw_tab, "tab_instance_id", MAX_ID_LENGTH)
    hostname = _require_str(raw_tab, "hostname", MAX_HOSTNAME_LENGTH)
    url = _require_str(raw_tab, "url", MAX_URL_LENGTH)
    validate_tab_url(url)

    title = raw_tab.get("title")
    if not isinstance(title, str) or len(title) > MAX_TITLE_LENGTH:
        raise ProtocolValidationError("invalid_title", "Tab title must be a string within length limit")

    window_id = raw_tab.get("window_local_id")
    if isinstance(window_id, bool) or not isinstance(window_id, int):
        raise ProtocolValidationError("invalid_window_id", "window_local_id must be an integer")

    is_pinned = raw_tab.get("is_pinned")
    if not isinstance(is_pinned, bool):
        raise ProtocolValidationError("invalid_is_pinned", "is_pinned must be a boolean")

    last_updated_at = _require_str(raw_tab, "last_updated_at", MAX_TIMESTAMP_LENGTH)

    return {
        "tab_instance_id": tab_id,
        "window_local_id": window_id,
        "hostname": hostname,
        "url": url,
        "title": title,
        "is_pinned": is_pinned,
        "last_updated_at": last_updated_at,
    }


def validate_message(raw: Any) -> dict[str, Any]:
    """Validate an incoming extension message against strict v1 schema."""
    if not isinstance(raw, dict):
        raise ProtocolValidationError("invalid_root", "Message root must be a JSON object")

    version = raw.get("protocol_version")
    if isinstance(version, bool) or version != PROTOCOL_VERSION:
        raise ProtocolValidationError("unsupported_version", "Unsupported protocol_version")

    msg_type = raw.get("type")
    if msg_type == "hello":
        expected = HELLO_FIELDS
    elif msg_type == "ping":
        expected = PING_FIELDS
    elif msg_type == "snapshot":
        expected = SNAPSHOT_FIELDS
    elif msg_type == "pause":
        expected = PAUSE_FIELDS
    elif msg_type == "get_state":
        expected = GET_STATE_FIELDS
    elif msg_type == "transfer_request":
        expected = TRANSFER_REQUEST_FIELDS
    elif msg_type == "mirror_start":
        expected = MIRROR_START_FIELDS
    elif msg_type == "mirror_bind":
        expected = MIRROR_BIND_FIELDS
    elif msg_type == "mirror_update":
        expected = MIRROR_UPDATE_FIELDS
    elif msg_type == "mirror_control":
        expected = MIRROR_CONTROL_FIELDS
    elif msg_type == "browser_mirror_start":
        expected = BROWSER_MIRROR_START_FIELDS
    elif msg_type == "browser_mirror_control":
        expected = BROWSER_MIRROR_CONTROL_FIELDS
    elif msg_type == "settings_update":
        expected = SETTINGS_UPDATE_FIELDS
    elif msg_type == "audio_state_update":
        expected = AUDIO_STATE_UPDATE_FIELDS
    elif msg_type == "audio_control":
        expected = AUDIO_CONTROL_FIELDS
    elif msg_type == "audio_prefs_update":
        expected = AUDIO_PREFS_UPDATE_FIELDS
    else:
        raise ProtocolValidationError("unknown_type", "Unknown or unsupported message type")

    unknown = set(raw.keys()) - expected
    if unknown:
        raise ProtocolValidationError("unknown_fields", f"Unexpected fields: {sorted(unknown)}")
    missing = expected - set(raw.keys())
    if missing:
        raise ProtocolValidationError("missing_fields", f"Missing fields: {sorted(missing)}")

    _require_str(raw, "event_id", MAX_ID_LENGTH)
    _require_str(raw, "source_instance_id", MAX_ID_LENGTH)
    _require_str(raw, "created_at", MAX_TIMESTAMP_LENGTH)

    if msg_type == "hello":
        family = _require_str(raw, "browser_family", MAX_LABEL_LENGTH)
        if family not in ALLOWED_BROWSER_FAMILIES:
            raise ProtocolValidationError("invalid_browser_family", "Unsupported browser_family")
        _require_str(raw, "profile_label", MAX_LABEL_LENGTH)
        color = _require_str(raw, "profile_color", 16)
        if not HEX_COLOR_RE.match(color):
            raise ProtocolValidationError("invalid_profile_color", "profile_color must be #rrggbb")

    elif msg_type == "pause":
        paused = raw.get("paused")
        if not isinstance(paused, bool):
            raise ProtocolValidationError("invalid_paused", "paused must be a boolean")

    elif msg_type == "snapshot":
        seq = raw.get("sequence")
        if isinstance(seq, bool) or not isinstance(seq, int) or seq < 0:
            raise ProtocolValidationError("invalid_sequence", "sequence must be a non-negative integer")
        tabs = raw.get("tabs")
        if not isinstance(tabs, list) or len(tabs) > MAX_TABS_PER_SNAPSHOT:
            raise ProtocolValidationError("invalid_tabs", "tabs must be a bounded list")
        validated_tabs = [_validate_tab(t) for t in tabs]
        return {**raw, "tabs": validated_tabs}

    elif msg_type == "mirror_start":
        _require_str(raw, "target_instance_id", MAX_ID_LENGTH)
        _require_str(raw, "mirror_id", MAX_ID_LENGTH)
        return {**raw, "tab": _validate_tab(raw.get("tab"))}

    elif msg_type == "mirror_bind":
        _require_str(raw, "mirror_id", MAX_ID_LENGTH)
        _require_str(raw, "target_tab_instance_id", MAX_ID_LENGTH)

    elif msg_type == "mirror_update":
        _require_str(raw, "mirror_id", MAX_ID_LENGTH)
        seq = raw.get("sequence")
        if isinstance(seq, bool) or not isinstance(seq, int) or seq <= 0:
            raise ProtocolValidationError("invalid_sequence", "mirror sequence must be positive")
        force = raw.get("force")
        if not isinstance(force, bool):
            raise ProtocolValidationError("invalid_force", "force must be a boolean")
        return {**raw, "tab": _validate_tab(raw.get("tab"))}

    elif msg_type == "mirror_control":
        _require_str(raw, "mirror_id", MAX_ID_LENGTH)
        action = _require_str(raw, "action", 32)
        if action not in ALLOWED_MIRROR_ACTIONS:
            raise ProtocolValidationError("invalid_mirror_action", "Unsupported mirror action")

    elif msg_type == "browser_mirror_start":
        _require_str(raw, "target_instance_id", MAX_ID_LENGTH)
        _require_str(raw, "rule_id", MAX_ID_LENGTH)

    elif msg_type == "browser_mirror_control":
        _require_str(raw, "rule_id", MAX_ID_LENGTH)
        action = _require_str(raw, "action", 32)
        if action not in ALLOWED_BROWSER_MIRROR_ACTIONS:
            raise ProtocolValidationError("invalid_mirror_action", "Unsupported browser mirror action")

    elif msg_type == "settings_update":
        domains = raw.get("excluded_domains")
        if not isinstance(domains, list) or len(domains) > MAX_EXCLUDED_DOMAINS:
            raise ProtocolValidationError("invalid_domains", "excluded_domains must be a bounded list")
        cleaned_domains: list[str] = []
        for d in domains:
            if not isinstance(d, str) or not d or len(d) > MAX_HOSTNAME_LENGTH:
                raise ProtocolValidationError("invalid_domain", "Each excluded domain must be a valid string")
            cleaned_domains.append(d.strip().lower())
        show_full = raw.get("show_full_url")
        if not isinstance(show_full, bool):
            raise ProtocolValidationError("invalid_show_full_url", "show_full_url must be a boolean")
        dup_policy = _require_str(raw, "duplicate_policy", 32)
        if dup_policy not in ALLOWED_DUPLICATE_POLICIES:
            raise ProtocolValidationError("invalid_duplicate_policy", "Unsupported duplicate_policy")
        return {**raw, "excluded_domains": cleaned_domains}

    elif msg_type == "transfer_request":
        target = raw.get("target_instance_id")
        if not isinstance(target, str) or len(target) > MAX_ID_LENGTH:
            raise ProtocolValidationError(
                "invalid_target_instance", "target_instance_id must be a string"
            )
        tabs = raw.get("tabs")
        if not isinstance(tabs, list) or len(tabs) == 0 or len(tabs) > MAX_TABS_PER_TRANSFER:
            raise ProtocolValidationError(
                "invalid_tabs", f"transfer tabs must be 1..{MAX_TABS_PER_TRANSFER} items"
            )
        validated_tabs = [_validate_tab(t) for t in tabs]
        return {**raw, "tabs": validated_tabs}

    elif msg_type == "mirror_start":
        _require_str(raw, "target_instance_id", MAX_ID_LENGTH)
        _require_str(raw, "mirror_id", MAX_ID_LENGTH)
        return {**raw, "tab": _validate_tab(raw.get("tab"))}

    elif msg_type == "mirror_bind":
        _require_str(raw, "mirror_id", MAX_ID_LENGTH)
        _require_str(raw, "target_tab_instance_id", MAX_ID_LENGTH)

    elif msg_type == "mirror_update":
        _require_str(raw, "mirror_id", MAX_ID_LENGTH)
        seq = raw.get("sequence")
        if isinstance(seq, bool) or not isinstance(seq, int) or seq <= 0:
            raise ProtocolValidationError("invalid_sequence", "mirror sequence must be positive")
        force = raw.get("force")
        if not isinstance(force, bool):
            raise ProtocolValidationError("invalid_force", "force must be a boolean")
        return {**raw, "tab": _validate_tab(raw.get("tab"))}

    elif msg_type == "mirror_control":
        _require_str(raw, "mirror_id", MAX_ID_LENGTH)
        action = _require_str(raw, "action", 32)
        if action not in ALLOWED_MIRROR_ACTIONS:
            raise ProtocolValidationError("invalid_mirror_action", "Unsupported mirror action")

    elif msg_type == "browser_mirror_start":
        _require_str(raw, "target_instance_id", MAX_ID_LENGTH)
        _require_str(raw, "rule_id", MAX_ID_LENGTH)

    elif msg_type == "browser_mirror_control":
        _require_str(raw, "rule_id", MAX_ID_LENGTH)
        action = _require_str(raw, "action", 32)
        if action not in ALLOWED_BROWSER_MIRROR_ACTIONS:
            raise ProtocolValidationError("invalid_mirror_action", "Unsupported browser mirror action")

    elif msg_type == "settings_update":
        domains = raw.get("excluded_domains")
        if not isinstance(domains, list) or len(domains) > MAX_EXCLUDED_DOMAINS:
            raise ProtocolValidationError("invalid_domains", "excluded_domains must be a bounded list")
        cleaned_domains: list[str] = []
        for d in domains:
            if not isinstance(d, str) or not d or len(d) > MAX_HOSTNAME_LENGTH:
                raise ProtocolValidationError("invalid_domain", "Each excluded domain must be a valid string")
            cleaned_domains.append(d.strip().lower())
        show_full = raw.get("show_full_url")
        if not isinstance(show_full, bool):
            raise ProtocolValidationError("invalid_show_full_url", "show_full_url must be a boolean")
        dup_policy = _require_str(raw, "duplicate_policy", 32)
        if dup_policy not in ALLOWED_DUPLICATE_POLICIES:
            raise ProtocolValidationError("invalid_duplicate_policy", "Unsupported duplicate_policy")
        return {**raw, "excluded_domains": cleaned_domains}

    elif msg_type == "audio_state_update":
        devices = raw.get("devices")
        sessions = raw.get("sessions")
        if not isinstance(devices, list) or len(devices) > MAX_AUDIO_DEVICES:
            raise ProtocolValidationError("invalid_audio_devices", "devices must be a bounded list")
        if not isinstance(sessions, list) or len(sessions) > MAX_AUDIO_SESSIONS:
            raise ProtocolValidationError("invalid_audio_sessions", "sessions must be a bounded list")
        clean_devices: list[dict[str, Any]] = []
        for dev in devices:
            if not isinstance(dev, dict):
                raise ProtocolValidationError("invalid_audio_device", "device must be an object")
            dev_id = dev.get("deviceId")
            label = dev.get("label")
            is_default = dev.get("isDefault")
            if not isinstance(dev_id, str) or len(dev_id) > MAX_ID_LENGTH:
                raise ProtocolValidationError("invalid_audio_device", "invalid deviceId")
            if not isinstance(label, str) or len(label) > MAX_TITLE_LENGTH:
                raise ProtocolValidationError("invalid_audio_device", "invalid label")
            if not isinstance(is_default, bool):
                raise ProtocolValidationError("invalid_audio_device", "invalid isDefault")
            clean_devices.append({"deviceId": dev_id, "label": label, "isDefault": is_default})

        clean_sessions: list[dict[str, Any]] = []
        for sess in sessions:
            if not isinstance(sess, dict):
                raise ProtocolValidationError("invalid_audio_session", "session must be an object")
            tab_id = sess.get("tabId")
            if isinstance(tab_id, bool) or not isinstance(tab_id, int) or tab_id <= 0:
                raise ProtocolValidationError("invalid_audio_session", "invalid tabId")
            title = sess.get("title", "")
            hostname = sess.get("hostname", "")
            sink_id = sess.get("sinkId", "")
            device_label = sess.get("deviceLabel", "System Default")
            status = sess.get("status", "active")
            vol = sess.get("volume", 1.0)
            muted = sess.get("muted", False)
            eq = sess.get("eq", {})
            if not isinstance(title, str) or len(title) > MAX_TITLE_LENGTH:
                raise ProtocolValidationError("invalid_audio_session", "invalid title")
            if not isinstance(hostname, str) or len(hostname) > MAX_HOSTNAME_LENGTH:
                raise ProtocolValidationError("invalid_audio_session", "invalid hostname")
            if not isinstance(sink_id, str) or len(sink_id) > MAX_ID_LENGTH:
                raise ProtocolValidationError("invalid_audio_session", "invalid sinkId")
            if not isinstance(device_label, str) or len(device_label) > MAX_TITLE_LENGTH:
                raise ProtocolValidationError("invalid_audio_session", "invalid deviceLabel")
            if status not in ("active", "disconnected", "error", "stopped"):
                raise ProtocolValidationError("invalid_audio_session", "invalid status")
            if isinstance(vol, bool) or not isinstance(vol, (int, float)) or not (0.0 <= float(vol) <= 1.0):
                raise ProtocolValidationError("invalid_audio_session", "invalid volume")
            if not isinstance(muted, bool):
                raise ProtocolValidationError("invalid_audio_session", "invalid muted")
            if not isinstance(eq, dict):
                raise ProtocolValidationError("invalid_audio_session", "invalid eq")
            gains = eq.get("gains", [0] * 10)
            if not isinstance(gains, list) or len(gains) != 10:
                raise ProtocolValidationError("invalid_audio_session", "eq.gains must have 10 items")
            clean_gains: list[float] = []
            for g in gains:
                if isinstance(g, bool) or not isinstance(g, (int, float)) or not (-12.0 <= float(g) <= 12.0):
                    raise ProtocolValidationError("invalid_audio_session", "invalid eq gain")
                clean_gains.append(float(g))
            outputs = sess.get("outputs", [])
            if not isinstance(outputs, list) or len(outputs) > MAX_AUDIO_DEVICES:
                raise ProtocolValidationError("invalid_audio_session", "invalid outputs")
            clean_outputs: list[dict[str, Any]] = []
            for out in outputs:
                if not isinstance(out, dict):
                    raise ProtocolValidationError("invalid_audio_session", "output must be an object")
                o_sink = out.get("sinkId", "")
                o_label = out.get("deviceLabel", "System Default")
                o_delay = out.get("delayMs", 0)
                o_vol = out.get("volume", 1.0)
                o_status = out.get("status", "active")
                if not isinstance(o_sink, str) or len(o_sink) > MAX_ID_LENGTH:
                    raise ProtocolValidationError("invalid_audio_session", "invalid output sinkId")
                if not isinstance(o_label, str) or len(o_label) > MAX_TITLE_LENGTH:
                    raise ProtocolValidationError("invalid_audio_session", "invalid output deviceLabel")
                if isinstance(o_delay, bool) or not isinstance(o_delay, (int, float)) or not (0 <= float(o_delay) <= 1000):
                    raise ProtocolValidationError("invalid_audio_session", "invalid output delayMs")
                if isinstance(o_vol, bool) or not isinstance(o_vol, (int, float)) or not (0.0 <= float(o_vol) <= 1.0):
                    raise ProtocolValidationError("invalid_audio_session", "invalid output volume")
                if o_status not in ("active", "disconnected", "error", "stopped"):
                    raise ProtocolValidationError("invalid_audio_session", "invalid output status")
                clean_outputs.append(
                    {
                        "sinkId": o_sink,
                        "deviceLabel": o_label,
                        "delayMs": int(round(float(o_delay))),
                        "volume": float(o_vol),
                        "status": o_status,
                    }
                )
            clean_sessions.append(
                {
                    "tabId": tab_id,
                    "title": title,
                    "hostname": hostname,
                    "sinkId": sink_id,
                    "deviceLabel": device_label,
                    "outputs": clean_outputs,
                    "volume": float(vol),
                    "muted": muted,
                    "eq": {
                        "enabled": bool(eq.get("enabled", False)),
                        "preset": str(eq.get("preset", "Flat"))[:32],
                        "gains": clean_gains,
                    },
                    "status": status,
                }
            )
        return {**raw, "devices": clean_devices, "sessions": clean_sessions}

    elif msg_type == "audio_control":
        _require_str(raw, "target_instance_id", MAX_ID_LENGTH)
        tab_id = raw.get("tab_id")
        if isinstance(tab_id, bool) or not isinstance(tab_id, int) or tab_id <= 0:
            raise ProtocolValidationError("invalid_tab_id", "tab_id must be a positive integer")
        cmd = _require_str(raw, "command", 32)
        if cmd not in ALLOWED_AUDIO_COMMANDS:
            raise ProtocolValidationError("invalid_audio_command", "Unsupported audio command")
        payload = raw.get("payload")
        if not isinstance(payload, dict):
            raise ProtocolValidationError("invalid_payload", "payload must be an object")
        return dict(raw)

    elif msg_type == "audio_prefs_update":
        presets = raw.get("mix_presets")
        masters = raw.get("master_volumes")
        if not isinstance(presets, list) or len(presets) > MAX_MIX_PRESETS:
            raise ProtocolValidationError("invalid_mix_presets", "mix_presets must be a bounded list")
        if not isinstance(masters, dict) or len(masters) > MAX_AUDIO_DEVICES:
            raise ProtocolValidationError("invalid_master_volumes", "master_volumes must be a bounded dict")
        return dict(raw)

    return dict(raw)
