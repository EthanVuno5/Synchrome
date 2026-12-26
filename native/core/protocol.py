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

    return dict(raw)
