#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_SUPPORT_DIR="${HOME}/Library/Application Support/TabBridge"
INSTALL_NATIVE_DIR="${APP_SUPPORT_DIR}/native"
WRAPPER_PATH="${APP_SUPPORT_DIR}/nm_host.sh"
HOST_NAME="com.tabbridge.host"
EXTENSION_ID="febgngpapfbjfaeepadcfiigiigbeang"
PYTHON_BIN="$(command -v python3)"

if [[ -z "${PYTHON_BIN}" ]]; then
  echo "Error: python3 not found in PATH" >&2
  exit 1
fi

# Install native host code outside ~/Documents so macOS TCC does not block browser child processes.
mkdir -p "${APP_SUPPORT_DIR}"
chmod 700 "${APP_SUPPORT_DIR}"
rm -rf "${INSTALL_NATIVE_DIR}"
cp -R "${REPO_ROOT}/native" "${INSTALL_NATIVE_DIR}"
find "${INSTALL_NATIVE_DIR}" -name "__pycache__" -type d -exec rm -rf {} + 2>/dev/null || true

cat > "${WRAPPER_PATH}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export PYTHONPATH="${APP_SUPPORT_DIR}"
export TABBRIDGE_DATA_DIR="${APP_SUPPORT_DIR}/data"
exec "${PYTHON_BIN}" "${INSTALL_NATIVE_DIR}/host/nm_host.py"
EOF
chmod 755 "${WRAPPER_PATH}"

CHROME_DIR="${HOME}/Library/Application Support/Google/Chrome/NativeMessagingHosts"
BRAVE_DIR="${HOME}/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"

MANIFEST_JSON=$(cat <<EOF
{
  "name": "${HOST_NAME}",
  "description": "TabBridge local-only Native Messaging host",
  "path": "${WRAPPER_PATH}",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://${EXTENSION_ID}/"
  ]
}
EOF
)

for target_dir in "${CHROME_DIR}" "${BRAVE_DIR}"; do
  mkdir -p "${target_dir}"
  target_file="${target_dir}/${HOST_NAME}.json"
  printf '%s\n' "${MANIFEST_JSON}" > "${target_file}"
  chmod 644 "${target_file}"
  echo "Installed ${target_file}"
done
echo "Installed native host runtime in ${APP_SUPPORT_DIR}"
