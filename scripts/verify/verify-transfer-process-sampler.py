#!/usr/bin/env python3
"""S113 standalone /proc fixtures and an owned Python tree, without browser/runtime."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import traceback

sys.dont_write_bytecode = True
MODULE_PATH = Path(__file__).with_name("transfer-process-sampler.py")
spec = importlib.util.spec_from_file_location("transfer_process_sampler", MODULE_PATH)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
OUT = Path("output/transfer-process-sampler") / f"run-{os.getpid()}"
OUT.mkdir(parents=True, exist_ok=False)
report = {"step": "S113", "passed": True, "checks": [], "outputRoot": str(OUT.resolve()),
          "limitations": ["No Chrome/browser/GTK/runtime/TTL or file transfer acceptance.",
                         "Serial /proc reads are not atomic and can miss short-lived processes and peaks.",
                         "Synchronous disk stalls cannot be interrupted; slow writes fail after returning."]}

def check(name, work):
    try:
        details = work()
        report["checks"].append({"name": name, "passed": True, "details": details})
    except Exception:
        report["passed"] = False
        report["checks"].append({"name": name, "passed": False, "error": traceback.format_exc()})

def stat_text(pid, parent=0, start=1, comm="odd (name) with ) parentheses", state="S"):
    fields = [state, str(parent)] + ["0"] * 18
    fields[11], fields[12], fields[19] = "11", "7", str(start)
    return f"{pid} ({comm}) " + " ".join(fields)

def row(pid, parent=0, start=1):
    return m.parse_stat(stat_text(pid, parent, start), pid)

IO = {"rchar": 5, "wchar": 7, "syscr": 2, "syscw": 3,
      "read_bytes": 1024, "write_bytes": 2048, "cancelled_write_bytes": 0}
MEMORY = {"pssBytes": 3072, "rssBytes": 4096}

class FixtureReader:
    self_pid = 90
    def __init__(self):
        self.rows = {90: row(90, 1, 90), 100: row(100, 1, 100)}
        self.fail_stat = {}
        self.fail_metrics = {}
        self.stat_hook = None
    def list_pids(self):
        return iter(self.rows)
    def read_stat(self, pid):
        if self.stat_hook:
            self.stat_hook(pid)
        if pid in self.fail_stat:
            raise self.fail_stat[pid]
        if pid not in self.rows:
            raise FileNotFoundError(2, "fixture vanished")
        return dict(self.rows[pid])
    def read_metrics(self, pid):
        if pid in self.fail_metrics:
            raise self.fail_metrics[pid]
        return {"memory": dict(MEMORY), "io": dict(IO)}
    def classify(self, pid, owner_role):
        return owner_role


def sampler(name, reader=None, **kwargs):
    reader = reader or FixtureReader()
    return m.Sampler(OUT / name, [{"pid": 100, "startTicks": "100", "role": "Node-driver"}],
                     reader=reader, **kwargs)

def rows(path):
    with path.open() as source:
        for line in source:
            yield json.loads(line)

def throws(work, kind=Exception):
    try:
        work()
    except kind as error:
        return error
    raise AssertionError(f"Expected {kind.__name__}")


def parsers():
    parsed = row(123, 9, 987)
    assert parsed["pid"] == 123 and parsed["ppid"] == 9 and str(parsed["startTicks"]) == "987"
    assert parsed["utimeTicks"] == 11 and parsed["stimeTicks"] == 7
    for text in ["", "1 (x) S 0", stat_text(123).replace(" 11 ", " bad ", 1)]:
        throws(lambda: m.parse_stat(text), ValueError)
    throws(lambda: m.parse_stat(stat_text(123), 124), ValueError)
    assert m.parse_memory("Rss: 4 kB\nPss: 3 kB\n") == MEMORY
    for text in ["Rss: 4 kB\n", "Pss: x kB\nRss: 4 kB\n", "Rss: 4 MB\nPss: 3 kB\n"]:
        throws(lambda: m.parse_memory(text), ValueError)
    assert m.parse_io("".join(f"{k}: {v}\n" for k, v in IO.items())) == IO
    throws(lambda: m.parse_io("rchar: 1\n"), ValueError)
    return {"statUsesLastRightParen": True, "ticksNotConvertedToPercent": True, "memoryUnitBytes": True}

check("stat parentheses, field validation, memory units and raw io", parsers)


def lifecycle():
    reader = FixtureReader()
    reader.rows[101] = row(101, 100, 101)
    reader.rows[102] = row(102, 101, 102)
    s = sampler("lifecycle", reader)
    first = s.sample()
    assert first["total"]["ownedCount"] == 4
    assert first["total"]["pssBytes"] == 4 * 3072
    reader.rows[101]["ppid"] = 1  # A confirmed child remains ours after reparenting.
    reader.rows[103] = row(103, 101, 103)
    reader.rows[999] = row(999, 1, 999)  # Unknown orphan never claimed by executable name.
    second = s.sample()
    assert second["total"]["ownedCount"] == 5
    reader.rows[101] = row(101, 1, 777)  # Reused PID outside the owned tree.
    del reader.rows[102]
    third = s.sample()
    assert third["total"]["ownedCount"] == 3  # self, root, confirmed 103.
    receipt = s.stop()
    assert s.stop() is receipt
    events = list(rows(OUT / "lifecycle" / "events.jsonl"))
    serialized = json.dumps(events)
    assert "reparent" in serialized and "exit" in serialized
    assert s.snapshot()["ownedCurrent"] <= s.snapshot()["limits"]["owned"]
    return {"initial": first["total"]["ownedCount"], "reparented": second["total"]["ownedCount"],
            "afterReuse": third["total"]["ownedCount"], "eventRows": len(events)}

check("birth, deep child, confirmed reparent, reuse, exit and unknown orphan", lifecycle)


def no_overwrite():
    s = sampler("exclusive")
    s.sample()
    s.stop()
    throws(lambda: sampler("exclusive"))
    bad = FixtureReader()
    throws(lambda: m.Sampler(OUT / "wrong-root", [{"pid": 100, "startTicks": "999", "role": "browser"}], reader=bad))
    return {"exclusiveOutput": True, "rootIdentityMismatchRejected": True}

check("exclusive output and pre-registered root identity", no_overwrite)

# Additional failure, capacity, serial-writer, scheduler and real-tree checks below.

def missing_and_race():
    evidence = {}
    for name, failure in [("permission", PermissionError(13, "denied")),
                          ("vanished", FileNotFoundError(2, "gone")),
                          ("fields", ValueError("missing-field"))]:
        reader = FixtureReader()
        s = sampler(name, reader)
        reader.fail_metrics[100] = failure
        result = s.sample()
        assert not result["complete"]
        assert result["total"]["missingMemoryCount"] >= 1
        assert result["total"]["validMemoryCount"] == 1
        s.stop()
        process_rows = list(rows(OUT / name / "processes.jsonl"))
        root = next(r for r in process_rows if r["pid"] == 100)
        assert root["memory"] is None or root["memory"].get("pssBytes") is None
        evidence[name] = result["errors"]
    reader = FixtureReader()
    s = sampler("read-race", reader)
    original = reader.read_metrics
    def changed_identity(pid):
        metrics = original(pid)
        if pid == 100:
            reader.rows[pid]["startTicks"] = "777"
        return metrics
    reader.read_metrics = changed_identity
    result = s.sample()
    assert not result["complete"]
    assert result["total"]["validMemoryCount"] == 1
    s.stop()
    evidence["readRace"] = result["errors"]
    return evidence

check("permission, disappearance, missing fields and stat-after PID race never count as zero success", missing_and_race)


def stat_failures():
    reader = FixtureReader()
    reader.rows[101] = row(101, 100, 101)
    s = sampler("stat-unavailable", reader)
    s.sample()
    reader.fail_stat[101] = PermissionError(13, "denied")
    result = s.sample()
    assert not result["complete"]
    s.stop()
    reader = FixtureReader()
    reader.rows[101] = row(101, 100, 101)
    s = sampler("root-disappears", reader)
    s.sample()
    del reader.rows[100]
    reader.rows[101]["ppid"] = 1
    result = s.sample()
    assert result["total"]["ownedCount"] == 2
    s.stop()
    return {"statFailure": True, "confirmedChildRetainedAfterRootExit": True}

check("inaccessible stat and root exit preserve tracking and expose incompleteness", stat_failures)


def capacity_failures():
    details = {}
    for key, value in [("owned", 2), ("candidates", 2), ("lineBytes", 128)]:
        reader = FixtureReader()
        reader.rows[101] = row(101, 100, 101)
        holder = {}
        def work():
            holder["s"] = sampler("capacity-" + key, reader, limits={key: value})
            holder["s"].sample()
        error = throws(work)
        if "s" in holder:
            s = holder["s"]
            stop_error = throws(s.stop)
            assert stop_error is error
            assert throws(s.stop) is error
            assert not s.receipt["complete"]
            details[key] = s.snapshot()
        else:
            details[key] = {"constructorRejected": type(error).__name__}
    return details

check("owned, candidate and UTF-8 line capacities fail explicitly", capacity_failures)

class CountingWriter:
    def __init__(self, fail_at=None, delay=0):
        self.count = 0
        self.closed = 0
        self.active = 0
        self.peak = 0
        self.fail_at = fail_at
        self.delay = delay
    def write(self, stream, line):
        self.active += 1
        self.peak = max(self.active, self.peak)
        try:
            assert self.active == 1
            assert line.endswith("\n")
            json.loads(line)
            self.count += 1
            if self.delay:
                time.sleep(self.delay)
            if self.count == self.fail_at:
                raise OSError(28, "fixture disk full")
        finally:
            self.active -= 1
    def close(self):
        self.closed += 1


def writer_failures():
    evidence = {}
    for name, writer, limits in [("write-error", CountingWriter(fail_at=4), {}),
                                 ("slow-write", CountingWriter(delay=.015), {"writeSeconds": .005})]:
        holder = {}
        def work():
            holder["s"] = sampler(name, writer=writer, limits=limits)
            holder["s"].sample()
        first = throws(work)
        if "s" in holder:
            s = holder["s"]
            assert throws(s.stop) is first
            assert throws(s.stop) is first
            assert not s.receipt["complete"]
        assert writer.peak == 1 and writer.active == 0 and writer.closed == 1
        evidence[name] = {"writes": writer.count, "peak": writer.peak, "closed": writer.closed}
    writer = CountingWriter()
    s = sampler("writer-serial", writer=writer)
    for _ in range(10):
        s.sample()
    receipt = s.stop()
    assert s.stop() is receipt and writer.closed == 1 and writer.peak == 1
    return evidence

check("one pending line, true synchronous backpressure, slow/disk failure and repeated stop", writer_failures)


def stress():
    reader = FixtureReader()
    s = sampler("stress", reader)
    # Rotate the same child PID, release it before its next identity. No history in RAM.
    samples = 100000
    expected_owned_rows = 0
    for index in range(samples):
        if index % 2 == 0:
            reader.rows[101] = row(101, 100, 1000 + index)
        else:
            del reader.rows[101]
        result = s.sample()
        expected_owned_rows += 3 if index % 2 == 0 else 2
        assert result["complete"]
        assert result["total"]["ownedCount"] == (3 if index % 2 == 0 else 2)
    receipt = s.stop()
    counts = {name: sum(1 for _ in rows(OUT / "stress" / (name + ".jsonl")))
              for name in ("processes", "summaries", "events")}
    assert counts["processes"] == expected_owned_rows == 250000
    assert counts["summaries"] == samples
    assert counts["events"] >= samples
    capacity = s.snapshot()
    assert capacity["ownedPeak"] == 3 and capacity["ownedCurrent"] <= 2
    assert capacity["candidatePeak"] == 3 and capacity["pendingPeak"] == 1
    assert capacity["ownedOverflow"] == capacity["candidateOverflow"] == capacity["pendingOverflow"] == 0
    assert capacity["lineBytesOverflow"] == 0
    return {"samples": samples, "identityRotations": 50000, "diskRows": counts,
            "capacity": capacity, "receipt": receipt,
            "diskBytes": sum(p.stat().st_size for p in (OUT / "stress").glob("*") if p.is_file())}

check("100000 serial samples, bounded current identity rotation and exact streamed disk row counts", stress)


def real_tree():
    reader = m.ProcReader()
    self_stat = reader.read_stat(os.getpid())
    permission = reader.read_metrics(os.getpid())
    child_source = """import subprocess,sys
child=subprocess.Popen([sys.executable, '-c', 'import sys; block=bytearray(1048576); sys.stdin.read()' ], stdin=subprocess.PIPE)
print(child.pid,flush=True)
try: sys.stdin.read()
finally:
 child.stdin.close()
 child.wait(timeout=10)
"""
    child = subprocess.Popen([sys.executable, "-c", child_source], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    s = None
    root_identity = None
    try:
        grandchild_pid = int(child.stdout.readline().strip())
        root_identity = reader.read_stat(child.pid)
        grandchild_identity = reader.read_stat(grandchild_pid)
        s = m.Sampler(OUT / "real-tree", [
            {"pid": child.pid, "startTicks": root_identity["startTicks"], "role": "Node-driver"},
            {"pid": os.getpid(), "startTicks": self_stat["startTicks"], "role": "Node-driver"}])
        actual = []
        started = time.monotonic()
        for index in range(3):
            if index:
                time.sleep(max(0, started + index - time.monotonic()))
            summary = s.sample()
            assert summary["complete"], summary
            assert summary["groups"]["Node-driver"]["ownedCount"] == 2
            assert summary["groups"]["sampler"]["ownedCount"] == 1
            assert summary["total"]["validMemoryCount"] == 3
            assert summary["total"]["validIoCount"] == 3
            assert summary["total"]["validCpuCount"] == 3
            actual.append({k: summary[k] for k in ("sample", "monotonicSeconds", "intervalSeconds", "durationSeconds")})
        child.stdin.close()
        child.wait(timeout=10)
        assert child.returncode == 0, child.stderr.read()
        assert not Path(f"/proc/{child.pid}").exists()
        assert not Path(f"/proc/{grandchild_pid}").exists()
        after = s.sample()
        assert after["total"]["ownedCount"] == 1
        receipt = s.stop()
        s = None
        process_records = list(rows(OUT / "real-tree" / "processes.jsonl"))
        sampled = {(r["pid"], str(r["startTicks"])) for r in process_records}
        assert (child.pid, str(root_identity["startTicks"])) in sampled
        assert (grandchild_pid, str(grandchild_identity["startTicks"])) in sampled
        assert (os.getpid(), str(self_stat["startTicks"])) in sampled
        return {"root": root_identity, "child": grandchild_identity, "self": self_stat,
                "selfMetricsPreflight": permission, "timing": actual, "receipt": receipt,
                "rootExitCode": child.returncode, "rootIdentityGone": True, "childIdentityGone": True,
                "driverAndSampler": "verifier and sampler share PID; counted once as sampler",
                "independentNodeDriverGroup": "two controlled Python processes, group denotes driver ownership, not executable language"}
    finally:
        if child.poll() is None:
            if child.stdin and not child.stdin.closed:
                child.stdin.close()
            child.wait(timeout=10)
        if s:
            s.stop()

check("real owned Python parent/child, actual proc permissions, one-second metrics and exit receipts", real_tree)


def classification_and_metadata():
    fake = OUT / "proc-fixture"
    fake.mkdir()
    for invalid in (-2, 0, True, 1.5):
        throws(lambda: m.ProcReader(fake, read_limit_bytes=invalid), ValueError)
    reader = m.ProcReader(fake)
    reader.self_pid = 90
    for pid, args, expected in [(1, b"chrome\0--type=renderer\0private-token-value\0", "renderer"),
                                (2, b"chrome\0--type\0utility\0", "utility"),
                                (3, b"chrome\0--type=gpu-process\0", "GPU"),
                                (4, b"chrome\0--type=future-private-type\0", "other-browser"),
                                (5, b"/opt/chrome --type=renderer --other=1\0", "renderer"),
                                (6, b"/opt/chrome --type=utility --other=1\0", "utility"),
                                (7, b"/opt/chrome --type=gpu-process --other=1\0", "GPU")]:
        directory = fake / str(pid)
        directory.mkdir()
        (directory / "exe").symlink_to("/synthetic/chrome")
        (directory / "cmdline").write_bytes(args)
        assert reader.classify(pid, "browser") == expected
        assert reader.classify(pid, "wrangler-workerd") == "wrangler-workerd"
    return {"browserChildGroups": 7, "rewrittenProcessTitles": 3, "rawCommandNotReturned": True}

check("bounded metadata classification uses only fixed groups", classification_and_metadata)


def root_permission_reason():
    reader = FixtureReader()
    s = sampler("root-permission-reason", reader)
    s.sample()
    reader.fail_stat[100] = PermissionError(13, "denied")
    summary = s.sample()
    assert not summary["complete"]
    s.stop()
    events = list(rows(OUT / "root-permission-reason" / "events.jsonl"))
    unavailable = [r for r in events if r["event"] == "root-unavailable" and r["pid"] == 100]
    assert unavailable and all(r["reason"] == "permission" for r in unavailable)
    return {"permissionNeverLabeledDisappeared": True}

check("root-unavailable preserves stat permission reason", root_permission_reason)


def close_failure_receipt():
    s = sampler("close-failure-receipt")
    s.sample()
    original_close = s.writer.close
    def fail_close():
        original_close()
        raise OSError(5, "fixture close failed")
    s.writer.close = fail_close
    failure = throws(s.stop, m.SamplingError)
    assert failure.reason == "write"
    assert throws(s.stop, m.SamplingError) is failure
    assert not s.receipt["complete"]
    staged = list(rows(OUT / "close-failure-receipt" / "receipt.jsonl"))
    assert len(staged) == 1 and not staged[0]["complete"]
    return {"diskReceiptCannotClaimCloseSuccess": True, "originalFailureRepeated": True}

check("disk receipt prepared before close cannot claim completed close", close_failure_receipt)


def root_registration_capacity():
    reader = FixtureReader()
    calls = []
    def many_roots():
        for pid in range(1000, 2000):
            reader.rows[pid] = row(pid, 1, pid)
            calls.append(pid)
            yield {"pid": pid, "startTicks": str(pid), "role": "Node-driver"}
    throws(lambda: m.Sampler(OUT / "registration-capacity", many_roots(), reader=reader, limits={"owned": 2}), m.SamplingError)
    assert len(calls) <= 3, len(calls)
    return {"rootGeneratorItemsConsumed": len(calls), "ownedLimit": 2}

check("root registration stops at owned capacity instead of retaining unbounded roots", root_registration_capacity)


def ownership_race():
    reader = FixtureReader()
    reader.rows[101] = row(101, 100, 101)
    s = sampler("ownership-race", reader)
    calls = 0
    def change_after_scan(pid):
        nonlocal calls
        if pid == 101:
            calls += 1
            if calls >= 2:
                reader.rows[101]["ppid"] = 1
    reader.stat_hook = change_after_scan
    summary = s.sample()
    assert not summary["complete"]
    assert summary["total"]["ownedCount"] == 2
    s.stop()
    return {"stalePpidCannotAdoptChild": True}

check("candidate-to-adoption parentage race does not claim unconfirmed orphan", ownership_race)


def scheduler():
    class Clock:
        value = 0.0
        def __call__(self):
            return self.value
    clock = Clock()
    class SlowWriter(CountingWriter):
        def write(self, stream, line):
            super().write(stream, line)
            clock.value += .4
    writer = SlowWriter()
    s = sampler("scheduler", writer=writer, clock=clock)
    receipt = s.run(period_seconds=1, stop_requested=lambda: s.sample_count >= 3)
    assert receipt["samples"] == 3
    assert receipt["lateCycles"] >= 1 and receipt["missedCycles"] >= 1
    assert writer.peak == 1 and writer.closed == 1
    return {"samples": receipt["samples"], "lateCycles": receipt["lateCycles"],
            "missedCycles": receipt["missedCycles"]}

check("serial run records actual lateness and missed periods without overlapping samples", scheduler)

(OUT / "report.json").write_text(json.dumps(report, indent=2) + "\n")
print(json.dumps({"passed": report["passed"], "checks": len(report["checks"]), "report": str((OUT / "report.json").resolve())}))
for item in report["checks"]:
    if not item["passed"]:
        print(item["name"] + "\n" + item["error"], file=sys.stderr)
sys.exit(0 if report["passed"] else 1)
