#!/usr/bin/env bash
# Tests for open-items-gate.sh against a fake gh that serves canned JSON per endpoint.
# shellcheck disable=SC2034 # FAKE_* variables are exported (set -a) and read by the fake gh
set -euo pipefail
GATE="$(cd "$(dirname "$0")" && pwd)/open-items-gate.sh"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/bin"
cat > "$WORK/bin/gh" <<'GH'
#!/usr/bin/env bash
# Fake gh: `gh api --paginate <endpoint>`. FAKE_<KEY> = response body, FAKE_FAIL_<KEY> = stderr of a failure.
[ "$1 $2" = "api --paginate" ] || { echo "fake gh: unexpected call: $*" >&2; exit 9; }
case "$3" in
    */pulls\?*) key=PULLS ;;
    */issues\?*) key=ISSUES ;;
    */code-scanning/*) key=CODE ;;
    */dependabot/*) key=DEPENDABOT ;;
    */secret-scanning/*) key=SECRETS ;;
    */security-advisories\?*) key=ADVISORIES ;;
    *) echo "fake gh: unexpected endpoint: $3" >&2; exit 9 ;;
esac
echo "$key token=${GH_TOKEN:-}" >> "$FAKE_LOG"
fail="FAKE_FAIL_$key"
if [ -n "${!fail:-}" ]; then echo "${!fail}" >&2; exit 1; fi
body="FAKE_$key"
printf '%s\n' "${!body-[]}"
GH
chmod +x "$WORK/bin/gh"
export PATH="$WORK/bin:$PATH" FAKE_LOG="$WORK/gh.log" GATE_REPO=acme/app GH_TOKEN=default-token
unset GITHUB_ACTIONS GATE_DEFER_LABEL GATE_CRITICAL_LABELS GATE_DEFER_MAX_DAYS GATE_VERSION GITHUB_REF_TYPE GITHUB_REF_NAME
set -a # every FAKE_* assignment below must reach the fake gh

failures=0
fail() { echo "FAIL: $1"; sed 's/^/    /' "$WORK/out"; failures=$((failures + 1)); }
reset() {
    unset FAKE_PULLS FAKE_ISSUES FAKE_CODE FAKE_DEPENDABOT FAKE_SECRETS FAKE_ADVISORIES \
        FAKE_FAIL_PULLS FAKE_FAIL_ISSUES FAKE_FAIL_CODE FAKE_FAIL_DEPENDABOT FAKE_FAIL_SECRETS \
        FAKE_FAIL_ADVISORIES GITHUB_ACTIONS GATE_DEFER_LABEL GATE_CRITICAL_LABELS \
        GATE_DEFER_MAX_DAYS GATE_VERSION GITHUB_REF_TYPE GITHUB_REF_NAME
    : > "$FAKE_LOG"
}
run() { bash "$GATE" "$@" > "$WORK/out" 2>&1; }
# expect <name> <exit code> [text that must appear] -- runs the gate in release mode
expect() {
    local code=0
    run || code=$?
    [ "$code" = "$2" ] || { fail "$1: exit $code, expected $2"; return; }
    if [ -n "${3:-}" ] && ! grep -qF -- "$3" "$WORK/out"; then fail "$1: output lacks '$3'"; fi
}
days_ago() { jq -nr --argjson days "$1" 'now - $days * 86400 | floor | todate'; }
item() { # item <number> <title> <labels JSON array> [extra JSON fields] [created_at]
    printf '{"number":%s,"title":"%s","html_url":"https://github.com/acme/app/%s","created_at":"%s","labels":%s%s}' \
        "$1" "$2" "$1" "${5:-$(days_ago 1)}" "$(jq -c 'map({name: .})' <<< "$3")" "${4:-}"
}

reset; expect "nothing open" 0 "nothing open in acme/app"

reset; FAKE_PULLS="[$(item 7 'chore(deps): bump x' '["dependencies"]')]"
expect "open pull request" 1 "#7 chore(deps): bump x — https://github.com/acme/app/7"

reset; FAKE_ISSUES="[$(item 8 'Crash on save' '["enhancement"]')]"
expect "open issue" 1 "#8 Crash on save"

reset; FAKE_ISSUES="[$(item 9 'PR seen as issue' '[]' ',"pull_request":{}')]"
expect "pull requests are not counted again as issues" 0

reset; FAKE_DEPENDABOT='[{"number":3,"html_url":"https://github.com/acme/app/security/dependabot/3","security_advisory":{"severity":"high","summary":"ReDoS"},"dependency":{"package":{"ecosystem":"npm","name":"lodash"}}}]'
expect "open Dependabot alert" 1 "#3 high npm/lodash: ReDoS"

reset; FAKE_SECRETS='[{"number":4,"secret":"sk_live_do_not_print","secret_type_display_name":"Stripe API Key","html_url":"https://github.com/acme/app/security/secret-scanning/4"}]'
expect "open secret scanning alert" 1 "#4 Stripe API Key"
grep -q sk_live_do_not_print "$WORK/out" && fail "secret value printed"

reset; FAKE_CODE='[{"number":5,"rule":{"id":"js/xss","severity":"error","description":"XSS"},"html_url":"https://github.com/acme/app/security/code-scanning/5"}]'
expect "open code scanning alert" 1 "#5 error XSS"

reset; FAKE_ADVISORIES='[{"ghsa_id":"GHSA-aaaa","state":"draft","summary":"Token leak","html_url":"u1"},{"ghsa_id":"GHSA-bbbb","state":"published","summary":"Old","html_url":"u2"}]'
expect "draft security advisory" 1 "GHSA-aaaa [draft] Token leak"
grep -q GHSA-bbbb "$WORK/out" && fail "published advisory listed"

reset; FAKE_ADVISORIES='[{"ghsa_id":"GHSA-cccc","state":"triage","summary":"Report","html_url":"u"}]'
expect "advisory in triage" 1 "GHSA-cccc [triage] Report"

reset; FAKE_FAIL_CODE='gh: no analysis found (HTTP 404)'
expect "code scanning without analysis counts as nothing open" 0

reset; FAKE_FAIL_CODE='gh: Advanced Security must be enabled for this repository to use code scanning. (HTTP 403)'
expect "other code scanning error fails closed" 1 "could not read Open code scanning alerts"

reset; FAKE_FAIL_PULLS='gh: Bad credentials (HTTP 401)'
expect "API error fails closed" 1 "could not read Open pull requests"

reset; FAKE_PULLS='not json'
expect "unexpected response fails closed" 1 "unexpected response for Open pull requests"

for source in PULLS ISSUES CODE DEPENDABOT SECRETS ADVISORIES; do
    reset; declare "FAKE_$source="
    expect "empty $source response fails closed" 1 "unexpected response for"
    reset; declare "FAKE_$source={}"
    expect "non-array $source response fails closed" 1 "unexpected response for"
done

reset; FAKE_PULLS='[]
{}'
expect "non-array later page fails closed" 1 "unexpected response for Open pull requests"

reset; FAKE_PULLS="[$(item 1 'first page' '[]')]
[$(item 2 'second page' '[]')]"
expect "every page is checked" 1 "#2 second page"

# GitHub Actions: GITHUB_TOKEN only; secret scanning and advisories are skipped out loud
reset; export GITHUB_ACTIONS=true
expect "Actions with nothing open in (a)(b)(c)(e)" 0 "not checked in GitHub Actions (GITHUB_TOKEN cannot read them); checked locally at cycle start"
[ "$(grep -cE '^(PULLS|ISSUES|CODE|DEPENDABOT) token=default-token' "$FAKE_LOG")" = 4 ] || fail "Actions did not read (a)(b)(c)(e) with GH_TOKEN"
grep -qE '^(SECRETS|ADVISORIES)' "$FAKE_LOG" && fail "Actions read secret scanning or advisories"
reset; export GITHUB_ACTIONS=true
FAKE_SECRETS='[{"number":4,"secret_type_display_name":"Stripe API Key","html_url":"u"}]'
FAKE_ADVISORIES='[{"ghsa_id":"GHSA-dddd","state":"draft","summary":"x","html_url":"u"}]'
expect "Actions never reads (d)(f), even when they have items" 0
reset; export GITHUB_ACTIONS=true
FAKE_DEPENDABOT='[{"number":3,"html_url":"u","security_advisory":{"severity":"high","summary":"ReDoS"},"dependency":{"package":{"ecosystem":"npm","name":"lodash"}}}]'
expect "Actions blocks on a Dependabot alert" 1 "#3 high npm/lodash: ReDoS"
reset; export GITHUB_ACTIONS=true
FAKE_FAIL_DEPENDABOT='gh: Resource not accessible by integration (HTTP 403)'
expect "Actions: 403 on Dependabot alerts fails closed" 1 "GITHUB_TOKEN cannot read Dependabot alerts here — tell the coordinator"
grep -qF "::error::" "$WORK/out" || fail "Actions failure lacks the ::error:: annotation"
reset; FAKE_FAIL_DEPENDABOT='gh: Resource not accessible (HTTP 403)'
expect "locally: 403 on Dependabot alerts fails closed" 1 "could not read Open Dependabot alerts"
grep -qF "tell the coordinator" "$WORK/out" && fail "Actions hint shown locally"
reset; export GITHUB_ACTIONS=true; FAKE_FAIL_DEPENDABOT='gh: Server Error (HTTP 500)'
expect "Actions: other Dependabot error fails closed" 1 "could not read Open Dependabot alerts"
grep -qF "tell the coordinator" "$WORK/out" && fail "403 hint shown for another error"

reset; expect "locally gh's own login reads security sources" 0
[ "$(grep -cE '^(DEPENDABOT|SECRETS|ADVISORIES)' "$FAKE_LOG")" = 3 ] || fail "security sources skipped locally"
grep -qF "not checked in GitHub Actions" "$WORK/out" && fail "skip note printed locally"

# Deferral label
reset; FAKE_PULLS="[$(item 10 'Bump tool image' '["dependencies","deferred-next-release"]')]"
expect "deferred non-critical pull request does not block" 0 "#10 Bump tool image"
grep -qF "Waiting for a later release" "$WORK/out" || fail "deferred item not reported"

reset; FAKE_ISSUES="[$(item 11 'Login broken' '["bug","deferred-next-release"]')]"
expect "deferral label on a bug blocks" 1 "deferred-next-release is not allowed on bug items"

reset; FAKE_PULLS="[$(item 12 'Fix auth bypass' '["security","deferred-next-release"]')]"
expect "deferral label on a security item blocks" 1 "is not allowed on security items"

reset; FAKE_ISSUES="[$(item 13 'No labels' '[]')]"
expect "item without labels blocks" 1 "#13 No labels"

reset; export GATE_DEFER_LABEL=later
FAKE_ISSUES="[$(item 14 'Docs typo' '["later"]')]"
expect "deferral label name comes from the environment" 0
FAKE_ISSUES="[$(item 14 'Docs typo' '["deferred-next-release"]')]"
expect "default deferral label not honoured when renamed" 1 "#14 Docs typo"

reset; export GATE_CRITICAL_LABELS="type: bug, regression"
FAKE_ISSUES="[$(item 15 'Regressed' '["regression","deferred-next-release"]')]"
expect "critical labels come from the environment" 1 "not allowed on regression items"

# Label spelling and issue types
reset; FAKE_ISSUES="[$(item 17 'Capitalised' '["Bug","deferred-next-release"]')]"
expect "critical label matches regardless of case" 1 "is not allowed on bug items"
reset; FAKE_PULLS="[$(item 18 'Capitalised' '["Security","Deferred-Next-Release"]')]"
expect "critical and deferral labels match regardless of case" 1 "is not allowed on security items"
reset; FAKE_ISSUES="[$(item 19 'Typo' '["Deferred-Next-Release"]')]"
expect "deferral label matches regardless of case" 0 "#19 Typo"
reset; export GATE_CRITICAL_LABELS="Regression"
FAKE_ISSUES="[$(item 20 'Regressed' '["regression","deferred-next-release"]')]"
expect "configured critical labels match regardless of case" 1 "not allowed on regression items"

reset; FAKE_ISSUES="[$(item 21 'Typed' '["deferred-next-release"]' ',"type":{"name":"Bug"}')]"
expect "issue type Bug cannot be deferred" 1 "is not allowed on bug items"
reset; FAKE_ISSUES="[$(item 22 'Chore' '["deferred-next-release"]' ',"type":{"name":"Task"}')]"
expect "non-critical issue type can be deferred" 0 "#22 Chore"
reset; FAKE_ISSUES="[$(item 23 'Untyped' '["deferred-next-release"]' ',"type":null')]"
expect "issue without a type can be deferred" 0 "#23 Untyped"

# Deferral expiry
reset; FAKE_PULLS="[$(item 24 'Old bump' '["deferred-next-release"]' '' 2025-03-01T00:00:00Z)]"
expect "old deferred item blocks" 1 "#24 Old bump — https://github.com/acme/app/24 (deferral expired: open for more than 30 days)"
reset; FAKE_ISSUES="[$(item 25 'Recent' '["deferred-next-release"]' '' "$(days_ago 29)")]"
expect "deferred item within the limit passes" 0 "#25 Recent"
reset; FAKE_ISSUES="[$(item 26 'Just over' '["deferred-next-release"]' '' "$(days_ago 31)")]"
expect "deferred item past the limit blocks" 1 "deferral expired"
reset; export GATE_DEFER_MAX_DAYS=60
FAKE_ISSUES="[$(item 27 'Longer limit' '["deferred-next-release"]' '' "$(days_ago 31)")]"
expect "deferral limit comes from the environment" 0
reset; export GATE_DEFER_MAX_DAYS=soon
expect "invalid deferral limit fails closed" 1 "GATE_DEFER_MAX_DAYS must be a whole number"
reset; FAKE_ISSUES='[{"number":28,"title":"Undated","html_url":"u","labels":[{"name":"deferred-next-release"}]}]'
expect "deferred item without a creation date fails closed" 1 "unexpected response for Open issues"

# Version milestones
planned() { item "$1" "$2" "$3" ",\"milestone\":{\"title\":\"$4\"}${6:-}" "${5:-$(days_ago 1)}"; }
reset; export GATE_VERSION=v0.9.0
FAKE_ISSUES="[$(planned 30 'Later feature' '["enhancement"]' v0.10.0 "$(days_ago 400)")]"
FAKE_PULLS="[$(planned 31 'Later work' '[]' v1.0.0)]"
expect "later milestone waits without a label or a time limit" 0 "#30 Later feature — https://github.com/acme/app/30 (planned for v0.10.0)"
grep -qF "#31 Later work" "$WORK/out" || fail "later pull request not reported"
for milestone in v0.10.0 v0.9.9 0.10.0; do
    reset; export GATE_VERSION=v0.10.0
    FAKE_ISSUES="[$(planned 32 'Planned now' '["deferred-next-release"]' "$milestone")]"
    expect "milestone $milestone blocks v0.10.0 despite the deferral label" 1 "#32 Planned now — https://github.com/acme/app/32 (planned for $milestone)"
done
reset; export GATE_VERSION=v0.9.0
FAKE_ISSUES="[$(planned 33 'Broken' '["Bug","deferred-next-release"]' v0.10.0)]"
expect "a bug cannot wait for a later milestone" 1 "bug items cannot wait for v0.10.0"
FAKE_ISSUES="[$(planned 34 'Typed' '[]' v0.10.0 '' ',"type":{"name":"Bug"}')]"
expect "issue type Bug cannot wait for a later milestone" 1 "bug items cannot wait for v0.10.0"
FAKE_ISSUES='[]'; FAKE_PULLS="[$(planned 35 'Hole' '["security"]' v0.10.0)]"
expect "a security item cannot wait for a later milestone" 1 "security items cannot wait for v0.10.0"
reset; FAKE_ISSUES="[$(planned 36 'Planned' '["deferred-next-release"]' v0.10.0)]"
expect "unknown released version blocks milestone items" 1 "set GATE_VERSION"
reset; export GITHUB_ACTIONS=true GITHUB_REF_TYPE=tag GITHUB_REF_NAME=v0.9.0
FAKE_ISSUES="[$(planned 37 'Later' '[]' v0.10.0)]"
expect "Actions takes the version from the pushed tag" 0 "#37 Later"
GITHUB_REF_NAME=v0.10.0
expect "Actions blocks the planned version" 1 "#37 Later"
reset; export GITHUB_REF_TYPE=branch GITHUB_REF_NAME=main
FAKE_ISSUES="[$(planned 38 'Later' '[]' v0.10.0)]"
expect "a branch name is not a version" 1 "set GATE_VERSION"
reset; export GATE_VERSION=next
expect "invalid released version fails closed" 1 "must look like v1.2.3"
reset; export GATE_VERSION=v0.9.0
FAKE_ISSUES="[$(planned 39 'Someday' '[]' Backlog)]"
expect "a milestone that is not a version changes nothing" 1 "#39 Someday"
FAKE_ISSUES="[$(planned 39 'Someday' '["deferred-next-release"]' Backlog)]"
expect "the deferral label still works with such a milestone" 0 "#39 Someday"
reset; export GATE_VERSION=v0.9.0
FAKE_ISSUES="[$(item 40 'No milestone' '[]' ',"milestone":null')]"
expect "null milestone blocks as before" 1 "#40 No milestone"

# Modes
reset; FAKE_PULLS="[$(item 16 'Open work' '[]')]"
code=0; run start || code=$?
if [ "$code" != 1 ] || ! grep -qF "Release cycle cannot start" "$WORK/out"; then fail "start mode does not block with its own message"; fi
reset; run start || fail "start mode with nothing open"
reset; code=0; run deploy || code=$?
[ "$code" = 2 ] || fail "unknown mode accepted"

if [ "$failures" -ne 0 ]; then echo "$failures failure(s)"; exit 1; fi
echo "ok open-items-gate"
