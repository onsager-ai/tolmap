#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} == --inside ]]; then
  [[ $# == 8 && $(cut -d: -f3 /proc/self/cgroup) == "/${7##*/}" ]]
  umask 077
  /usr/bin/time -f 'acquisition_and_index_wall=%e cpu_user=%U cpu_sys=%S max_rss_kib=%M' \
    python3 -I -B "$2" "$8" "$3" "$4" "$5"
  [[ $8 == maps ]] || exit 0
  export TOLMAP_QUERY_BENCHMARK_ROOT="$4"
  export XDG_CONFIG_HOME="$4/config"
  export LD_LIBRARY_PATH="$5/leiden/lib"
  /usr/bin/time -f 'fixture_write_wall=%e cpu_user=%U cpu_sys=%S max_rss_kib=%M' \
    "$6" map_pieces::benchmark_fixture::install --ignored --exact
  exit
fi

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
if [[ $GITHUB_WORKFLOW_REF == "onsager-ai/tolmap/.github/workflows/map-query-benchmark-packages.yml@$GITHUB_REF" ]]; then
  [[ $GITHUB_REPOSITORY == onsager-ai/tolmap &&
     $GITHUB_EVENT_NAME == pull_request &&
     $GITHUB_BASE_REF == main &&
     $GITHUB_HEAD_REF == t3/public-benchmark-artifact &&
     $GITHUB_REF == refs/pull/*/merge && $# == 3 ]]
  action=public-maps
else
  [[ $GITHUB_REPOSITORY == onsager-ai/tolmap &&
   $GITHUB_EVENT_NAME == pull_request &&
   $GITHUB_BASE_REF == main &&
   $GITHUB_HEAD_REF == t3/district-overview-first &&
   $GITHUB_REF == refs/pull/*/merge &&
   $GITHUB_WORKFLOW_REF == "onsager-ai/tolmap/.github/workflows/map-query-benchmark.yml@$GITHUB_REF" ]]
  [[ $# == 4 && -x $4 ]]
  action=maps
fi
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
    bash "$5" --inside "$6" "$7" "$8" "$9" "${10}" "$1" "${11}"
' bounded "$group" "$(id -u)" "$(id -g)" "$HOME" "$0" "$1" "$2" "$3" "$RUNNER_TEMP" "${4:-}" "$action" || result=$?
cat "$group/cpu.stat" "$group/memory.peak" "$group/memory.events"
exit "$result"
