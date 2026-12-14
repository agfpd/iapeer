#!/bin/bash
# Compare the published source and current candidate on separate PTYs.
set -euo pipefail
cd "$(dirname "$0")/.."
temp=$(mktemp -d /private/tmp/cxr-base-XXXXXXXX)
trap 'rm -rf -- "$temp"' EXIT
git archive 321bc9145de6d44ba0665bf4b584966cfd42e10d | tar xf - -C "$temp"
ln -s "$PWD/node_modules" "$temp/node_modules"
cp scripts/proof-codex-ready.ts "$temp/scripts/"
export IAPEER_TEST_SANDBOX=1
echo 'A: 0.4.176'
(cd "$temp" && bun scripts/proof-codex-ready.ts before)
echo 'B: candidate'
bun scripts/proof-codex-ready.ts after
