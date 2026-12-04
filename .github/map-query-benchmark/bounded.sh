#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
[[ $GITHUB_REPOSITORY == onsager-ai/tolmap &&
   $GITHUB_REF == refs/heads/t3/shared-map-query-backend &&
   $GITHUB_WORKFLOW_REF == "onsager-ai/tolmap/.github/workflows/map-query-benchmark.yml@$GITHUB_REF" ]]
[[ $# == 3 ]]
cgroot=/sys/fs/cgroup
[[ $(stat -fc '%T' "$cgroot") == cgroup2fs ]]
group="$cgroot/tolmap-query-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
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
sudo tee "$group/cpu.max" <<<'100000 100000' >/dev/null
sudo tee "$group/memory.max" <<<2147483648 >/dev/null
sudo tee "$group/memory.swap.max" <<<0 >/dev/null
sudo tee "$group/memory.oom.group" <<<1 >/dev/null

result=0
# The offline receiver sets a separate 300s deadline for each mapper.
timeout --kill-after=1s 598s sudo --preserve-env=RUNNER_TEMP bash -ceu '
  printf "%s\n" "$$" >"$1/cgroup.procs"
  exec setpriv --reuid "$2" --regid "$3" --init-groups env -i HOME="$4" PATH=/usr/bin:/bin LANG=C.UTF-8 \
    /usr/bin/time -f "acquisition_and_index_wall=%e cpu_user=%U cpu_sys=%S max_rss_kib=%M" \
    python3 -I -B "$5" maps "$6" "$7" "$8"
' bounded "$group" "$(id -u)" "$(id -g)" "$HOME" "$1" "$2" "$3" "$RUNNER_TEMP" || result=$?
cat "$group/cpu.stat" "$group/memory.peak" "$group/memory.events"
exit "$result"
