#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
[[ ${GITHUB_REPOSITORY:-} == onsager-ai/tolmap && ${GITHUB_REF_NAME:-} == t3/public-ci-map-measurement ]]
cd "$GITHUB_WORKSPACE"
cgroot=/sys/fs/cgroup
[[ $(stat -fc '%T' "$cgroot") == cgroup2fs ]]
root=$(mktemp -d "$RUNNER_TEMP/map-measurement.XXXXXX")
cg=""
cleanup() {
  if [[ -n $cg && -d $cg ]]; then
    sudo tee "$cg/cgroup.kill" <<<1 >/dev/null
    sudo rmdir "$cg"
  fi
  rm -rf -- "$root"
}
trap cleanup EXIT
lscpu | sed -n '1,24p'
uname -sr
printf 'runner image=%s version=%s\n' "${ImageOS:-unknown}" "${ImageVersion:-unknown}"
head -5 /proc/meminfo
sudo tee "$cgroot/cgroup.subtree_control" <<<'+cpu +memory' >/dev/null

measure() {
  local name=$1 work="$root/$1" result=0 elapsed
  mkdir -m 700 "$work" || return 1
  cg="$cgroot/tolmap-measure-${GITHUB_RUN_ID}-$name"
  sudo mkdir "$cg" || return 1
  # One CPU total. 598 s elapsed plus a 1 s kill window and a 100 ms
  # quota period leave margin below the aggregate 600 CPU-second cap.
  sudo tee "$cg/cpu.max" <<<'100000 100000' >/dev/null || return 1
  sudo tee "$cg/memory.max" <<<2147483648 >/dev/null || return 1
  sudo tee "$cg/memory.swap.max" <<<0 >/dev/null || return 1
  sudo tee "$cg/memory.oom.group" <<<1 >/dev/null || return 1
  printf '\n%s before: ' "$name"
  cat /proc/loadavg
  elapsed=$SECONDS
  timeout --kill-after=1s 598s sudo bash -ceu '
    printf "%s\n" "$$" >"$1/cgroup.procs"
    exec runuser -u "$2" -- /usr/bin/time -o "$4/total.time" \
      -f "bounded wall_s=%e user_s=%U sys_s=%S largest_rss_KiB=%M exit=%x" \
      /usr/bin/python3 -I -B .github/measurement/measure.py "$3" "$4" "$5"
  ' bounded "$cg" "$(id -un)" "$name" "$work" "$RUNNER_TEMP" || result=$?
  sudo tee "$cg/cgroup.kill" <<<1 >/dev/null
  printf 'supervisor wall_s_resolution_1s=%d exit=%d\n' "$((SECONDS - elapsed))" "$result"
  sed -n '1,5p' "$cg/cpu.stat"
  printf 'aggregate charged memory peak bytes='
  cat "$cg/memory.peak"
  cat "$cg/memory.events"
  sudo rmdir "$cg" || return 1
  cg=""
  for file in total.time mapper.time phase; do
    if [[ -s "$work/$file" ]]; then cat "$work/$file"; fi
  done
  printf '%s after: ' "$name"
  cat /proc/loadavg

  if [[ $result != 0 ]]; then return "$result"; fi
  python3 -m http.server 8876 --bind 127.0.0.1 --directory "$work/site" >"$work/http.log" 2>&1 &
  local server=$!
  for attempt in {1..20}; do
    if curl --disable -fsS -o /dev/null http://127.0.0.1:8876/ 2>/dev/null; then break; fi
    sleep 0.25
  done
  timeout --kill-after=5s 90s node reviewed-viewer/web/curated/measurement.mjs http://127.0.0.1:8876 "$(cat "$work/slug")" "$work" || result=$?
  kill "$server"
  wait "$server" 2>/dev/null || true
  return "$result"
}

magpie=0
t3code=0
orca=0
measure magpie || magpie=$?
measure t3code || t3code=$?
if [[ $magpie == 0 && $t3code == 0 ]]; then
  measure orca || orca=$?
else
  echo 'Orca skipped because both preceding maps and browser checks must pass.'
fi
printf 'Measurement exit codes: magpie=%s t3code=%s orca_if_run=%s\n' "$magpie" "$t3code" "$orca"
