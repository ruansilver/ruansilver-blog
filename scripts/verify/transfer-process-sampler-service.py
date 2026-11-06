"""Single-request, bounded JSONL adapter for the existing Linux sampler."""
import importlib.util
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("transfer_sampler", Path(__file__).with_name("transfer-process-sampler.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
LINE_BYTES = 65536


def serve(input_stream, output_stream, sampler_factory=module.Sampler):
    sampler = None
    failure = None
    sequence = 0
    try:
        while True:
            line = input_stream.readline(LINE_BYTES + 1)
            if not line:
                raise ValueError("unexpected-eof")
            if len(line) > LINE_BYTES or not line.endswith(b"\n"):
                raise ValueError("request-line-capacity")
            request = json.loads(line)
            sequence += 1
            if request.get("id") != sequence:
                raise ValueError("request-sequence")
            operation = request.get("operation")
            if operation == "init" and sampler is None:
                sampler = sampler_factory(request["outputRoot"], request["roots"])
                result = {"ready": True, "roots": list(sampler.root_ids.values())}
            elif operation in ("sample", "mark") and sampler is not None:
                # The request graph and serialized disk row share the line cap.
                progress = request["progress"]
                if not isinstance(progress, dict) or set(progress) != {"phase", "boundary", "atMs", "realms"}:
                    raise ValueError("invalid-progress")
                if not isinstance(progress["realms"], list) or len(progress["realms"]) > 6:
                    raise ValueError("realm-capacity")
                sampler._event("progress", nextSample=sampler.sample_count + 1 if operation == "sample" else None, **progress)
                result = sampler.sample() if operation == "sample" else {"marked": True}
                if operation == "sample":
                    result = {**result, "browserIdentities": [dict(pid=row["pid"], startTicks=row["startTicks"], role=row["role"])
                              for row in sampler.owned.values() if row["ownerRole"] == "browser"]}
            elif operation == "stop" and sampler is not None:
                result = sampler.stop()
            else:
                raise ValueError("invalid-operation")
            response = json.dumps({"id": sequence, "ok": True, "result": result}, separators=(",", ":"), allow_nan=False).encode() + b"\n"
            if len(response) > LINE_BYTES:
                raise ValueError("response-line-capacity")
            output_stream.write(response)
            output_stream.flush()
            if operation == "stop":
                return 0
    except Exception as exc:
        protocol_reasons = {"unexpected-eof", "request-line-capacity", "request-sequence", "invalid-progress", "realm-capacity", "invalid-operation", "response-line-capacity"}
        failure = str(exc) if isinstance(exc, ValueError) and str(exc) in protocol_reasons else getattr(exc, "reason", type(exc).__name__)
        try:
            response = json.dumps({"id": sequence, "ok": False, "error": str(failure)}, separators=(",", ":")).encode() + b"\n"
            output_stream.write(response)
            output_stream.flush()
        except OSError:
            pass
        return 1
    finally:
        if sampler is not None:
            try:
                sampler.stop()
            except Exception:
                pass  # The failed protocol/stop response and exit retain failure.


if __name__ == "__main__":
    raise SystemExit(serve(sys.stdin.buffer, sys.stdout.buffer))
