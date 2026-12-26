#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "==> Extension typecheck & build"
(cd "${REPO_ROOT}/extension" && npm run typecheck && npm run build)

echo "==> Python unit & integration tests"
(cd "${REPO_ROOT}" && python3 -m unittest discover -s native/tests -v)
