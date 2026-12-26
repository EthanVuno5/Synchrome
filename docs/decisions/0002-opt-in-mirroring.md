# ADR 0002: Opt-In One-Way Selected-Tab Mirroring (Milestone 3)

- **Status:** Accepted (Milestone 3)
- **Date:** 2026-12-27

## Context

Milestone 3 introduces live tab mirroring while preserving TabBridge's safety invariants: no surprise tab creation, no automatic tab closure, and zero mirror loops.

## Decision

1. **One-Way Selected-Tab Semantics Only:**
   - Mirroring is strictly opt-in per tab and strictly one-way (`source_instance_id` → `target_instance_id`).
   - Unrestricted two-way or all-tab mirroring remains disabled until conflict resolution is separately specified.
2. **Explicit Source/Destination Mapping & Ownership:**
   - Each mirror has a `mirror_id` persisted in SQLite (`mirrors` table) with `source_instance_id`, `source_tab_instance_id`, `target_instance_id`, and `target_tab_instance_id`.
   - Only the registered `source_instance_id` may emit `mirror_update` for that `mirror_id`. Updates from any other instance are rejected.
3. **Loop Prevention & Ordering:**
   - Every `mirror_start` and `mirror_update` carries a unique `event_id` (deduplicated in `seen_events` and in the target extension) and a monotonic `sequence` per mirror.
   - `mirror_deliver` includes `causation_id = event_id`. Because updates are one-way and target tabs are not registered as mirror sources, target navigations cannot bounce back to the source.
4. **No Automatic Tab Closure:**
   - Closing the source tab or target tab never automatically closes the paired tab.
   - Users can **Pause**, **Resume**, or **Unpair** any mirror at any time. Stopping/unpairing stops all subsequent updates immediately.
5. **Privacy Filtering:**
   - Every navigation URL on a mirrored source tab must pass both extension-side `filterAndRedactTab()` and core-side `validate_tab_url()`. Excluded or sensitive URLs are never forwarded.
