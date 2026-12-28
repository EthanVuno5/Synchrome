import type {
  AudioDeviceInfo,
  AudioMixPreset,
  MasterOutputVolume,
  RemoteAudioPeerState,
  RemoteAudioSessionItem,
} from "./audio.js";

export const PROTOCOL_VERSION = 1 as const;
export const NATIVE_HOST_NAME = "com.tabbridge.host";

export type BrowserFamily = "chrome" | "brave" | "chromium";

export interface RedactedTab {
  tab_instance_id: string;
  window_local_id: number;
  hostname: string;
  url: string;
  title: string;
  is_pinned: boolean;
  last_updated_at: string;
}

export interface RemoteTabItem {
  tab_instance_id: string;
  source_instance_id: string;
  browser_family: BrowserFamily;
  profile_label: string;
  profile_color: string;
  window_local_id?: number;
  hostname: string;
  url: string;
  title: string;
  is_pinned: boolean;
  last_updated_at: string;
}

export interface HelloMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "hello";
  event_id: string;
  source_instance_id: string;
  browser_family: BrowserFamily;
  profile_label: string;
  profile_color: string;
  created_at: string;
}

export interface PingMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "ping";
  event_id: string;
  source_instance_id: string;
  created_at: string;
}

export interface SnapshotMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "snapshot";
  event_id: string;
  source_instance_id: string;
  sequence: number;
  created_at: string;
  tabs: RedactedTab[];
}

export interface PauseMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "pause";
  event_id: string;
  source_instance_id: string;
  paused: boolean;
  created_at: string;
}

export type DuplicatePolicy = "always_new" | "focus_existing" | "ask";
export type MirrorAction =
  | "pause"
  | "resume"
  | "unpair"
  | "tab_closed"
  | "focus_target"
  | "toggle_two_way"
  | "toggle_focus"
  | "toggle_sync_close";

export interface MirrorInfo {
  mirror_id: string;
  source_instance_id: string;
  source_tab_instance_id: string;
  source_profile_label: string;
  target_instance_id: string;
  target_tab_instance_id: string | null;
  target_profile_label: string;
  last_hostname: string;
  last_title: string;
  is_paused: boolean;
  is_two_way: boolean;
  focus_on_update: boolean;
  sync_close: boolean;
}

export interface BrowserMirrorInfo {
  rule_id: string;
  source_instance_id: string;
  source_profile_label: string;
  target_instance_id: string;
  target_profile_label: string;
  is_paused: boolean;
  is_two_way: boolean;
  focus_on_update: boolean;
  sync_close: boolean;
}

export interface ConnectedPeer {
  instance_id: string;
  browser_family: BrowserFamily;
  profile_label: string;
  profile_color: string;
}

export interface PendingDuplicateTransfer {
  id: string;
  source_browser_family: BrowserFamily;
  source_profile_label: string;
  hostname: string;
  url: string;
  title: string;
  existingTabId: number;
  existingWindowId: number;
}

export interface GetStateMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "get_state";
  event_id: string;
  source_instance_id: string;
  created_at: string;
}

export interface TransferRequestMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "transfer_request";
  event_id: string;
  source_instance_id: string;
  target_instance_id: string;
  created_at: string;
  tabs: RedactedTab[];
}

export interface MirrorStartMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "mirror_start";
  event_id: string;
  source_instance_id: string;
  target_instance_id: string;
  mirror_id: string;
  created_at: string;
  tab: RedactedTab;
}

export interface MirrorBindMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "mirror_bind";
  event_id: string;
  source_instance_id: string;
  mirror_id: string;
  target_tab_instance_id: string;
  created_at: string;
}

export interface MirrorUpdateMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "mirror_update";
  event_id: string;
  source_instance_id: string;
  mirror_id: string;
  sequence: number;
  force: boolean;
  created_at: string;
  tab: RedactedTab;
}

export interface MirrorControlMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "mirror_control";
  event_id: string;
  source_instance_id: string;
  mirror_id: string;
  action: MirrorAction;
  created_at: string;
}

export interface BrowserMirrorStartMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "browser_mirror_start";
  event_id: string;
  source_instance_id: string;
  target_instance_id: string;
  rule_id: string;
  created_at: string;
}

export interface BrowserMirrorControlMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "browser_mirror_control";
  event_id: string;
  source_instance_id: string;
  rule_id: string;
  action: "pause" | "resume" | "unpair" | "toggle_two_way" | "toggle_focus" | "toggle_sync_close";
  created_at: string;
}

export interface SettingsUpdateMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "settings_update";
  event_id: string;
  source_instance_id: string;
  excluded_domains: string[];
  show_full_url: boolean;
  duplicate_policy: DuplicatePolicy;
  created_at: string;
}

export type AudioControlCommand =
  | "set_sink"
  | "add_output"
  | "remove_output"
  | "set_delay"
  | "set_output_volume"
  | "set_volume"
  | "set_mute"
  | "set_eq"
  | "apply_preset"
  | "stop";

export interface AudioStateUpdateMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "audio_state_update";
  event_id: string;
  source_instance_id: string;
  devices: AudioDeviceInfo[];
  sessions: RemoteAudioSessionItem[];
  created_at: string;
}

export interface AudioControlMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "audio_control";
  event_id: string;
  source_instance_id: string;
  target_instance_id: string;
  tab_id: number;
  command: AudioControlCommand;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface AudioPrefsUpdateMessage {
  protocol_version: typeof PROTOCOL_VERSION;
  type: "audio_prefs_update";
  event_id: string;
  source_instance_id: string;
  mix_presets: AudioMixPreset[];
  master_volumes: Record<string, MasterOutputVolume>;
  created_at: string;
}

export type OutboundMessage =
  | HelloMessage
  | PingMessage
  | SnapshotMessage
  | PauseMessage
  | GetStateMessage
  | TransferRequestMessage
  | MirrorStartMessage
  | MirrorBindMessage
  | MirrorUpdateMessage
  | MirrorControlMessage
  | BrowserMirrorStartMessage
  | BrowserMirrorControlMessage
  | SettingsUpdateMessage
  | AudioStateUpdateMessage
  | AudioControlMessage
  | AudioPrefsUpdateMessage;

export interface InboundAckMessage {
  protocol_version: number;
  type: "ack" | "pong";
  event_id: string;
  host_pid: number;
  broker_pid: number;
  connected_instances: number;
  remote_tab_count: number;
}

export interface InboundRemoteStateMessage {
  protocol_version: number;
  type: "remote_state";
  event_id: string;
  host_pid: number;
  broker_pid: number;
  connected_instances: number;
  connected_peers: ConnectedPeer[];
  remote_tabs: RemoteTabItem[];
}

export interface InboundTransferDeliverMessage {
  protocol_version: number;
  type: "transfer_deliver";
  event_id: string;
  source_instance_id: string;
  source_browser_family: BrowserFamily;
  source_profile_label: string;
  target_window_number?: number | null;
  tabs: RedactedTab[];
}

export interface InboundMirrorDeliverMessage {
  protocol_version: number;
  type: "mirror_deliver";
  event_id: string;
  causation_id: string;
  mirror_id: string;
  mode: "open" | "update" | "close" | "focus";
  focus_on_update: boolean;
  source_instance_id: string;
  target_tab_instance_id: string | null;
  url: string;
  title: string;
}

export interface InboundMirrorStateMessage {
  protocol_version: number;
  type: "mirror_state";
  event_id: string;
  mirrors: MirrorInfo[];
  browser_mirrors?: BrowserMirrorInfo[];
}

export interface InboundSharedSettingsMessage {
  protocol_version: number;
  type: "shared_settings";
  event_id: string;
  excluded_domains: string[];
  show_full_url: boolean;
  duplicate_policy: DuplicatePolicy;
}

export interface InboundRemoteAudioStateMessage {
  protocol_version: number;
  type: "remote_audio_state";
  event_id: string;
  peers: RemoteAudioPeerState[];
}

export interface InboundAudioControlDeliverMessage {
  protocol_version: number;
  type: "audio_control_deliver";
  event_id: string;
  source_instance_id: string;
  tab_id: number;
  command: AudioControlCommand;
  payload: Record<string, unknown>;
}

export interface InboundSharedAudioPrefsMessage {
  protocol_version: number;
  type: "shared_audio_prefs";
  event_id: string;
  mix_presets: AudioMixPreset[];
  master_volumes: Record<string, MasterOutputVolume>;
}

export interface InboundErrorMessage {
  protocol_version: number;
  type: "error";
  code: string;
  message: string;
}

export type InboundMessage =
  | InboundAckMessage
  | InboundRemoteStateMessage
  | InboundTransferDeliverMessage
  | InboundMirrorDeliverMessage
  | InboundMirrorStateMessage
  | InboundSharedSettingsMessage
  | InboundRemoteAudioStateMessage
  | InboundAudioControlDeliverMessage
  | InboundSharedAudioPrefsMessage
  | InboundErrorMessage;

export interface LocalBridgeStatus {
  browserInstanceId: string;
  browserFamily: BrowserFamily;
  connected: boolean;
  paused: boolean;
  lastEventType: string;
  lastUpdatedAt: string;
  hostPid: number | null;
  brokerPid: number | null;
  connectedInstances: number;
  localEligibleTabCount: number;
  remoteTabCount: number;
  lastError: string | null;
}

export interface TabBridgeSettings {
  enabled: boolean;
  profileLabel: string;
  profileColor: string;
  excludedDomains: string[];
  showFullUrl: boolean;
  duplicatePolicy: DuplicatePolicy;
}

export const DEFAULT_SETTINGS: TabBridgeSettings = {
  enabled: true,
  profileLabel: "",
  profileColor: "",
  excludedDomains: [],
  showFullUrl: false,
  duplicatePolicy: "always_new",
};
