#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} == --bounded ]]; then
  root=$2
  group=$3
  [[ $(cut -d: -f3 /proc/self/cgroup) == "/${group##*/}" ]]
  export PLAYWRIGHT_BROWSERS_PATH="$RUNNER_TEMP/measurement-chromium"
  python3 -I -B .github/curated-release/prepare.py build "$root/workspace" "$RUNNER_TEMP" "$root/pins.json"

  python3 -m http.server 8876 --bind 127.0.0.1 --directory "$root/workspace/site" >"$root/http.log" 2>&1 &
  server=$!
  trap 'kill "$server" 2>/dev/null || true' EXIT
  base=http://127.0.0.1:8876
  for attempt in {1..20}; do
    if curl --disable -fsS -o /dev/null "$base/"; then break; fi
    sleep 0.25
  done
  timeout --kill-after=1s 90s node .github/curated-release/browser.mjs "$base" yetone/magpie \
    "$root/workspace/magpie-navigation.json"
  timeout --kill-after=1s 90s node .github/curated-release/browser.mjs "$base" pingdotgg/t3code \
    "$root/workspace/t3code-navigation.json"
  exit
fi

if [[ ${1:-} == --private ]]; then
  [[ $# == 2 && ${GITHUB_ACTIONS:-} != true ]]
  root=$(realpath -e -- "$2")
  [[ -d $root && $(stat -c '%a:%u' -- "$root") == "700:$(id -u)" ]]
  [[ $RUNNER_TEMP == /* && -d $RUNNER_TEMP/curated-assets ]]
  cd "$(dirname -- "${BASH_SOURCE[0]}")/../.."
  job=private-$$
else
  [[ $# == 1 && ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
  [[ ${GITHUB_EVENT_NAME:-} == push && ${GITHUB_REF:-} == refs/heads/t3/prepare-tests-included-v1-publish ]]
  [[ ${GITHUB_REPOSITORY:-} == onsager-ai/tolmap &&
     ${GITHUB_WORKFLOW_REF:-} == "onsager-ai/tolmap/.github/workflows/curated-release.yml@$GITHUB_REF" ]]
  root=$1
  cd "$GITHUB_WORKSPACE"
  job=${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}
fi
cgroot=/sys/fs/cgroup
[[ $(stat -fc '%T' "$cgroot") == cgroup2fs ]]
group="$cgroot/tolmap-release-$job"
sudo tee "$cgroot/cgroup.subtree_control" <<<'+cpu +memory' >/dev/null
sudo mkdir "$group"
cleanup() {
  sudo tee "$group/cgroup.kill" <<<1 >/dev/null
  for attempt in {1..10}; do
    if sudo rmdir "$group" 2>/dev/null; then break; fi
    sleep 0.1
  done
}
trap cleanup EXIT
# The 598-second deadline and one-second kill window leave CPU quota margin.
sudo tee "$group/cpu.max" <<<'100000 100000' >/dev/null
sudo tee "$group/memory.max" <<<2147483648 >/dev/null
sudo tee "$group/memory.swap.max" <<<0 >/dev/null
sudo tee "$group/memory.oom.group" <<<1 >/dev/null
result=0
start=$SECONDS
timeout --kill-after=1s 598s sudo --preserve-env=RUNNER_TEMP bash -ceu '
  printf "%s\n" "$$" >"$1/cgroup.procs"
  exec setpriv --reuid "$2" --regid "$3" --init-groups env HOME="$4" PATH="$6" \
    bash .github/curated-release/run.sh --bounded "$5" "$1"
' bounded "$group" "$(id -u)" "$(id -g)" "$HOME" "$root" "$PATH" || result=$?
sudo tee "$group/cgroup.kill" <<<1 >/dev/null
printf 'aggregate wall seconds=%d exit=%d\n' "$((SECONDS - start))" "$result"
cat "$group/cpu.stat"
printf 'aggregate charged memory peak bytes='
cat "$group/memory.peak"
cat "$group/memory.events"
exit "$result"
