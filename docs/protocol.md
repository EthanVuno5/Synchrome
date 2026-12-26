# TabBridge Protocol v1

All messages are UTF-8 JSON objects framed with a 4-byte little-endian unsigned length prefix (`<I`), both on Native Messaging (`stdin`/`stdout`) and on the local Unix domain socket (`broker.sock`). Maximum frame size is `262144` bytes (256 KB). Unknown fields and unknown `type` values are rejected.

## Extension → Core Messages

- `hello`: Registers/updates `source_instance_id`, `browser_family` (`chrome` | `brave` | `chromium`), and `profile_label`.
- `snapshot`: Full filtered list of eligible open tabs (`sequence`, `tabs[]`). Replaces active tab availability for `source_instance_id` transactionally in SQLite.
- `pause`: Sets `paused` boolean for `source_instance_id` (`paused: true` hides its shared tabs until resumed).
- `get_state`: Requests a `remote_state` response containing tabs from other active, unpaused instances.
- `ping`: Liveness check returning `pong`.

## Core → Extension Messages

- `ack` / `pong`: Confirms receipt with `event_id`, `host_pid`, `broker_pid`, `connected_instances`, and `remote_tab_count`.
- `remote_state`: Delivers `remote_tabs[]` from other connected, unpaused browser instances (`tab_instance_id`, `source_instance_id`, `browser_family`, `profile_label`, `hostname`, `url`, `title`, `is_pinned`, `last_updated_at`).
- `error`: Reports `code` and safe `message` (never includes raw URLs).
