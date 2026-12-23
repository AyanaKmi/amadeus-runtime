"""Stdio JSONL worker speaking protocol amadeus-document-worker-1."""
from __future__ import annotations

import io
import json
import math
import os
import sys
import time
import traceback
from typing import Any, BinaryIO, Callable, TextIO

from .capabilities import get_capabilities
from .constants import PROTOCOL, SUPPORTED_FORMATS
from .converter import convert_request, extract_request
from .errors import WorkerError

StreamType = BinaryIO | TextIO


def _write_json(stream: StreamType, payload: dict[str, Any]) -> None:
    line = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    if isinstance(stream, io.TextIOBase) or isinstance(stream, io.StringIO):
        stream.write(line)
    else:
        stream.write(line.encode("utf-8"))
    stream.flush()


def _log(stream: StreamType, message: str) -> None:
    line = message.rstrip("\n") + "\n"
    if isinstance(stream, io.TextIOBase) or isinstance(stream, io.StringIO):
        stream.write(line)
    else:
        stream.write(line.encode("utf-8", errors="replace"))
    stream.flush()


def _reject_constant(value: str) -> Any:
    raise ValueError(f"non-standard JSON constant: {value}")


def _extract_valid_id(req: Any) -> Any:
    if not isinstance(req, dict):
        return None
    candidate = req.get("id")
    if isinstance(candidate, bool):
        return None
    if isinstance(candidate, (str, int)):
        return candidate
    if isinstance(candidate, float) and math.isfinite(candidate):
        return candidate
    return None


def _parse_envelope(req: Any) -> tuple[Any, str, dict[str, Any]]:
    if not isinstance(req, dict):
        raise WorkerError("INVALID_REQUEST", "request must be a JSON object")
    if "id" not in req:
        raise WorkerError("INVALID_REQUEST", "request is missing required field 'id'")
    req_id = req.get("id")
    if isinstance(req_id, bool) or not isinstance(req_id, (str, int, float)):
        raise WorkerError("INVALID_REQUEST", "id must be a string or a finite number")
    if isinstance(req_id, float) and not math.isfinite(req_id):
        raise WorkerError("INVALID_REQUEST", "id must be a finite number")
    method = req.get("method")
    if not isinstance(method, str) or not method:
        raise WorkerError("INVALID_REQUEST", "method must be a non-empty string")
    if "params" in req and req["params"] is not None:
        if not isinstance(req["params"], dict):
            raise WorkerError("INVALID_REQUEST", "params must be a JSON object")
        params = req["params"]
    else:
        params = {}
    return req_id, method, params


def _error_event(exc: WorkerError) -> dict[str, Any]:
    return {
        "event": "error",
        "protocol": PROTOCOL,
        "ok": False,
        "error": exc.to_dict(),
    }


def run_worker(
    input_stream: StreamType | None = None,
    output_stream: StreamType | None = None,
    error_stream: StreamType | None = None,
    *,
    capabilities_provider: Callable[[], dict[str, Any]] | None = None,
    convert_handler: Callable[[Any], dict[str, Any]] | None = None,
    extract_handler: Callable[[Any], dict[str, Any]] | None = None,
    pid: int | None = None,
) -> int:
    """Run one worker session until shutdown or EOF. Returns process exit code."""
    in_stream: StreamType = sys.stdin.buffer if input_stream is None and hasattr(sys.stdin, "buffer") else (sys.stdin if input_stream is None else input_stream)
    out_stream: StreamType = sys.stdout.buffer if output_stream is None and hasattr(sys.stdout, "buffer") else (sys.stdout if output_stream is None else output_stream)
    err_stream: StreamType = sys.stderr.buffer if error_stream is None and hasattr(sys.stderr, "buffer") else (sys.stderr if error_stream is None else error_stream)

    provider = capabilities_provider or get_capabilities
    handler = convert_handler or convert_request
    extractor = extract_handler or extract_request
    worker_pid = os.getpid() if pid is None else int(pid)
    started = time.monotonic()

    try:
        capabilities = provider()
    except WorkerError as exc:
        try:
            _write_json(out_stream, _error_event(exc))
        except Exception:
            pass
        _log(err_stream, f"[amadeus-document-worker] startup failed: {exc.code}: {exc.message}")
        return 1
    except Exception as exc:
        error = WorkerError(
            "INTERNAL_ERROR",
            f"startup failed: {type(exc).__name__}: {exc}",
        )
        try:
            _write_json(out_stream, _error_event(error))
        except Exception:
            pass
        _log(
            err_stream,
            f"[amadeus-document-worker] internal startup error: {exc}\n{traceback.format_exc()}",
        )
        return 1

    try:
        _write_json(
            out_stream,
            {
                "event": "ready",
                "protocol": PROTOCOL,
                "capabilities": capabilities,
                "pid": worker_pid,
            },
        )
    except Exception as exc:
        _log(err_stream, f"[amadeus-document-worker] failed to write ready event: {exc}")
        return 1

    _log(
        err_stream,
        f"[amadeus-document-worker] ready pid={worker_pid} protocol={PROTOCOL}",
    )

    try:
        for raw_line in in_stream:
            if isinstance(raw_line, bytes):
                try:
                    line = raw_line.decode("utf-8")
                except UnicodeDecodeError as exc:
                    error = WorkerError(
                        "INVALID_JSON",
                        f"request line is not valid UTF-8: {exc.reason}",
                    )
                    _write_json(out_stream, {"id": None, "ok": False, "error": error.to_dict()})
                    _log(err_stream, f"[amadeus-document-worker] request error: {error.code}: {error.message}")
                    continue
            else:
                line = raw_line

            line = line.strip()
            if line.startswith("\ufeff"):
                line = line[1:].strip()
            if not line:
                continue

            req: Any = None
            req_id: Any = None
            try:
                try:
                    req = json.loads(line, parse_constant=_reject_constant)
                except (json.JSONDecodeError, ValueError) as exc:
                    raise WorkerError("INVALID_JSON", f"invalid JSON: {exc}") from exc

                if not isinstance(req, dict):
                    raise WorkerError("INVALID_REQUEST", "request must be a JSON object")

                req_id, method, params = _parse_envelope(req)

                if method == "health":
                    formats = capabilities.get("formats", {}) if isinstance(capabilities, dict) else {}
                    result = {
                        "status": "ready",
                        "protocol": PROTOCOL,
                        "pid": worker_pid,
                        "uptimeMs": round((time.monotonic() - started) * 1000.0, 3),
                        "formats": {
                            fmt: bool(formats.get(fmt, {}).get("available", False))
                            for fmt in SUPPORTED_FORMATS
                        },
                    }
                    _write_json(out_stream, {"id": req_id, "ok": True, "result": result})
                elif method == "capabilities":
                    _write_json(out_stream, {"id": req_id, "ok": True, "result": capabilities})
                elif method == "convert":
                    result = handler(params)
                    _write_json(out_stream, {"id": req_id, "ok": True, "result": result})
                elif method == "extract":
                    result = extractor(params)
                    _write_json(out_stream, {"id": req_id, "ok": True, "result": result})
                elif method == "shutdown":
                    _write_json(
                        out_stream,
                        {"id": req_id, "ok": True, "result": {"shuttingDown": True}},
                    )
                    _log(err_stream, "[amadeus-document-worker] shutdown requested")
                    return 0
                else:
                    raise WorkerError("UNKNOWN_METHOD", f"unknown method: {method}")

            except WorkerError as exc:
                response_id = req_id if req_id is not None else _extract_valid_id(req)
                _write_json(
                    out_stream,
                    {"id": response_id, "ok": False, "error": exc.to_dict()},
                )
                _log(err_stream, f"[amadeus-document-worker] request error: {exc.code}: {exc.message}")
            except Exception as exc:
                response_id = req_id if req_id is not None else _extract_valid_id(req)
                _write_json(
                    out_stream,
                    {
                        "id": response_id,
                        "ok": False,
                        "error": {
                            "code": "INTERNAL_ERROR",
                            "message": f"internal worker error: {type(exc).__name__}: {exc}",
                        },
                    },
                )
                _log(
                    err_stream,
                    f"[amadeus-document-worker] internal error: {exc}\n{traceback.format_exc()}",
                )
    except KeyboardInterrupt:  # pragma: no cover - signal path
        _log(err_stream, "[amadeus-document-worker] interrupted")
        return 130

    return 0
