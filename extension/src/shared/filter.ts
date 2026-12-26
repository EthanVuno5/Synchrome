import type { RedactedTab } from "./protocol.js";

const ALLOWED_SCHEMES = new Set(["http:", "https:"]);
const SENSITIVE_PARAM_KEYS = new Set([
  "token",
  "access_token",
  "id_token",
  "refresh_token",
  "code",
  "state",
  "session",
  "session_id",
  "sid",
  "auth",
  "key",
  "api_key",
  "apikey",
  "secret",
  "password",
  "passwd",
  "sig",
  "signature",
  "jwt",
]);

const SENSITIVE_PATH_HINTS = [
  "/oauth",
  "/callback",
  "/auth/",
  "/reset-password",
  "/password-reset",
  "/magic-link",
];

const MAX_URL_LENGTH = 2048;
const MAX_TITLE_LENGTH = 256;

export function isDomainExcluded(hostname: string, excludedDomains: string[]): boolean {
  const host = hostname.toLowerCase();
  for (const rawDomain of excludedDomains) {
    const domain = rawDomain.trim().toLowerCase().replace(/^\.+/, "");
    if (!domain) continue;
    if (host === domain || host.endsWith(`.${domain}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Filter and redact a browser tab before it leaves the extension.
 * Returns null if the tab is incognito, excluded, internal, or otherwise disallowed.
 */
export function filterAndRedactTab(
  tab: chrome.tabs.Tab,
  tabInstanceId: string,
  excludedDomains: string[] = []
): RedactedTab | null {
  if (tab.incognito) {
    return null;
  }
  const rawUrl = tab.url ?? tab.pendingUrl;
  if (!rawUrl || rawUrl.length > MAX_URL_LENGTH) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    return null;
  }

  if (isDomainExcluded(parsed.hostname, excludedDomains)) {
    return null;
  }

  const lowerPath = parsed.pathname.toLowerCase();
  if (SENSITIVE_PATH_HINTS.some((hint) => lowerPath.includes(hint))) {
    return null;
  }

  // Strip embedded credentials if present
  parsed.username = "";
  parsed.password = "";

  // Redact sensitive query parameters rather than leaking tokens
  const params = parsed.searchParams;
  for (const key of Array.from(params.keys())) {
    if (SENSITIVE_PARAM_KEYS.has(key.toLowerCase())) {
      params.set(key, "[REDACTED]");
    }
  }

  const redactedUrl = parsed.toString().slice(0, MAX_URL_LENGTH);
  const title = (tab.title ?? parsed.hostname).trim().slice(0, MAX_TITLE_LENGTH);

  return {
    tab_instance_id: tabInstanceId,
    window_local_id: tab.windowId,
    hostname: parsed.hostname,
    url: redactedUrl,
    title,
    is_pinned: Boolean(tab.pinned),
    last_updated_at: new Date().toISOString(),
  };
}
