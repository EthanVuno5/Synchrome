#!/usr/bin/env bash
set -euo pipefail

APP_SUPPORT_DIR="${HOME}/Library/Application Support/TabBridge"
HOST_NAME="com.tabbridge.host"

CHROME_FILE="${HOME}/Library/Application Support/Google/Chrome/NativeMessagingHosts/${HOST_NAME}.json"
BRAVE_FILE="${HOME}/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/${HOST_NAME}.json"

for target_file in "${CHROME_FILE}" "${BRAVE_FILE}"; do
  if [[ -f "${target_file}" ]]; then
    rm -f "${target_file}"
    echo "Removed ${target_file}"
  else
    echo "Not present: ${target_file}"
  fi
done

rm -rf "${APP_SUPPORT_DIR}/native" "${APP_SUPPORT_DIR}/nm_host.sh"
echo "Removed native host runtime from ${APP_SUPPORT_DIR}"

if [[ "${1:-}" == "--purge-data" ]]; then
  rm -rf "${APP_SUPPORT_DIR}"
  echo "Purged all TabBridge data directory: ${APP_SUPPORT_DIR}"
fi
