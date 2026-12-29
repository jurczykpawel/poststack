#!/usr/bin/env bash
# Runs docs-gate.sh against small throwaway repositories.
set -euo pipefail
gate="$(cd "$(dirname "$0")" && pwd)/docs-gate.sh"
dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT
cd "$dir"
git init -q
git config user.email test@example.com; git config user.name test; git config commit.gpgsign false; git config tag.gpgsign false
mkdir docs; echo old > README.md; echo old > docs/A.md; echo old > code.ts
log() { printf '# Changelog\n\n## [Unreleased]\n\n%s\n## [1.0.0]\n\n- Old entry without a marker\n' "$1" > CHANGELOG.md; }
log ''; git add .; git commit -qm one; git tag v1.0.0
echo new > README.md; echo new > code.ts; git commit -qam two; git tag v1.1.0-rc.1

expect() { # expect <pass|fail> <text in the output> <entries>
    log "$3"; git add .; git commit -qm entry --allow-empty
    local result=pass out
    out=$(bash "$gate" 2>&1) || result=fail
    [ "$result" = "$1" ] && [[ "$out" == *"$2"* ]] || { echo "FAIL: wanted $1 with '$2', got $result: $out"; exit 1; }
}
expect pass '0 entries since v1.0.0' ''
expect pass '2 entries' $'- One <!-- docs: README.md -->\n- Two <!-- docs: none, only the spacing changed -->\n'
expect fail 'no <!-- docs' $'- One <!-- docs: README.md -->\n- Two\n'
expect fail 'docs/A.md has not changed' $'- One <!-- docs: README.md docs/A.md -->\n'
expect fail 'docs/B.md has not changed' $'- One <!-- docs: docs/B.md -->\n'
expect fail 'code.ts is not documentation' $'- One <!-- docs: code.ts -->\n'
expect fail 'is not documentation' $'- One <!-- docs: none -->\n'
# The released commit itself is compared with the release before it.
expect fail 'no <!-- docs' $'## [1.1.0]\n\n- New\n'
git tag v1.1.0; ! bash "$gate" 2>/dev/null || { echo "FAIL: tagged commit"; exit 1; }
echo "docs gate tests: ok"
