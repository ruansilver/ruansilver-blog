#!/usr/bin/env python3
"""Bounded, synchronous Linux owned-process sampler (S113).

Only current identities are retained. Disk rows are append-only. Blocking reads and
writes have no hard interruption deadline: elapsed write timeout fails *after* the
write returns. RSS sums double-count shared pages; finite PSS samples miss peaks.
No process is signalled or claimed from its executable name.
"""
import errno
import json
import math
import os
from pathlib import Path
import time

ROLES = ("browser", "renderer", "utility", "GPU", "other-browser", "Node-driver", "sampler", "wrangler-workerd")
ROOT_ROLES = ("browser", "Node-driver", "sampler", "wrangler-workerd")
IO_KEYS = ("rchar", "wchar", "syscr", "syscw", "read_bytes", "write_bytes", "cancelled_write_bytes")
ERRORS = ("disappeared", "permission", "malformed", "race", "reused", "read", "capacity", "write", "write-timeout")


class SamplingError(RuntimeError):
    def __init__(self, reason):
        self.reason = reason
        super().__init__(reason)


def parse_stat(text, expected_pid=None):
    """Parse Linux stat without assuming comm has no spaces or parentheses."""
    opening, closing = text.find("("), text.rfind(")")
    if opening < 1 or closing <= opening:
        raise ValueError("malformed-stat")
    try:
        pid = int(text[:opening].strip())
        fields = text[closing + 1:].split()
        if len(fields) < 20 or len(fields[0]) != 1:
            raise ValueError("missing-stat-fields")
        ppid, utime, stime, start = (int(fields[i]) for i in (1, 11, 12, 19))
        if pid <= 0 or min(ppid, utime, stime, start) < 0 or (expected_pid is not None and pid != expected_pid):
            raise ValueError("invalid-stat-identity")
        return dict(pid=pid, ppid=ppid, startTicks=str(start), utimeTicks=utime, stimeTicks=stime, state=fields[0])
    except (IndexError, TypeError, ValueError) as exc:
        raise ValueError("malformed-stat") from exc


def parse_memory(text):
    values = {}
    for line in text.splitlines():
        parts = line.split()
        if parts and parts[0] in ("Pss:", "Rss:"):
            if len(parts) != 3 or parts[2] != "kB" or parts[0] in values:
                raise ValueError("malformed-memory")
            number = int(parts[1])
            if number < 0:
                raise ValueError("negative-memory")
            values[parts[0]] = number * 1024
    if len(values) != 2:
        raise ValueError("missing-memory-fields")
    return {"pssBytes": values["Pss:"], "rssBytes": values["Rss:"]}


def parse_io(text):
    values = {}
    for line in text.splitlines():
        parts = line.split()
        if parts and parts[0].rstrip(":") in IO_KEYS:
            key = parts[0].rstrip(":")
            if len(parts) != 2 or key in values:
                raise ValueError("malformed-io")
            number = int(parts[1])
            if number < 0:
                raise ValueError("negative-io")
            values[key] = number
    if len(values) != len(IO_KEYS):
        raise ValueError("missing-io-fields")
    return {key: values[key] for key in IO_KEYS}


def failure_reason(exc):
    if isinstance(exc, PermissionError) or getattr(exc, "errno", None) in (errno.EACCES, errno.EPERM):
        return "permission"
    if isinstance(exc, (FileNotFoundError, ProcessLookupError)) or getattr(exc, "errno", None) in (errno.ENOENT, errno.ESRCH):
        return "disappeared"
    if isinstance(exc, (ValueError, UnicodeError)):
        return "malformed"
    return "read"


class ProcReader:
    def __init__(self, proc_root="/proc", read_limit_bytes=65536):
        if isinstance(read_limit_bytes, bool) or not isinstance(read_limit_bytes, int) or read_limit_bytes <= 0:
            raise ValueError("invalid-proc-read-limit")
        self.proc_root = Path(proc_root)
        self.read_limit_bytes = read_limit_bytes
        self.self_pid = os.getpid()

    def _read(self, pid, name):
        with (self.proc_root / str(pid) / name).open("rb") as stream:
            data = stream.read(self.read_limit_bytes + 1)
        if len(data) > self.read_limit_bytes:
            raise ValueError("proc-read-capacity")
        return data.decode("utf-8", errors="strict")

    def list_pids(self):
        with os.scandir(self.proc_root) as entries:
            for entry in entries:
                if entry.name.isdecimal():
                    yield int(entry.name)

    def read_stat(self, pid):
        return parse_stat(self._read(pid, "stat"), pid)

    def read_metrics(self, pid):
        result = {"memory": None, "io": None, "missing": {}}
        for key, name, parser in (("memory", "smaps_rollup", parse_memory), ("io", "io", parse_io)):
            try:
                result[key] = parser(self._read(pid, name))
            except (OSError, ValueError, UnicodeError) as exc:
                result["missing"][key] = failure_reason(exc)
        return result

    def classify(self, pid, owner_role):
        if owner_role != "browser":
            return owner_role
        # Read only bounded metadata; neither raw argv nor executable is emitted.
        executable = Path(os.readlink(self.proc_root / str(pid) / "exe")).name
        if not executable:
            raise ValueError("missing-executable")
        # Chrome may rewrite argv into one space-delimited process title.
        arguments = self._read(pid, "cmdline").replace("\0", " ").split()
        process_type = None
        for index, argument in enumerate(arguments):
            if argument.startswith("--type="):
                process_type = argument[7:]
                break
            if argument == "--type" and index + 1 < len(arguments):
                process_type = arguments[index + 1]
                break
        return {"renderer": "renderer", "utility": "utility", "gpu-process": "GPU"}.get(process_type, "other-browser")


class JsonlWriter:
    def __init__(self, output_root):
        self.streams = {}
        try:
            for name in ("events", "processes", "summaries", "receipt"):
                self.streams[name] = (output_root / (name + ".jsonl")).open("x", encoding="utf-8")
        except BaseException:
            self.close()
            raise

    def write(self, stream, line):
        self.streams[stream].write(line)
        self.streams[stream].flush()

    def close(self):
        error = None
        for stream in self.streams.values():
            try:
                stream.close()
            except OSError as exc:
                error = exc
        if error:
            raise error


def empty_group():
    return dict(ownedCount=0, validMemoryCount=0, missingMemoryCount=0, pssBytes=0, rssBytes=0,
                validCpuCount=0, missingCpuCount=0, utimeTicks=0, stimeTicks=0,
                validIoCount=0, missingIoCount=0, io={key: 0 for key in IO_KEYS})


class Sampler:
    def __init__(self, output_root, roots, reader=None, limits=None, writer=None, clock=time.monotonic):
        self.reader = reader or ProcReader()
        self.clock = clock
        self.limits = {"owned": 1024, "candidates": 65536, "lineBytes": 65536, "writeSeconds": 5.0}
        if limits:
            if set(limits) - set(self.limits):
                raise ValueError("unknown-limit")
            self.limits.update(limits)
        for key, value in self.limits.items():
            if not isinstance(value, (float, int)) or isinstance(value, bool) or not math.isfinite(value) or value <= 0:
                raise ValueError("invalid-limit")
            if key != "writeSeconds" and not isinstance(value, int):
                raise ValueError("integer-capacity-required")
        self.capacity = {key + suffix: 0 for key in ("owned", "candidate", "pending", "lineBytes") for suffix in ("Current", "Peak", "Overflow")}
        self.owned = {}
        self.root_ids = {}
        self.failed = None
        self.receipt = None
        self.stopped = False
        self.sample_count = 0
        self.last_sample = None
        self.lines = {key: 0 for key in ("events", "processes", "summaries", "receipt")}
        self.late_cycles = 0
        self.missed_cycles = 0
        self.incomplete_samples = 0
        # Reserve the sampler slot while consuming roots, including generators.
        self_pid = getattr(self.reader, "self_pid", os.getpid())
        # Validate all pre-registered roots before creating any output.
        for root in roots:
            pid, start, role = root["pid"], str(root["startTicks"]), root["role"]
            if role not in ROOT_ROLES or not isinstance(pid, int) or pid <= 0 or pid in self.root_ids:
                raise ValueError("invalid-root")
            prospective_count = len(self.root_ids) + 1 + (0 if self_pid in self.root_ids or pid == self_pid else 1)
            if prospective_count > self.limits["owned"]:
                raise SamplingError("owned-capacity")
            stat = self.reader.read_stat(pid)
            if stat["startTicks"] != start:
                raise SamplingError("root-identity-mismatch")
            self.root_ids[pid] = dict(pid=pid, startTicks=start, role=role)
        self_stat = self.reader.read_stat(self_pid)
        self.shared_driver_sampler = self_pid in self.root_ids and self.root_ids[self_pid]["role"] == "Node-driver"
        if self_pid in self.root_ids and self.root_ids[self_pid]["startTicks"] != self_stat["startTicks"]:
            raise SamplingError("sampler-identity-mismatch")
        self.root_ids[self_pid] = dict(pid=self_pid, startTicks=self_stat["startTicks"], role="sampler")
        if len(self.root_ids) > self.limits["owned"]:
            raise SamplingError("owned-capacity")
        root_path = Path(output_root)
        root_path.mkdir(parents=True, exist_ok=False)
        self.writer = writer or JsonlWriter(root_path)
        try:
            self._write("events", dict(event="registered", roots=list(self.root_ids.values()), sharedDriverSampler=self.shared_driver_sampler,
                                       units=dict(memory="bytes", cpu="ticks", io="raw cumulative bytes/calls", clockTicksPerSecond=os.sysconf("SC_CLK_TCK")),
                                       limits=self.limits, limitations="Synchronous blocking I/O has no hard deadline; timeout checked after write returns. RSS double-counts shared pages; sampling may miss peaks."))
        except BaseException:
            self.writer.close()
            raise

    def snapshot(self):
        return {**self.capacity, "limits": dict(self.limits)}

    def _capacity(self, key, value, limit):
        if value > limit:
            self.capacity[key + "Overflow"] += 1
            raise SamplingError(key + "-capacity")
        self.capacity[key + "Current"] = value
        self.capacity[key + "Peak"] = max(value, self.capacity[key + "Peak"])

    def _write(self, stream, row):
        # The row graph is bounded by owned capacity before JSON encoding.
        line = json.dumps(row, separators=(",", ":"), ensure_ascii=True, allow_nan=False) + "\n"
        self._capacity("lineBytes", len(line.encode("utf-8")), self.limits["lineBytes"])
        self._capacity("pending", 1, 1)
        started = self.clock()
        try:
            self.writer.write(stream, line)
            self.lines[stream] += 1
        except Exception as exc:
            raise SamplingError("write") from exc
        finally:
            self.capacity["pendingCurrent"] = 0
            self.capacity["lineBytesCurrent"] = 0
        if self.clock() - started > self.limits["writeSeconds"]:
            raise SamplingError("write-timeout")

    def _event(self, event, **fields):
        self._write("events", dict(event=event, sample=self.sample_count, **fields))

    def sample(self):
        if self.stopped:
            raise SamplingError("stopped")
        if self.failed:
            raise self.failed
        try:
            return self._sample()
        except Exception as exc:
            self.failed = exc if isinstance(exc, SamplingError) else SamplingError(failure_reason(exc))
            raise self.failed

    def _sample(self):
        started = self.clock()
        self.sample_count += 1
        errors = {key: 0 for key in ERRORS}
        candidates = {}
        root_scan_errors = {}
        self.capacity["candidateCurrent"] = 0
        try:
            for pid in self.reader.list_pids():
                # Count even unreadable candidate rows; no hidden unbounded scan.
                count = self.capacity["candidateCurrent"] + 1
                self._capacity("candidate", count, self.limits["candidates"])
                try:
                    candidates[pid] = self.reader.read_stat(pid)
                except (OSError, ValueError, UnicodeError) as exc:
                    reason = failure_reason(exc)
                    errors[reason] += 1
                    if pid in self.root_ids:
                        root_scan_errors[pid] = reason
                    self._event("candidate-read-failed", pid=pid, reason=reason)
        except SamplingError:
            raise
        except (OSError, ValueError, UnicodeError) as exc:
            reason = failure_reason(exc)
            errors[reason] += 1
            self._event("candidate-scan-failed", reason=reason)
        # Release only definitely vanished/reused identities. Unreadable stat may
        # be temporary; retaining its last confirmed identity cannot adopt a PID.
        for pid, owned in list(self.owned.items()):
            stat = candidates.get(pid)
            if stat is None:
                try:
                    stat = self.reader.read_stat(pid)
                except (FileNotFoundError, ProcessLookupError):
                    self._event("exit", pid=pid, startTicks=owned["startTicks"], reason="disappeared")
                    del self.owned[pid]
                    continue
                except (OSError, ValueError, UnicodeError):
                    continue
            if stat["startTicks"] != owned["startTicks"]:
                self._event("exit", pid=pid, startTicks=owned["startTicks"], reason="reused")
                errors["reused"] += 1
                del self.owned[pid]
        # Roots cannot reacquire a different startTicks. Existing descendants
        # survive reparenting, and new descendants require a confirmed parent.
        for pid, root in self.root_ids.items():
            stat = candidates.get(pid)
            if pid not in self.owned and stat and stat["startTicks"] == root["startTicks"]:
                self._adopt(stat, root["role"], root["role"])
            elif stat is None or stat["startTicks"] != root["startTicks"]:
                reason = root_scan_errors.get(pid, "disappeared") if stat is None else "reused"
                if pid not in root_scan_errors:
                    errors[reason] += 1
                self._event("root-unavailable", pid=pid, startTicks=root["startTicks"], reason=reason)
        changed = True
        while changed:
            changed = False
            for pid, stat in candidates.items():
                if pid in self.owned or pid in self.root_ids:
                    continue
                parent = self.owned.get(stat["ppid"])
                parent_stat = candidates.get(stat["ppid"])
                if parent and parent_stat and parent_stat["startTicks"] == parent["startTicks"]:
                    owner_role = parent["ownerRole"]
                    try:
                        current_parent = self.reader.read_stat(stat["ppid"])
                        current_child = self.reader.read_stat(pid)
                        if (current_parent["startTicks"] != parent["startTicks"]
                                or current_child["startTicks"] != stat["startTicks"]
                                or current_child["ppid"] != stat["ppid"]):
                            errors["race"] += 1
                            self._event("ownership-race", pid=pid, reason="race")
                            continue
                    except (OSError, ValueError, UnicodeError) as exc:
                        reason = failure_reason(exc)
                        errors[reason] += 1
                        self._event("ownership-unconfirmed", pid=pid, reason=reason)
                        continue
                    try:
                        role = self.reader.classify(pid, owner_role)
                        if role not in ROLES:
                            raise ValueError("unknown-role")
                    except (OSError, ValueError, UnicodeError) as exc:
                        reason = failure_reason(exc)
                        errors[reason] += 1
                        self._event("classification-failed", pid=pid, reason=reason)
                        # Ownership follows parentage even if classification is
                        # unavailable. Browser children remain explicitly other.
                        role = "other-browser" if owner_role == "browser" else owner_role
                    # Classification itself can race with process exit/reuse.
                    try:
                        confirmed_child = self.reader.read_stat(pid)
                        confirmed_parent = self.reader.read_stat(stat["ppid"])
                        if (confirmed_child["startTicks"] != stat["startTicks"]
                                or confirmed_child["ppid"] != stat["ppid"]
                                or confirmed_parent["startTicks"] != parent["startTicks"]):
                            errors["race"] += 1
                            self._event("ownership-race", pid=pid, reason="race")
                            continue
                    except (OSError, ValueError, UnicodeError) as exc:
                        reason = failure_reason(exc)
                        errors[reason] += 1
                        self._event("ownership-unconfirmed", pid=pid, reason=reason)
                        continue
                    self._adopt(stat, role, owner_role)
                    changed = True
        self._capacity("owned", len(self.owned), self.limits["owned"])
        groups = {role: empty_group() for role in ROLES}
        total = empty_group()
        for pid, owned in list(self.owned.items()):
            row = dict(pid=pid, startTicks=owned["startTicks"], ppid=owned["ppid"], role=owned["role"], sample=self.sample_count,
                       monotonicSeconds=started, memory=None, cpu=None, io=None, missing={})
            row["readStartedSeconds"] = self.clock()
            try:
                before = self.reader.read_stat(pid)
                if before["startTicks"] != owned["startTicks"]:
                    raise SamplingError("reused")
                if before["ppid"] != owned["ppid"]:
                    self._event("reparent", pid=pid, startTicks=owned["startTicks"], previousPpid=owned["ppid"], ppid=before["ppid"])
                    owned["ppid"] = before["ppid"]
                metrics = self.reader.read_metrics(pid)
                after = self.reader.read_stat(pid)
                if after["startTicks"] != before["startTicks"]:
                    raise SamplingError("race")
                if after["ppid"] != owned["ppid"]:
                    self._event("reparent", pid=pid, startTicks=owned["startTicks"], previousPpid=owned["ppid"], ppid=after["ppid"])
                    owned["ppid"] = after["ppid"]
                row.update(ppid=after["ppid"], state=after["state"], memory=metrics.get("memory"), io=metrics.get("io"), missing=dict(metrics.get("missing", {})))
                row["cpu"] = {key: after[key] for key in ("utimeTicks", "stimeTicks")}
                for metric in ("memory", "io"):
                    if row[metric] is None:
                        row["missing"].setdefault(metric, "malformed")
                for reason in row["missing"].values():
                    errors[reason if reason in errors else "read"] += 1
            except (OSError, ValueError, UnicodeError, SamplingError) as exc:
                reason = exc.reason if isinstance(exc, SamplingError) else failure_reason(exc)
                errors[reason] += 1
                row["missing"] = {key: reason for key in ("memory", "cpu", "io")}
                if reason in ("disappeared", "reused", "race"):
                    self._event("exit", pid=pid, startTicks=owned["startTicks"], reason=reason)
                    del self.owned[pid]
            row["readFinishedSeconds"] = self.clock()
            self._write("processes", row)
            for group in (groups[owned["role"]], total):
                group["ownedCount"] += 1
                for metric, title, keys in (("memory", "Memory", ("pssBytes", "rssBytes")), ("cpu", "Cpu", ("utimeTicks", "stimeTicks")), ("io", "Io", IO_KEYS)):
                    group[("valid" if row[metric] is not None else "missing") + title + "Count"] += 1
                    if row[metric] is not None:
                        target = group["io"] if metric == "io" else group
                        for key in keys:
                            target[key] += row[metric][key]
        self.capacity["ownedCurrent"] = len(self.owned)
        duration = self.clock() - started
        summary = dict(sample=self.sample_count, monotonicSeconds=started,
                       intervalSeconds=None if self.last_sample is None else started - self.last_sample,
                       durationSeconds=duration, durationScope="scan/reads/process+event writes, excluding this summary write", complete=not any(errors.values()), groups=groups, total=total, errors=errors,
                       lateCycles=self.late_cycles, missedCycles=self.missed_cycles, capacity=self.snapshot())
        if not summary["complete"]:
            self.incomplete_samples += 1
        self._write("summaries", summary)
        self.last_sample = started
        return summary

    def _adopt(self, stat, role, owner_role):
        self._capacity("owned", len(self.owned) + 1, self.limits["owned"])
        owned = dict(pid=stat["pid"], startTicks=stat["startTicks"], ppid=stat["ppid"], role=role, ownerRole=owner_role)
        self.owned[stat["pid"]] = owned
        self._event("birth", **owned)

    def run(self, period_seconds=1, stop_requested=lambda: False):
        if not math.isfinite(period_seconds) or period_seconds <= 0:
            raise ValueError("invalid-period")
        deadline = self.clock()
        try:
            while not stop_requested():
                now = self.clock()
                if now < deadline:
                    time.sleep(min(deadline - now, 0.05))
                    continue
                lateness = now - deadline
                if lateness > 0.001:
                    self.late_cycles += 1
                missed = int(lateness // period_seconds)
                self.missed_cycles += missed
                self.sample()
                deadline += (missed + 1) * period_seconds
        finally:
            return_value = self.stop()
        return return_value

    def stop(self):
        if self.stopped:
            if self.failed:
                raise self.failed
            return self.receipt
        self.stopped = True
        self.receipt = dict(complete=self.failed is None and self.incomplete_samples == 0, incompleteSamples=self.incomplete_samples, failure=None if self.failed is None else self.failed.reason,
                            samples=self.sample_count, lines=dict(self.lines), capacity=self.snapshot(),
                            lateCycles=self.late_cycles, missedCycles=self.missed_cycles, objectsSignalled=0,
                            sharedDriverSampler=self.shared_driver_sampler)
        writer_closed = False
        try:
            # A disk receipt records preparation only: the writer is still
            # open. Only a successful stop() return is a completed receipt.
            prepared = {**self.receipt, "complete": None, "writerClose": "pending", "status": "prepared"}
            self._write("receipt", prepared)
        except Exception as exc:
            if self.failed is None:
                self.failed = exc if isinstance(exc, SamplingError) else SamplingError("write")
            self.receipt.update(complete=False, failure=self.failed.reason)
        finally:
            try:
                self.writer.close()
                writer_closed = True
            except Exception:
                if self.failed is None:
                    self.failed = SamplingError("write")
                self.receipt.update(complete=False, failure=self.failed.reason)
        self.receipt["writerClose"] = "completed" if writer_closed else "failed"
        self.receipt["status"] = "failed" if self.failed else "completed"
        if self.failed:
            raise self.failed
        return self.receipt
