#!/usr/bin/env bash
set -euo pipefail

load() {
  printf '%s load: ' "$1"
  cat /proc/loadavg
}

in_cgroup() {
  local target=$1
  shift
  sudo bash -ceu '
    printf "%s\n" "$$" >"$1/cgroup.procs"
    exec setpriv --reuid "$2" --regid "$3" --init-groups env HOME="$4" "${@:5}"
  ' bounded "$target" "$(id -u)" "$(id -g)" "$HOME" "$@"
}

measure() {
  local name=$1 work="$root/$1" result=0 start=$SECONDS server
  mkdir -m 700 "$work" || return 1
  load "$name before"
  in_cgroup "$cg/$name" /usr/bin/time -o "$work/total.time" \
    -f 'archive-to-preview wall_s=%e user_s=%U sys_s=%S largest_rss_KiB=%M exit=%x' \
    /usr/bin/python3 -I -B .github/measurement/measure.py "$name" "$work" "$runner" "$cg/$name" || result=$?
  sudo tee "$cg/$name/cgroup.kill" <<<1 >/dev/null || return 1
  rm -rf -- "$work/objects.git" "$work/source" "$work/objects" || return 1
  if [[ $result == 0 ]]; then
    echo 'loopback browser at 390 and 1280 px' >"$work/phase"
    /usr/bin/python3 -m http.server 8876 --bind 127.0.0.1 --directory "$work/site" >/dev/null 2>&1 &
    server=$!
    for attempt in {1..20}; do
      if curl --disable -fsS -o /dev/null http://127.0.0.1:8876/ 2>/dev/null; then break; fi
      sleep 0.25
    done
    if kill -0 "$server" 2>/dev/null; then
      /usr/bin/time -o "$work/browser.time" \
        -f 'browser wall_s=%e user_s=%U sys_s=%S largest_rss_KiB=%M exit=%x' \
        timeout --kill-after=1s 90s "$node" .github/measurement/browser.mjs \
        http://127.0.0.1:8876 "$(cat "$work/slug")" "$work/navigation.json" || result=$?
      kill "$server"
      wait "$server" 2>/dev/null || true
    else
      echo 'Loopback server exited before the browser could run.'
      result=1
    fi
    rm -f -- "$work/navigation.json"
    if [[ $result == 0 ]]; then echo 'browser complete' >"$work/phase"; fi
  fi
  rm -rf -- "$work/site" || return 1
  printf '%s wall_s_resolution_1s=%d exit=%d\n' "$name" "$((SECONDS - start))" "$result"
  load "$name after"
  return "$result"
}

if [[ ${1:-} == --bounded ]]; then
  root=$2 cg=$3 runner=$4 node=$5
  export PLAYWRIGHT_BROWSERS_PATH="$runner/measurement-chromium"
  [[ $(cut -d: -f3 /proc/self/cgroup) == "/${cg##*/}/driver" ]]
  mkdir -m 700 "$root/probe"
  /usr/bin/python3 -I -B .github/measurement/measure.py --probe "$root/probe" "$runner" "$cg/driver"
  magpie=0 t3code=0
  measure magpie || magpie=$?
  measure t3code || t3code=$?
  printf 'Measurement exit codes: magpie=%s t3code=%s\n' "$magpie" "$t3code"
  [[ $magpie == 0 && $t3code == 0 ]]
  exit
fi

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
[[ ${GITHUB_EVENT_NAME:-} == push && ${GITHUB_REF_TYPE:-} == branch ]]
[[ ${GITHUB_REF:-} == refs/heads/t3/pipeline-instrumentation-measurement && ${GITHUB_RUN_ATTEMPT:-} == 1 ]]
# The workflow's push filter is the branch allowlist. Require that exact
# workflow on the event ref, so this driver cannot be reused by other jobs.
[[ ${GITHUB_REPOSITORY:-} == onsager-ai/tolmap &&
   ${GITHUB_WORKFLOW_REF:-} == "onsager-ai/tolmap/.github/workflows/public-map-measurement.yml@$GITHUB_REF" ]]
cd "$GITHUB_WORKSPACE"
cgroot=/sys/fs/cgroup
[[ $(stat -fc '%T' "$cgroot") == cgroup2fs ]]
root=$(mktemp -d "$RUNNER_TEMP/map-measurement.XXXXXX")
cg="$cgroot/tolmap-measure-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
cleanup() {
  if [[ -d $cg ]]; then
    sudo tee "$cg/cgroup.kill" <<<1 >/dev/null
    for attempt in {1..10}; do
      for group in driver magpie t3code; do
        if [[ -d $cg/$group ]]; then sudo rmdir "$cg/$group" 2>/dev/null || true; fi
      done
      if sudo rmdir "$cg" 2>/dev/null; then break; fi
      sleep 0.1
    done
  fi
  rm -rf -- "$root"
}
trap cleanup EXIT
lscpu | sed -n '1,24p'
uname -sr
printf 'runner image=%s version=%s\n' "${ImageOS:-unknown}" "${ImageVersion:-unknown}"
head -5 /proc/meminfo
sudo tee "$cgroot/cgroup.subtree_control" <<<'+cpu +memory' >/dev/null
sudo mkdir "$cg"
sudo test -w "$cg/cgroup.kill"
# One CPU total for all cases, including browser and acquisition. The
# 598 s deadline, 1 s kill window and 100 ms quota period leave CPU margin.
sudo tee "$cg/cpu.max" <<<'100000 100000' >/dev/null
sudo tee "$cg/memory.max" <<<2147483648 >/dev/null
sudo tee "$cg/memory.swap.max" <<<0 >/dev/null
sudo tee "$cg/memory.oom.group" <<<1 >/dev/null
sudo tee "$cg/cgroup.subtree_control" <<<'+cpu +memory' >/dev/null
sudo mkdir "$cg/driver" "$cg/magpie" "$cg/t3code"
load 'measurement before'
start=$SECONDS
result=0
timeout --kill-after=1s 598s sudo bash -ceu '
  printf "%s\n" "$$" >"$1/cgroup.procs"
  exec setpriv --reuid "$2" --regid "$3" --init-groups \
    env HOME="$4" bash .github/measurement/run.sh --bounded "${@:5}"
' bounded "$cg/driver" "$(id -u)" "$(id -g)" "$HOME" "$root" "$cg" "$RUNNER_TEMP" "$(command -v node)" || result=$?
sudo tee "$cg/cgroup.kill" <<<1 >/dev/null
printf 'aggregate wall_s_resolution_1s=%d exit=%d\n' "$((SECONDS - start))" "$result"
cat "$cg/cpu.stat"
printf 'aggregate charged memory peak bytes='; cat "$cg/memory.peak"
cat "$cg/memory.events"
load 'measurement after'
for name in magpie t3code; do
  if [[ ! -d "$root/$name" ]]; then continue; fi
  printf '%s archive-to-preview cgroup\n' "$name"
  sed -n '1,3p' "$cg/$name/cpu.stat"
  printf 'charged memory peak bytes='; cat "$cg/$name/memory.peak"
  cat "$cg/$name/memory.events"
  /usr/bin/python3 -I -B .github/measurement/measure.py --diagnostics "$root/$name" "$cg/$name" "$result"
  for file in total.time browser.time phase; do
    if [[ -s "$root/$name/$file" ]]; then
      printf '%s %s: ' "$name" "$file"
      cat "$root/$name/$file"
    fi
  done
done
exit "$result"
