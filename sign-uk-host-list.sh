#!/usr/bin/env bash
# Sign the UK host list and hand it to the node developer, in one step (sdk-core 1.39.38).
#
#   bash sign-uk-host-list.sh                      on your own machine, from the SDK folder
#   bash sign-uk-host-list.sh --show               the same, showing the password as you type it
#   bash sign-uk-host-list.sh /path/to/fabstir-llm-node    if the node folder is not beside the SDK folder
#   bash sign-uk-host-list.sh --new-key            make a NEW signing key (the old keystore is kept aside, not deleted)
#
# Once, beforehand: put your keystore file in this folder's temp/ as uk-signer-keystore.json. It stays encrypted with
# your password, and temp/ is never committed.
#
# What it does: asks for the keystore password; signs temp/uk-hosts.json inside the SDK dev container (the tool checks
# every host on-chain and refuses anything the SDK would refuse); copies the signed file, which is public, to the node
# folder, where the node developer's upload script picks it up.
set -euo pipefail

SHOW=""
if [ "${1:-}" = "--show" ]; then SHOW="--show-password"; shift; fi
SDK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_DIR="${1:-$SDK_DIR/../fabstir-llm-node}"
CONTAINER="${SDK_CONTAINER:-fabstir-llm-marketplace-sdk-dev}"
KEYSTORE="$SDK_DIR/temp/uk-signer-keystore.json"
HOSTS="$SDK_DIR/temp/uk-hosts.json"
SIGNED="$SDK_DIR/temp/uk.json"
HANDOVER="$NODE_DIR/temp/ukh1/region-hosts"

stop() { echo "Stopped: $1" >&2; exit 1; }

if [ "${1:-}" = "--new-key" ]; then
  [ -t 0 ] || stop "run this in a terminal: it asks you to choose a password"
  if [ -f "$KEYSTORE" ]; then
    KEPT="$SDK_DIR/temp/uk-signer-keystore.old-$(date +%Y%m%d-%H%M%S).json"
    mv "$KEYSTORE" "$KEPT"
    echo "The old keystore is kept as $KEPT"
  fi
  echo "Choose a password. It is shown as you type, so you can see exactly what is saved."
  docker exec -it "$CONTAINER" node /workspace/packages/sdk-core/scripts/sign-region-hosts.mjs new-key \
    /workspace/temp/uk-signer-keystore.json --show-password || stop "no key was made (the reason is on the line above)"
  [ -s "$KEYSTORE" ] || stop "the tool reported success but $KEYSTORE is not there"
  echo
  echo "Next: in .env.test, replace the REGION_HOST_LIST_SIGNER_UK line with the one printed above."
  echo "Then tell Claude 'new key', and wait for the rebuild before signing."
  exit 0
fi

[ -f "$KEYSTORE" ] || stop "put your keystore file at $KEYSTORE first"
[ -f "$HOSTS" ] || stop "$HOSTS is missing (the hosts to sign)"
[ -d "$HANDOVER" ] || stop "cannot find $HANDOVER. Give the node folder: bash sign-uk-host-list.sh /path/to/fabstir-llm-node"
[ -t 0 ] || stop "run this in a terminal: it asks for your keystore password"

rm -f "$SIGNED"
docker exec -it "$CONTAINER" node /workspace/packages/sdk-core/scripts/sign-region-hosts.mjs sign \
  /workspace/temp/uk-hosts.json --keystore /workspace/temp/uk-signer-keystore.json --out /workspace/temp/uk.json $SHOW \
  || stop "the list was not signed (the reason is on the line above)"
[ -s "$SIGNED" ] || stop "the tool reported success but $SIGNED is not there"

cp "$SIGNED" "$HANDOVER/uk.json"
cmp -s "$SIGNED" "$HANDOVER/uk.json" || stop "the copy in $HANDOVER differs from the signed file"

echo
echo "Done. The signed list is at $HANDOVER/uk.json"
echo "Now tell the node developer: uploaded"
