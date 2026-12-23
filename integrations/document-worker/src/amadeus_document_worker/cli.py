"""CLI entry: worker protocol, one-click setup and diagnostics."""
from __future__ import annotations

import json
import sys
from typing import Any

from . import __version__
from .constants import PROTOCOL
from .setup_doctor import (
    DEFAULT_STARTUP_TIMEOUT,
    run_doctor,
    run_setup,
    run_verify,
)
from .worker import _write_json, run_worker

USAGE = (
    "Usage:\n"
    "  python -m amadeus_document_worker worker   Run stdio JSONL document worker\n"
    "  python -m amadeus_document_worker setup [--formats-lite|--base] [--dev]\n"
    "                                           [--venv-dir PATH] [--json] [--local] [--timeout SEC]\n"
    "  python -m amadeus_document_worker doctor [--json] [--local] [--timeout SEC]\n"
    "  python -m amadeus_document_worker verify [--json] [--local] [--timeout SEC]\n"
    "  python -m amadeus_document_worker --version\n"
)


def _emit_startup_error(message: str) -> int:
    error = {
        "event": "error",
        "protocol": PROTOCOL,
        "ok": False,
        "error": {"code": "INVALID_INPUT", "message": message},
    }
    try:
        _write_json(sys.stdout, error)
    except Exception:
        pass
    try:
        sys.stderr.write(message.rstrip("\n") + "\n")
        sys.stderr.flush()
    except Exception:
        pass
    return 2


def _print_json(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    sys.stdout.flush()


def _parse_timeout(raw: str, *, flag: str) -> float:
    try:
        value = float(raw)
    except ValueError as exc:
        raise ValueError(f"{flag} expects a number of seconds") from exc
    if not (0.1 <= value <= 3600.0):
        raise ValueError(f"{flag} must be between 0.1 and 3600 seconds")
    return value


def _parse_cli_options(
    args: list[str],
    *,
    allow_setup_flags: bool,
) -> dict[str, Any]:
    options: dict[str, Any] = {
        "json": False,
        "local": False,
        "dev": False,
        "formats_lite": True,
        "venv_dir": None,
        "timeout": None,
        "help": False,
    }
    saw_mode = False
    index = 0
    while index < len(args):
        arg = args[index]
        if arg in ("-h", "--help"):
            options["help"] = True
        elif arg == "--json":
            options["json"] = True
        elif arg == "--local":
            options["local"] = True
        elif allow_setup_flags and arg == "--dev":
            options["dev"] = True
        elif allow_setup_flags and arg == "--formats-lite":
            if saw_mode and options["formats_lite"] is False:
                raise ValueError("use either --base or --formats-lite, not both")
            options["formats_lite"] = True
            saw_mode = True
        elif allow_setup_flags and arg == "--base":
            if saw_mode and options["formats_lite"] is True and index > 0 and "--formats-lite" in args[:index]:
                raise ValueError("use either --base or --formats-lite, not both")
            options["formats_lite"] = False
            saw_mode = True
        elif arg == "--timeout":
            if index + 1 >= len(args):
                raise ValueError("--timeout requires a value")
            options["timeout"] = _parse_timeout(args[index + 1], flag="--timeout")
            index += 1
        elif arg.startswith("--timeout="):
            options["timeout"] = _parse_timeout(arg.split("=", 1)[1], flag="--timeout")
        elif allow_setup_flags and (arg == "--venv-dir" or arg.startswith("--venv-dir=")):
            if arg == "--venv-dir":
                if index + 1 >= len(args):
                    raise ValueError("--venv-dir requires a path")
                options["venv_dir"] = args[index + 1]
                index += 1
            else:
                value = arg.split("=", 1)[1]
                if not value:
                    raise ValueError("--venv-dir requires a path")
                options["venv_dir"] = value
        else:
            raise ValueError(f"unexpected argument: {arg}")
        index += 1
    # Detect conflicting setup mode flags regardless of order.
    if allow_setup_flags and "--base" in args and "--formats-lite" in args:
        raise ValueError("use either --base or --formats-lite, not both")
    return options


def _format_setup_text(result: dict[str, Any]) -> str:
    if result.get("ok"):
        lines = [
            f"document-worker setup: OK ({result.get('action')})",
            f"mode: {result.get('mode')} (dev: {'yes' if result.get('dev') else 'no'})",
            f"venv: {result.get('venvDir')}",
            f"python: {result.get('pythonVersion') or 'unknown'}",
        ]
        if result.get("message"):
            lines.append(str(result["message"]))
        return "\n".join(lines) + "\n"
    error = result.get("error") or {}
    lines = [
        "document-worker setup: FAILED",
        f"mode: {result.get('mode')} (dev: {'yes' if result.get('dev') else 'no'})",
        f"code: {error.get('code', 'SETUP_FAILED')}",
        f"reason: {error.get('message', 'unknown failure')}",
        f"hint: {error.get('hint', 'Re-run setup after fixing the cause.')}",
    ]
    tail = error.get("outputTail")
    if tail:
        lines.append("output (tail):")
        lines.append(str(tail))
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] in ("-h", "--help", "help"):
        sys.stdout.write(USAGE)
        sys.stdout.flush()
        return 0
    if args[0] in ("-V", "--version", "version"):
        sys.stdout.write(f"amadeus-document-worker {__version__} protocol={PROTOCOL}\n")
        sys.stdout.flush()
        return 0

    command = args[0]
    rest = args[1:]

    if command == "doctor":
        try:
            options = _parse_cli_options(rest, allow_setup_flags=False)
        except ValueError as exc:
            sys.stderr.write(f"doctor: {exc}\n{USAGE}")
            sys.stderr.flush()
            return 2
        if options["help"]:
            sys.stdout.write(USAGE)
            sys.stdout.flush()
            return 0
        timeout = options["timeout"] or DEFAULT_STARTUP_TIMEOUT
        report = run_doctor(local=options["local"], startup_timeout=timeout)
        _print_json(report)
        return 0

    if command == "verify":
        try:
            options = _parse_cli_options(rest, allow_setup_flags=False)
        except ValueError as exc:
            sys.stderr.write(f"verify: {exc}\n{USAGE}")
            sys.stderr.flush()
            return 2
        if options["help"]:
            sys.stdout.write(USAGE)
            sys.stdout.flush()
            return 0
        timeout = options["timeout"] or DEFAULT_STARTUP_TIMEOUT
        report = run_verify(local=options["local"], startup_timeout=timeout)
        _print_json(report)
        return 0 if report.get("ok") else 1

    if command == "setup":
        try:
            options = _parse_cli_options(rest, allow_setup_flags=True)
        except ValueError as exc:
            sys.stderr.write(f"setup: {exc}\n{USAGE}")
            sys.stderr.flush()
            return 2
        if options["help"]:
            sys.stdout.write(USAGE)
            sys.stdout.flush()
            return 0
        kwargs: dict[str, Any] = {
            "venv_dir": options["venv_dir"],
            "formats_lite": options["formats_lite"],
            "dev": options["dev"],
            "local": options["local"],
        }
        if options["timeout"] is not None:
            kwargs["timeout"] = options["timeout"]
        result = run_setup(**kwargs)
        if options["json"]:
            _print_json(result)
        elif result.get("ok"):
            sys.stdout.write(_format_setup_text(result))
            sys.stdout.flush()
        else:
            sys.stderr.write(_format_setup_text(result))
            sys.stderr.flush()
        return 0 if result.get("ok") else 1

    if command == "worker":
        if len(rest) > 0:
            return _emit_startup_error(f"unexpected worker arguments: {' '.join(rest)}")
        stdin_stream = getattr(sys.stdin, "buffer", None) or sys.stdin
        stdout_stream = getattr(sys.stdout, "buffer", None) or sys.stdout
        stderr_stream = getattr(sys.stderr, "buffer", None) or sys.stderr
        try:
            return run_worker(stdin_stream, stdout_stream, stderr_stream)
        except Exception as exc:  # pragma: no cover - last-resort startup failure
            error = {
                "event": "error",
                "protocol": PROTOCOL,
                "ok": False,
                "error": {"code": "INTERNAL_ERROR", "message": f"startup failed: {exc}"},
            }
            try:
                _write_json(stdout_stream, error)
            except Exception:
                pass
            try:
                stderr_stream.write(f"startup failed: {exc}\n".encode("utf-8", errors="replace"))
                stderr_stream.flush()
            except Exception:
                pass
            return 1

    sys.stderr.write(USAGE)
    sys.stderr.flush()
    return 2
