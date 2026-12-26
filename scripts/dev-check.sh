#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "==> Extension typecheck, build & unit tests"
(cd "${REPO_ROOT}/extension" && npm run typecheck && npm test)

echo "==> Python unit & integration tests"
(cd "${REPO_ROOT}" && python3 -m unittest discover -s native/tests -v)
