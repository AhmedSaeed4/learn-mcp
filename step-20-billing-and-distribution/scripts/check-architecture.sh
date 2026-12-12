#!/usr/bin/env bash
# Search TypeScript source via its AST. Computed imports, complex schema
# factories and runtime authority need runtime proofs. See the authenticated
# isolation, token scopes, confirmations and config checks under test/.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
node scripts/check-architecture.mjs
