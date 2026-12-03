"""Sample ancestor limit events and repository resource use on the runner."""

from bisect import bisect_left
from contextlib import contextmanager
import json
from threading import Event, Thread
import time


EVENTS = ("high", "max", "oom", "oom_kill", "oom_group_kill")


def numbers(path):
    return {key: int(value) for key, value in
            (line.split() for line in path.read_text().splitlines())}


def pressure(path):
    try:
        rows = path.read_text().splitlines()
    except FileNotFoundError:
        return {}
    return {parts[0] + "_stall_us": int(parts[-1].removeprefix("total="))
            for parts in (line.split() for line in rows)}


def snapshot(group):
    now = time.monotonic_ns()
    row = {"mono_ns": now, "cpu_us": numbers(group / "cpu.stat")["usage_usec"],
           "memory_current_bytes": int((group / "memory.current").read_text())}
    # The max/high limits are on the shared parent, so its local counters
    # are the ones that record hits at those limits.
    for scope, current in (("repo", group), ("parent", group.parent)):
        events = numbers(current / "memory.events.local")
        row.update({f"{scope}_{key}_events": events[key] for key in EVENTS if key in events})
        row.update({f"{scope}_{key}": value
                    for key, value in pressure(current / "memory.pressure").items()})
    return row


@contextmanager
def record(path, group):
    stop = Event()
    with path.open("w", buffering=1) as stream:
        def sample():
            stream.write(json.dumps(snapshot(group)) + "\n")

        def repeat():
            while not stop.wait(0.1):
                sample()

        sample()
        thread = Thread(target=repeat)
        thread.start()
        try:
            yield
        finally:
            stop.set()
            thread.join()
            sample()


def summarize(work, group, markers, report, *, aborted):
    path = work / "resources.jsonl"
    if not path.is_file():
        return
    with path.open() as stream:
        samples = [json.loads(line) for line in stream if line.endswith("\n")]
    if not samples:
        return
    # If the aggregate deadline killed the Python process, read counters one
    # last time after teardown. memory.current may already have fallen.
    final = snapshot(group)
    if aborted or not any(event["stage"] == "ArchiveToPreview" and event["boundary"] != "start"
                          for event in markers):
        samples.append(final)
    timestamps = [sample["mono_ns"] for sample in samples]

    def closest(ns):
        i = bisect_left(timestamps, ns)
        nearby = range(max(0, i - 1), min(i + 1, len(timestamps)))
        return min(nearby, key=lambda j: abs(timestamps[j] - ns))

    def interval(start, end, status):
        start_ns, end_ns = start["mono_ns"], end["mono_ns"]
        left, right = closest(start_ns), closest(end_ns)
        first, last = samples[left], samples[right]
        inside = samples[bisect_left(timestamps, start_ns):bisect_left(timestamps, end_ns)]
        delta = {key: last[key] - value for key, value in first.items()
                 if key in last and key not in ("mono_ns", "memory_current_bytes")}
        report(stage=start["stage"], status=status, start_mono_ns=start_ns, end_mono_ns=end_ns,
               wall_s=round((end_ns - start_ns) / 1e9, 6),
               mapper_cpu_us=(end["cpu_us"] - start["cpu_us"]
                              if "cpu_us" in start and "cpu_us" in end else None),
               mapper_rss_high_water_kib=end.get("peak_rss_kib"),
               scratch_start_bytes=start.get("scratch_used_bytes"),
               scratch_end_bytes=end.get("scratch_used_bytes"),
               sampled_repo_peak_bytes=max((row["memory_current_bytes"] for row in inside), default=None),
               resource_sample_offsets_ms=[round((first["mono_ns"] - start_ns) / 1e6, 3),
                                           round((last["mono_ns"] - end_ns) / 1e6, 3)],
               cgroup_delta=delta if left != right else None)

    pending = {}
    # A host receiver/mapper stop is a better estimate for interrupted Rust
    # stages than the later end of case validation or cgroup cleanup.
    mapper_stop = None
    for marker in sorted(markers, key=lambda row: row["mono_ns"]):
        stage = marker["stage"]
        boundary = marker["boundary"]
        if boundary == "start":
            pending[stage] = marker
        elif stage in pending:
            interval(pending.pop(stage), marker, boundary)
            if stage == "Mapper":
                mapper_stop = marker
    for stage, start in pending.items():
        end = mapper_stop if "cpu_us" in start and mapper_stop else samples[-1]
        # Resource snapshots have cgroup CPU, distinct from mapper CPU.
        interval(start, {"mono_ns": end["mono_ns"]}, "partial")
