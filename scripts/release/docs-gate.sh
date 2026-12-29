#!/usr/bin/env bash
# Every CHANGELOG entry newer than the last stable release names the documentation it changed:
#   - Text of the entry. <!-- docs: README.md docs/STORIES.md -->
#   - Text of the entry. <!-- docs: none, the fix restores the documented behaviour -->
# A named file must exist and differ from the last stable release. Needs the release tags (full clone).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
base=$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude '*-*' HEAD^) || { echo "docs gate: no earlier release tag; fetch the tags." >&2; exit 1; }
changed=$(git diff --name-only --diff-filter=d "$base" HEAD)
marker='<!-- docs: ([^>]+) -->'
status=0 count=0
fail() { echo "docs gate: $1"$'\n'"  $line" >&2; status=1; }
found=false
while IFS= read -r line; do
    case "$line" in
        "## [${base#v}]"*) found=true; break ;;
        "- "*) ;;
        *) continue ;;
    esac
    count=$((count + 1))
    if ! [[ "$line" =~ $marker ]]; then fail "no <!-- docs: ... --> on this entry:"; continue; fi
    docs=${BASH_REMATCH[1]}
    [[ "$docs" =~ ^none,\ .{10,} ]] && continue
    for file in $docs; do
        case "$file" in
            README.md|docs/*|examples/*|skills/*|landing/src/content/*|src/server/ui/public-site/*|src/lib/api/openapi.ts) ;;
            *) fail "$file is not documentation (or write \"none, <reason>\"):"; continue ;;
        esac
        grep -qxF -- "$file" <<< "$changed" || fail "$file has not changed since $base:"
    done
done < CHANGELOG.md
$found || { echo "docs gate: CHANGELOG.md has no section for $base." >&2; exit 1; }
[ "$status" -eq 0 ] && echo "docs gate: $count entries since $base, all documented."
exit "$status"
