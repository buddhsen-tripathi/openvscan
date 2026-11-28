#!/bin/sh
# Deploy the engine. Points USER_SANDBOX_IMAGE at the published image of this
# version of container/ (.github/workflows/sandbox-image.yml), which users'
# own Daytona accounts pull. Set SANDBOX_IMAGE_REPO to publish elsewhere, or
# to an empty string to leave the option off.
set -eu
cd "$(dirname "$0")/.."

repo=${SANDBOX_IMAGE_REPO-ghcr.io/buddhsen-tripathi/openvscan-sandbox}
image=""
if [ -n "$repo" ] && tree=$(git rev-parse HEAD:engine/container 2>/dev/null); then
  image="$repo:$(printf '%s' "$tree" | cut -c1-12)"
  if [ -n "$(git status --porcelain -- container)" ]; then
    echo "warning: container/ has uncommitted changes; users' Daytona accounts get the committed image" >&2
  fi
fi

if [ -n "$image" ]; then
  exec wrangler deploy --var "USER_SANDBOX_IMAGE:$image" "$@"
fi
exec wrangler deploy "$@"
