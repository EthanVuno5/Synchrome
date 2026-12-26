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

export type OutboundMessage =
  | HelloMessage
  | PingMessage
  | SnapshotMessage
  | PauseMessage
  | GetStateMessage
  | TransferRequestMessage;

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
  tabs: RedactedTab[];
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
