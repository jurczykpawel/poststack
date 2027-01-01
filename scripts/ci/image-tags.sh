#!/usr/bin/env bash
# Image tags for a release ref, as GITHUB_OUTPUT multiline blocks `web` and `worker`.
#   image-tags.sh <ref> <web-image> <worker-image> [<web2> <worker2>]
# A stable tag (v1.2.3) is also published as :latest. A pre-release tag (anything after a '-',
# e.g. v1.2.3-rc.1) only gets its own tag: it is meant for the TEST deploy, and :latest is what
# self-hosters pull.
set -euo pipefail

ref="${1:?ref required}" web="${2:?web image required}" worker="${3:?worker image required}"
[[ "$ref" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]] || { echo "not a release tag" >&2; exit 1; }

emit() {
  local name="$1" image
  shift
  echo "${name}<<TAGS"
  for image in "$@"; do
    echo "${image}:${ref}"
    [[ "$ref" == *-* ]] || echo "${image}:latest"
  done
  echo "TAGS"
}

[[ $# == 3 || $# == 5 ]] || exit 1
emit web "$web" "${@:4:1}"
emit worker "$worker" "${@:5:1}"
