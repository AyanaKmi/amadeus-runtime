"""One-click setup, redacted diagnostics and worker verification.

This module intentionally uses the Python standard library only so that it can
run in a base installation (no MarkItDown/format dependencies) and bootstrap a
project-local virtual environment without touching the system interpreter.
"""
from __future__ import annotations

import importlib.metadata
import importlib.util
import json
import os
import platform
import queue
import re
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from .capabilities import DEPENDENCY_SPECS, get_capabilities
from .constants import PROTOCOL, SUPPORTED_FORMATS

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_VENV_DIR = PROJECT_ROOT / ".venv"
MIN_PYTHON = (3, 11)
MIN_PYTHON_TEXT = "3.11"
MARKITDOWN_VERSION = "0.1.10"
MARKITDOWN_PIN = f"markitdown=={MARKITDOWN_VERSION}"
DEFAULT_STARTUP_TIMEOUT = 10.0
DEFAULT_REQUEST_TIMEOUT = 5.0
DEFAULT_INSTALL_TIMEOUT = 600.0
_TAIL_LIMIT = 16 * 1024

_PROBE_SCRIPT = r"""
import importlib.metadata as md
import importlib.util as iu
import json
import platform
import sys

res = {
    "pythonVersion": platform.python_version(),
    "pythonOk": sys.version_info[:2] >= (3, 11),
}
try:
    dist_version = md.version("amadeus-document-worker")
except Exception:
    dist_version = None
res["projectInstalled"] = dist_version is not None
res["projectVersion"] = dist_version
try:
    from amadeus_document_worker.capabilities import get_capabilities

    caps = get_capabilities()
    formats = {}
    mismatches = []
    for name, info in caps.get("formats", {}).items():
        formats[name] = {
            "available": bool(info.get("available")),
            "missing": list(info.get("missing", [])),
        }
        for dep, status in (info.get("dependencies") or {}).items():
            expected = status.get("expectedVersion")
            if expected and status.get("installed") and not status.get("versionMatches", True):
                mismatches.append(f"{dep}:{status.get('version')}")
    res["formats"] = formats
    res["versionMismatches"] = sorted(set(mismatches))
    pdf_deps = (caps.get("formats", {}).get("pdf", {}) or {}).get("dependencies", {}) or {}
    res["markitdownVersion"] = (pdf_deps.get("markitdown") or {}).get("version")
except Exception as exc:
    res["formats"] = {}
    res["versionMismatches"] = []
    res["capabilitiesError"] = type(exc).__name__
res["pytestInstalled"] = iu.find_spec("pytest") is not None
print(json.dumps(res))
""".strip()


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def _hidden_process_kwargs() -> dict[str, Any]:
    if os.name == "nt":
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        if flags:
            return {"creationflags": flags}
    return {}


def _python_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = os.environ.copy()
    env.setdefault("PYTHONUTF8", "1")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    if extra:
        env.update(extra)
    return env


def _pip_env() -> dict[str, str]:
    return _python_env(
        {
            "PIP_DISABLE_PIP_VERSION_CHECK": "1",
            "PIP_NO_INPUT": "1",
        }
    )


def run_process(
    cmd: list[str],
    *,
    timeout: float,
    cwd: str | None = None,
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Run a command with captured output; never raises for launch/timeout."""
    started = time.perf_counter()
    try:
        completed = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=cwd,
            env=env,
            timeout=timeout,
            encoding="utf-8",
            errors="replace",
            **_hidden_process_kwargs(),
        )
        return {
            "exitCode": completed.returncode,
            "stdout": completed.stdout or "",
            "stderr": completed.stderr or "",
            "timedOut": False,
            "durationMs": round((time.perf_counter() - started) * 1000.0, 3),
            "launchError": None,
        }
    except subprocess.TimeoutExpired as exc:
        stdout = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        stderr = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return {
            "exitCode": None,
            "stdout": stdout,
            "stderr": stderr,
            "timedOut": True,
            "durationMs": round((time.perf_counter() - started) * 1000.0, 3),
            "launchError": None,
        }
    except (OSError, ValueError) as exc:
        return {
            "exitCode": None,
            "stdout": "",
            "stderr": "",
            "timedOut": False,
            "durationMs": round((time.perf_counter() - started) * 1000.0, 3),
            "launchError": f"{type(exc).__name__}: {exc}",
        }


def venv_python_path(venv_dir: Path) -> Path:
    if os.name == "nt":
        return venv_dir / "Scripts" / "python.exe"
    return venv_dir / "bin" / "python"


def _local_needles() -> list[str]:
    candidates = {
        str(PROJECT_ROOT),
        str(PROJECT_ROOT).replace("\\", "/"),
        str(DEFAULT_VENV_DIR),
        str(DEFAULT_VENV_DIR).replace("\\", "/"),
        sys.executable,
        sys.prefix,
        sys.base_prefix,
    }
    try:
        home = str(Path.home())
        if home and home not in ("/", "\\"):
            candidates.add(home)
            candidates.add(home.replace("\\", "/"))
    except Exception:
        pass
    return sorted((item for item in candidates if item and len(item) > 2), key=len, reverse=True)


_WIN_PATH_RE = re.compile(r"(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s'\"<>|,;]+")
_POSIX_PATH_RE = re.compile(r"(?<![\w:])/(?:[^\s'\"<>|,;]+)")
_TRACEBACK_LINE_RE = re.compile(r"Traceback \(most recent call last\):.*\Z", re.DOTALL)


def sanitize_text(text: str, *, local: bool = False, extra_needles: list[str] | None = None) -> str:
    """Remove local absolute paths and stack traces from diagnostic text."""
    if not isinstance(text, str):
        text = str(text)
    if local:
        return text
    value = text
    needles = list(extra_needles or []) + _local_needles()
    for needle in sorted(set(needles), key=len, reverse=True):
        if needle and needle in value:
            pattern = re.compile(re.escape(needle) + r"(?:[\\/][^\s'\"<>|,;]*)?")
            value = pattern.sub("<local-path>", value)
    value = _TRACEBACK_LINE_RE.sub("", value)
    value = _WIN_PATH_RE.sub("<path>", value)
    value = _POSIX_PATH_RE.sub("<path>", value)
    value = value.replace("\r\n", "\n").strip()
    if len(value) > 1200:
        value = value[:1200] + "..."
    return value


def _tail(text: str, *, local: bool = False, lines: int = 12) -> str:
    cleaned = sanitize_text(text or "", local=local)
    rows = [row for row in cleaned.splitlines() if row.strip()]
    return "\n".join(rows[-lines:])[-_TAIL_LIMIT:]


def classify_install_failure(output: str) -> dict[str, str]:
    """Map pip output to an actionable, sanitized failure reason."""
    lowered = (output or "").lower()
    if any(token in lowered for token in ("access is denied", "permission denied", "winerror 5", "errno 13")):
        return {
            "code": "PERMISSION_DENIED",
            "message": "pip could not write to the target virtual environment.",
            "hint": "Close processes using the environment or choose a writable --venv-dir, then re-run setup.",
        }
    if any(token in lowered for token in ("no space left on device", "winerror 112", "not enough space")):
        return {
            "code": "DISK_FULL",
            "message": "Not enough disk space to install the document worker environment.",
            "hint": "Free disk space or choose another --venv-dir, then re-run setup.",
        }
    if "hatchling" in lowered and any(
        token in lowered
        for token in (
            "no matching distribution",
            "could not find a version",
            "failed to build",
            "no module named",
            "could not build",
        )
    ):
        return {
            "code": "BUILD_BACKEND_UNAVAILABLE",
            "message": "pip could not obtain or run the hatchling build backend.",
            "hint": "Check package index/network access (or pre-seed the build backend wheel), then retry.",
        }
    if any(
        token in lowered
        for token in (
            "could not find a version",
            "no matching distribution",
            "name resolution",
            "failed to establish a new connection",
            "temporary failure in name resolution",
            "newconnectionerror",
            "connecterror",
            "proxyerror",
            "getaddrinfo failed",
            "read timed out",
            "sslerror",
            "connection aborted",
        )
    ):
        return {
            "code": "NETWORK_UNAVAILABLE",
            "message": "pip could not reach the package index to fetch dependencies.",
            "hint": "Check network/proxy/pip index configuration, then re-run setup.",
        }
    if "requires-python" in lowered or "requires a different python" in lowered:
        return {
            "code": "PYTHON_VERSION_UNSUPPORTED",
            "message": "A dependency rejected this Python version.",
            "hint": "Use Python 3.11 or newer (3.12/3.13 recommended), then re-run setup.",
        }
    return {
        "code": "PIP_INSTALL_FAILED",
        "message": "pip install failed while preparing the document worker environment.",
        "hint": "Inspect the pip output, fix the cause, then re-run setup.",
    }


# ---------------------------------------------------------------------------
# Environment probes
# ---------------------------------------------------------------------------


def probe_environment(python_exe: str | Path = sys.executable, *, timeout: float = 20.0) -> dict[str, Any]:
    """Inspect another interpreter without importing heavy format packages."""
    result = run_process(
        [str(python_exe), "-c", _PROBE_SCRIPT],
        timeout=timeout,
        env=_python_env(),
    )
    if result["launchError"]:
        return {
            "probeOk": False,
            "probeError": result["launchError"],
            "pythonOk": False,
            "projectInstalled": False,
            "formats": {},
            "versionMismatches": [],
            "pytestInstalled": False,
        }
    if result["timedOut"]:
        return {
            "probeOk": False,
            "probeError": "probe timed out",
            "pythonOk": False,
            "projectInstalled": False,
            "formats": {},
            "versionMismatches": [],
            "pytestInstalled": False,
        }
    parsed: dict[str, Any] | None = None
    for line in reversed(result["stdout"].splitlines()):
        stripped = line.strip()
        if stripped.startswith("{") and stripped.endswith("}"):
            try:
                parsed = json.loads(stripped)
            except json.JSONDecodeError:
                parsed = None
            if parsed is not None:
                break
    if not isinstance(parsed, dict):
        return {
            "probeOk": False,
            "probeError": "probe returned no JSON",
            "pythonOk": False,
            "projectInstalled": False,
            "formats": {},
            "versionMismatches": [],
            "pytestInstalled": False,
        }
    parsed["probeOk"] = True
    return parsed


def environment_issues(
    probe: dict[str, Any],
    *,
    formats_lite: bool,
    dev: bool,
) -> list[str]:
    issues: list[str] = []
    if not probe.get("probeOk", False):
        issues.append("python probe failed")
        return issues
    if not probe.get("pythonOk", False):
        issues.append(f"Python >= {MIN_PYTHON_TEXT} is required")
    if not probe.get("projectInstalled", False):
        issues.append("amadeus-document-worker is not installed in this environment")
    if formats_lite:
        formats = probe.get("formats") or {}
        for fmt in SUPPORTED_FORMATS:
            info = formats.get(fmt) or {}
            if not info.get("available", False):
                missing = list(info.get("missing") or [])
                issues.append(f"{fmt} dependencies missing: {', '.join(missing) if missing else 'unknown'}")
        for mismatch in probe.get("versionMismatches") or []:
            issues.append(f"dependency version mismatch: {mismatch}")
        if probe.get("markitdownVersion") != MARKITDOWN_VERSION and "formats" in probe:
            issues.append(f"markitdown {MARKITDOWN_VERSION} is required")
    if dev and not probe.get("pytestInstalled", False):
        issues.append("pytest is not installed")
    return issues


def environment_is_healthy(probe: dict[str, Any], *, formats_lite: bool, dev: bool) -> bool:
    return not environment_issues(probe, formats_lite=formats_lite, dev=dev)


def plan_setup_commands(
    python_exe: str | Path,
    *,
    formats_lite: bool,
    dev: bool,
) -> list[dict[str, Any]]:
    """Return the canonical pip commands for the requested install profile."""
    prefix = [str(python_exe), "-m", "pip", "install"]
    if not formats_lite:
        spec = ".[dev]" if dev else "."
        return [{"name": "editable-base", "command": [*prefix, "-e", spec]}]
    extras = "[formats-lite,dev]" if dev else "[formats-lite]"
    return [
        {"name": "markitdown-no-deps", "command": [*prefix, "--no-deps", MARKITDOWN_PIN]},
        {"name": "editable-formats", "command": [*prefix, "-e", f".{extras}"]},
    ]


# ---------------------------------------------------------------------------
# Setup
# ---------------------------------------------------------------------------


def run_setup(
    *,
    venv_dir: str | Path | None = None,
    formats_lite: bool = True,
    dev: bool = False,
    local: bool = False,
    timeout: float = DEFAULT_INSTALL_TIMEOUT,
    python_exe: str | Path | None = None,
) -> dict[str, Any]:
    """Create/repair a project-local venv and install the requested profile."""
    started = time.perf_counter()
    mode = "formats-lite" if formats_lite else "base"
    target = DEFAULT_VENV_DIR if venv_dir is None else Path(venv_dir).expanduser()
    if not target.is_absolute():
        target = Path.cwd() / target
    try:
        target = target.resolve()
    except OSError:
        pass
    bootstrap = str(python_exe or sys.executable)

    base_result: dict[str, Any] = {
        "ok": False,
        "action": "failed",
        "mode": mode,
        "dev": bool(dev),
        "venvDir": str(target),
        "created": False,
        "steps": [],
        "durationMs": 0.0,
    }

    if target.exists() and target.is_file():
        base_result["error"] = {
            "code": "VENV_PATH_INVALID",
            "message": "--venv-dir points to a file, not a directory.",
            "hint": "Choose a directory path for --venv-dir, then re-run setup.",
        }
        base_result["durationMs"] = round((time.perf_counter() - started) * 1000.0, 3)
        return base_result

    version_check = run_process(
        [
            bootstrap,
            "-c",
            "import sys; print('%d.%d.%d' % sys.version_info[:3]); sys.exit(0 if sys.version_info[:2] >= (3, 11) else 1)",
        ],
        timeout=15.0,
        env=_python_env(),
    )
    if version_check["launchError"]:
        base_result["error"] = {
            "code": "PYTHON_NOT_FOUND",
            "message": "The bootstrap Python interpreter could not be launched.",
            "hint": "Install Python 3.11+ or pass a valid --python path, then re-run setup.",
        }
        base_result["durationMs"] = round((time.perf_counter() - started) * 1000.0, 3)
        return base_result
    if version_check["timedOut"] or version_check["exitCode"] != 0:
        found = (version_check["stdout"] or "").strip().splitlines()
        base_result["error"] = {
            "code": "PYTHON_TOO_OLD",
            "message": f"Python >= {MIN_PYTHON_TEXT} is required to create the worker environment"
            + (f" (found {found[-1]})" if found else ""),
            "hint": "Install Python 3.11 or newer, then re-run setup.",
        }
        base_result["durationMs"] = round((time.perf_counter() - started) * 1000.0, 3)
        return base_result

    venv_python = venv_python_path(target)
    created = False
    if not venv_python.is_file():
        create = run_process(
            [bootstrap, "-m", "venv", str(target)],
            timeout=timeout,
            env=_python_env(),
        )
        if create["launchError"] or create["timedOut"] or create["exitCode"] != 0 or not venv_python.is_file():
            reason = classify_install_failure(create["stdout"] + "\n" + create["stderr"])
            if create["timedOut"]:
                reason = {
                    "code": "VENV_CREATE_TIMEOUT",
                    "message": f"Creating the virtual environment exceeded {timeout:g}s.",
                    "hint": "Check disk speed/permissions or choose another --venv-dir, then retry.",
                }
            base_result["error"] = {
                **reason,
                "message": f"Could not create virtual environment: {reason['message']}",
                "outputTail": _tail(create["stdout"] + "\n" + create["stderr"], local=local),
            }
            base_result["durationMs"] = round((time.perf_counter() - started) * 1000.0, 3)
            return base_result
        created = True

    base_result["created"] = created
    probe = probe_environment(venv_python)
    if not probe.get("probeOk", False):
        base_result["error"] = {
            "code": "VENV_PYTHON_UNUSABLE",
            "message": "The target virtual environment Python could not be executed.",
            "hint": "Remove or repair the broken environment, or choose another --venv-dir.",
        }
        base_result["durationMs"] = round((time.perf_counter() - started) * 1000.0, 3)
        return base_result

    if environment_is_healthy(probe, formats_lite=formats_lite, dev=dev):
        base_result.update(
            {
                "ok": True,
                "action": "skipped",
                "pythonVersion": probe.get("pythonVersion"),
                "projectInstalled": True,
                "message": "Environment already healthy; installation skipped.",
                "durationMs": round((time.perf_counter() - started) * 1000.0, 3),
            }
        )
        return base_result

    for plan in plan_setup_commands(venv_python, formats_lite=formats_lite, dev=dev):
        command = plan["command"]
        result = run_process(command, timeout=timeout, cwd=str(PROJECT_ROOT), env=_pip_env())
        output = (result["stdout"] or "") + "\n" + (result["stderr"] or "")
        step: dict[str, Any] = {
            "name": plan["name"],
            "command": " ".join(command),
            "exitCode": result["exitCode"],
            "timedOut": result["timedOut"],
            "durationMs": result["durationMs"],
        }
        base_result["steps"].append(step)
        if result["timedOut"] or result["launchError"] or result["exitCode"] != 0:
            if result["timedOut"]:
                reason = {
                    "code": "INSTALL_TIMEOUT",
                    "message": f"pip install exceeded {timeout:g}s.",
                    "hint": "Check network/disk speed or re-run setup to resume the installation.",
                }
            elif result["launchError"]:
                reason = {
                    "code": "PIP_LAUNCH_FAILED",
                    "message": "pip could not be launched inside the target virtual environment.",
                    "hint": "Recreate the environment with setup --venv-dir <new path>, then retry.",
                }
            else:
                reason = classify_install_failure(output)
            base_result["error"] = {
                **reason,
                "step": plan["name"],
                "outputTail": _tail(output, local=local),
            }
            base_result["pythonVersion"] = probe.get("pythonVersion")
            base_result["durationMs"] = round((time.perf_counter() - started) * 1000.0, 3)
            return base_result

    final_probe = probe_environment(venv_python)
    issues = environment_issues(final_probe, formats_lite=formats_lite, dev=dev)
    if issues:
        base_result["error"] = {
            "code": "SETUP_INCOMPLETE",
            "message": "Installation commands finished but the environment is still incomplete.",
            "hint": "Re-run setup; if the problem persists, run doctor --json and check network/index access.",
            "issues": issues,
        }
        base_result["pythonVersion"] = final_probe.get("pythonVersion")
        base_result["durationMs"] = round((time.perf_counter() - started) * 1000.0, 3)
        return base_result

    base_result.update(
        {
            "ok": True,
            "action": "installed" if created else "repaired",
            "pythonVersion": final_probe.get("pythonVersion"),
            "projectInstalled": True,
            "message": (
                "Created the virtual environment and installed the requested profile."
                if created
                else "Repaired the existing virtual environment for the requested profile."
            ),
            "durationMs": round((time.perf_counter() - started) * 1000.0, 3),
        }
    )
    return base_result


# ---------------------------------------------------------------------------
# Worker process probe (startup / health / capabilities / shutdown)
# ---------------------------------------------------------------------------


class _ProbeTimeout(Exception):
    pass


class _StdoutReader:
    def __init__(self, stream: Any) -> None:
        self._stream = stream
        self._queue: queue.Queue[Any] = queue.Queue()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self) -> None:
        try:
            while True:
                line = self._stream.readline()
                if not line:
                    break
                self._queue.put(line)
        except Exception as exc:  # pragma: no cover - defensive
            self._queue.put(exc)
        finally:
            self._queue.put(None)

    def read_json(self, timeout: float) -> tuple[bool, Any]:
        deadline = time.monotonic() + max(0.05, timeout)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _ProbeTimeout()
            try:
                item = self._queue.get(timeout=remaining)
            except queue.Empty:
                raise _ProbeTimeout() from None
            if item is None:
                return False, None
            if isinstance(item, Exception):
                return False, None
            text = item.decode("utf-8", "replace") if isinstance(item, bytes) else str(item)
            text = text.strip()
            if not text:
                continue
            try:
                return True, json.loads(text)
            except json.JSONDecodeError:
                return True, {"_nonJson": True}


def _drain_stderr(stream: Any, bucket: list[str]) -> None:
    try:
        while True:
            chunk = stream.readline()
            if not chunk:
                break
            text = chunk.decode("utf-8", "replace") if isinstance(chunk, bytes) else str(chunk)
            bucket.append(text)
            if sum(len(part) for part in bucket) > _TAIL_LIMIT:
                joined = "".join(bucket)[-_TAIL_LIMIT:]
                bucket[:] = [joined]
    except Exception:
        pass


def _write_request(proc: subprocess.Popen[bytes], payload: dict[str, Any]) -> None:
    assert proc.stdin is not None
    proc.stdin.write((json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"))
    proc.stdin.flush()


def _cleanup_worker(proc: subprocess.Popen[bytes]) -> None:
    try:
        if proc.stdin is not None and not proc.stdin.closed:
            proc.stdin.close()
    except OSError:
        pass
    if proc.poll() is None:
        try:
            proc.terminate()
        except OSError:
            pass
        try:
            proc.wait(timeout=1.5)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
            except OSError:
                pass
            try:
                proc.wait(timeout=2.0)
            except Exception:
                pass
    for stream in (proc.stdout, proc.stderr):
        try:
            if stream is not None:
                stream.close()
        except OSError:
            pass


def probe_worker(
    *,
    python_exe: str | Path | None = None,
    startup_timeout: float = DEFAULT_STARTUP_TIMEOUT,
    request_timeout: float = DEFAULT_REQUEST_TIMEOUT,
) -> dict[str, Any]:
    """Launch `python -m amadeus_document_worker worker` and exercise the protocol."""
    exe = str(python_exe or sys.executable)
    result: dict[str, Any] = {
        "ok": False,
        "ready": False,
        "health": False,
        "capabilities": False,
        "shutdown": False,
        "protocol": None,
        "pid": None,
        "startupMs": None,
        "shutdownMs": None,
        "exitCode": None,
        "errors": [],
        "stderrTail": "",
    }
    started_all = time.perf_counter()
    try:
        proc = subprocess.Popen(
            [exe, "-m", "amadeus_document_worker", "worker"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=_python_env(),
            **_hidden_process_kwargs(),
        )
    except (OSError, ValueError) as exc:
        result["errors"].append(
            {
                "code": "WORKER_LAUNCH_FAILED",
                "message": f"Worker interpreter could not be launched ({type(exc).__name__}).",
            }
        )
        return result

    stdout_reader = _StdoutReader(proc.stdout)
    stderr_chunks: list[str] = []
    stderr_thread = threading.Thread(target=_drain_stderr, args=(proc.stderr, stderr_chunks), daemon=True)
    stderr_thread.start()

    def add_error(code: str, message: str) -> None:
        result["errors"].append({"code": code, "message": message})

    try:
        launch_started = time.perf_counter()
        try:
            got, event = stdout_reader.read_json(startup_timeout)
        except _ProbeTimeout:
            add_error("WORKER_START_TIMEOUT", f"Worker did not emit a ready event within {startup_timeout:g}s.")
            _cleanup_worker(proc)
            result["exitCode"] = proc.returncode
            result["stderrTail"] = "".join(stderr_chunks)[-_TAIL_LIMIT:]
            return result
        if not got:
            code = proc.poll()
            if code is None:
                try:
                    code = proc.wait(timeout=0.4)
                except subprocess.TimeoutExpired:
                    code = proc.poll()
            stderr_text = "".join(stderr_chunks)
            result["exitCode"] = code
            if isinstance(event, dict) and event.get("event") == "error":
                inner = event.get("error") if isinstance(event.get("error"), dict) else {}
                add_error("WORKER_START_FAILED", f"Worker reported startup error {inner.get('code', 'UNKNOWN')}.")
            elif "no module named" in stderr_text.lower():
                add_error("MODULE_NOT_IMPORTABLE", "Worker Python could not import amadeus_document_worker.")
            else:
                add_error("WORKER_EXITED_EARLY", f"Worker exited before ready (exit code {code}).")
            _cleanup_worker(proc)
            result["stderrTail"] = "".join(stderr_chunks)[-_TAIL_LIMIT:]
            return result

        result["startupMs"] = round((time.perf_counter() - launch_started) * 1000.0, 3)
        if isinstance(event, dict) and event.get("event") == "error":
            inner = event.get("error") if isinstance(event.get("error"), dict) else {}
            add_error("WORKER_START_FAILED", f"Worker reported startup error {inner.get('code', 'UNKNOWN')}.")
            _cleanup_worker(proc)
            result["exitCode"] = proc.returncode
            result["stderrTail"] = "".join(stderr_chunks)[-_TAIL_LIMIT:]
            return result
        if not isinstance(event, dict) or event.get("event") != "ready":
            add_error("WORKER_PROTOCOL_ERROR", "Worker did not emit a valid ready event.")
            _cleanup_worker(proc)
            result["exitCode"] = proc.returncode
            result["stderrTail"] = "".join(stderr_chunks)[-_TAIL_LIMIT:]
            return result
        result["protocol"] = event.get("protocol")
        result["pid"] = event.get("pid")
        if event.get("protocol") != PROTOCOL:
            add_error("PROTOCOL_MISMATCH", f"Worker protocol {event.get('protocol')!r} does not match {PROTOCOL!r}.")
        elif not isinstance(event.get("capabilities"), dict) or not isinstance(event.get("pid"), int):
            add_error("WORKER_PROTOCOL_ERROR", "Worker ready event is missing capabilities or pid.")
        else:
            result["ready"] = True

        if result["ready"]:
            # health
            try:
                _write_request(proc, {"id": "doctor-health", "method": "health", "params": {}})
                got, resp = stdout_reader.read_json(request_timeout)
            except (_ProbeTimeout, OSError, ValueError):
                got, resp = False, None
                add_error("HEALTH_TIMEOUT", f"Worker health request timed out after {request_timeout:g}s.")
            if got:
                ok = isinstance(resp, dict) and resp.get("id") == "doctor-health" and resp.get("ok") is True
                payload = resp.get("result") if isinstance(resp, dict) else None
                if ok and isinstance(payload, dict) and payload.get("status") == "ready" and payload.get("protocol") == PROTOCOL:
                    result["health"] = True
                else:
                    add_error("HEALTH_FAILED", "Worker health response was not ready.")
            elif not result["errors"]:
                add_error("HEALTH_FAILED", "Worker closed stdout during health request.")

            # capabilities
            got_caps, caps_resp = False, None
            try:
                _write_request(proc, {"id": "doctor-capabilities", "method": "capabilities", "params": {}})
                got_caps, caps_resp = stdout_reader.read_json(request_timeout)
            except (_ProbeTimeout, OSError, ValueError):
                add_error("CAPABILITIES_TIMEOUT", f"Worker capabilities request timed out after {request_timeout:g}s.")
            if got_caps:
                caps_ok = (
                    isinstance(caps_resp, dict)
                    and caps_resp.get("id") == "doctor-capabilities"
                    and caps_resp.get("ok") is True
                    and isinstance(caps_resp.get("result"), dict)
                    and caps_resp.get("result", {}).get("protocol") == PROTOCOL
                )
                if caps_ok:
                    result["capabilities"] = True
                else:
                    add_error("CAPABILITIES_FAILED", "Worker capabilities response was invalid.")
            elif not any(err["code"] == "CAPABILITIES_TIMEOUT" for err in result["errors"]):
                add_error("CAPABILITIES_FAILED", "Worker closed stdout during capabilities request.")

            # shutdown
            shutdown_started = time.perf_counter()
            got_shutdown, shutdown_resp = False, None
            try:
                _write_request(proc, {"id": "doctor-shutdown", "method": "shutdown", "params": {}})
                got_shutdown, shutdown_resp = stdout_reader.read_json(request_timeout)
            except (_ProbeTimeout, OSError, ValueError):
                add_error("SHUTDOWN_TIMEOUT", f"Worker shutdown response timed out after {request_timeout:g}s.")
            response_ok = (
                got_shutdown
                and isinstance(shutdown_resp, dict)
                and shutdown_resp.get("id") == "doctor-shutdown"
                and shutdown_resp.get("ok") is True
                and isinstance(shutdown_resp.get("result"), dict)
                and shutdown_resp["result"].get("shuttingDown") is True
            )
            if got_shutdown and not response_ok and not any(
                err["code"] == "SHUTDOWN_TIMEOUT" for err in result["errors"]
            ):
                add_error("SHUTDOWN_FAILED", "Worker shutdown response was invalid.")
            try:
                exit_code = proc.wait(timeout=request_timeout)
            except subprocess.TimeoutExpired:
                add_error("SHUTDOWN_TIMEOUT", f"Worker did not exit within {request_timeout:g}s after shutdown.")
                exit_code = None
                _cleanup_worker(proc)
            result["shutdownMs"] = round((time.perf_counter() - shutdown_started) * 1000.0, 3)
            result["exitCode"] = proc.returncode if proc.returncode is not None else exit_code
            if response_ok and exit_code == 0:
                result["shutdown"] = True
            elif response_ok and exit_code not in (0, None):
                add_error("SHUTDOWN_FAILED", f"Worker exited with code {exit_code} after shutdown.")

        if proc.poll() is None:
            _cleanup_worker(proc)
        result["exitCode"] = proc.returncode if proc.returncode is not None else result["exitCode"]
    except Exception as exc:  # pragma: no cover - defensive
        add_error("WORKER_PROBE_FAILED", f"Worker probe failed ({type(exc).__name__}).")
        _cleanup_worker(proc)
    finally:
        try:
            if proc.stdin is not None and not proc.stdin.closed:
                proc.stdin.close()
        except OSError:
            pass
        try:
            stderr_thread.join(timeout=0.5)
        except Exception:
            pass
        result["stderrTail"] = "".join(stderr_chunks)[-_TAIL_LIMIT:]

    result["durationMs"] = round((time.perf_counter() - started_all) * 1000.0, 3)
    result["ok"] = bool(result["ready"] and result["health"] and result["capabilities"] and result["shutdown"])
    return result


def _public_probe(probe: dict[str, Any], *, local: bool) -> dict[str, Any]:
    public = {
        "checked": True,
        "ok": bool(probe.get("ok")),
        "ready": bool(probe.get("ready")),
        "health": bool(probe.get("health")),
        "capabilities": bool(probe.get("capabilities")),
        "shutdown": bool(probe.get("shutdown")),
        "protocol": probe.get("protocol"),
        "pid": probe.get("pid"),
        "startupMs": probe.get("startupMs"),
        "shutdownMs": probe.get("shutdownMs"),
        "exitCode": probe.get("exitCode"),
        "errors": [
            {
                "code": item.get("code", "WORKER_PROBE_FAILED"),
                "message": sanitize_text(str(item.get("message", "")), local=local),
            }
            for item in probe.get("errors", [])
            if isinstance(item, dict)
        ],
        "error": None,
    }
    if public["errors"]:
        first = probe.get("errors", [])[0]
        if isinstance(first, dict):
            public["error"] = {
                "code": first.get("code", "WORKER_PROBE_FAILED"),
                "message": sanitize_text(str(first.get("message", "")), local=local),
            }
    if local:
        public["stderrTail"] = sanitize_text(str(probe.get("stderrTail", ""))[-2000:], local=True)
    return public


# ---------------------------------------------------------------------------
# Doctor
# ---------------------------------------------------------------------------


def _directory_bytes(path: Path) -> int:
    total = 0
    try:
        if not path.exists():
            return 0
        stack = [path]
        while stack:
            current = stack.pop()
            try:
                with os.scandir(current) as entries:
                    for entry in entries:
                        try:
                            if entry.is_symlink():
                                continue
                            if entry.is_file(follow_symlinks=False):
                                total += entry.stat(follow_symlinks=False).st_size
                            elif entry.is_dir(follow_symlinks=False):
                                stack.append(Path(entry.path))
                        except OSError:
                            continue
            except OSError:
                continue
    except Exception:
        pass
    return total


def _distribution_files_bytes() -> int:
    total = 0
    names = [spec[1] for spec in DEPENDENCY_SPECS.values()] + ["amadeus-document-worker"]
    for name in names:
        try:
            dist = importlib.metadata.distribution(name)
            files = dist.files or []
        except Exception:
            continue
        for entry in files:
            try:
                path = Path(dist.locate_file(entry))
                if path.is_file():
                    total += path.stat().st_size
            except Exception:
                continue
    return total


def _install_size(active_venv: bool, project_python_present: bool) -> dict[str, Any]:
    if active_venv and (Path(sys.prefix) / "pyvenv.cfg").is_file():
        size = _directory_bytes(Path(sys.prefix))
        scope = "active-venv"
    elif project_python_present:
        size = _directory_bytes(DEFAULT_VENV_DIR)
        scope = "project-venv"
    else:
        size = _distribution_files_bytes()
        scope = "installed-distributions"
    return {"bytes": size, "mb": round(size / (1024 * 1024), 2), "scope": scope}


def _project_package_installed() -> bool:
    try:
        importlib.metadata.version("amadeus-document-worker")
        return True
    except Exception:
        return False


def run_doctor(
    *,
    local: bool = False,
    startup_timeout: float = DEFAULT_STARTUP_TIMEOUT,
    request_timeout: float = DEFAULT_REQUEST_TIMEOUT,
    python_exe: str | Path | None = None,
) -> dict[str, Any]:
    """Build a redacted (by default) diagnostic report with a live worker probe."""
    started = time.perf_counter()
    exe = str(python_exe or sys.executable)
    caps = get_capabilities()

    formats_public: dict[str, Any] = {}
    missing_by_format: dict[str, list[str]] = {}
    version_mismatches: list[str] = []
    all_available = True
    for fmt in SUPPORTED_FORMATS:
        info = caps["formats"][fmt]
        deps_public: dict[str, Any] = {}
        for dep, status in (info.get("dependencies") or {}).items():
            entry: dict[str, Any] = {
                "installed": bool(status.get("installed")),
                "version": status.get("version"),
            }
            if "expectedVersion" in status:
                entry["expectedVersion"] = status.get("expectedVersion")
                entry["versionMatches"] = bool(status.get("versionMatches"))
                if status.get("installed") and not status.get("versionMatches"):
                    version_mismatches.append(f"{dep}:{status.get('version')}")
            deps_public[dep] = entry
        missing = list(info.get("missing") or [])
        missing_by_format[fmt] = missing
        if not info.get("available"):
            all_available = False
        formats_public[fmt] = {
            "available": bool(info.get("available")),
            "missing": missing,
            "converter": info.get("converter"),
            "notes": info.get("notes"),
            "dependencies": deps_public,
        }
    version_mismatches = sorted(set(version_mismatches))

    python_ok = sys.version_info[:2] >= MIN_PYTHON
    active_venv = sys.prefix != sys.base_prefix
    project_python = venv_python_path(DEFAULT_VENV_DIR)
    project_present = project_python.is_file()
    try:
        using_project_venv = bool(
            active_venv and Path(sys.prefix).resolve() == DEFAULT_VENV_DIR.resolve()
        )
    except OSError:
        using_project_venv = False
    project_installed = _project_package_installed()

    project_venv_health: str | None = None
    if project_present and not using_project_venv:
        project_probe = probe_environment(project_python)
        if not project_probe.get("probeOk"):
            project_venv_health = "unusable"
        elif environment_is_healthy(project_probe, formats_lite=True, dev=False):
            project_venv_health = "healthy"
        elif environment_is_healthy(project_probe, formats_lite=False, dev=False):
            project_venv_health = "base-only"
        else:
            project_venv_health = "unhealthy"

    worker_probe = probe_worker(
        python_exe=exe,
        startup_timeout=startup_timeout,
        request_timeout=request_timeout,
    )
    startup_public = _public_probe(worker_probe, local=local)

    markitdown_installed = importlib.util.find_spec("markitdown") is not None
    base_only = bool(project_installed and not markitdown_installed and not all_available)

    install_size = _install_size(active_venv, project_present)
    ok = bool(python_ok and startup_public["ok"])
    fully_ready = bool(ok and all_available and not version_mismatches)
    status = "PASS" if fully_ready else ("DEGRADED" if ok else "FAIL")

    suggested: list[str] = []
    if not python_ok:
        suggested.append(
            f"Install Python {MIN_PYTHON_TEXT}+ and re-run: python -m amadeus_document_worker setup --formats-lite"
        )
    if not fully_ready:
        if (
            not using_project_venv
            and project_venv_health == "healthy"
        ):
            suggested.append("node scripts/document-worker.mjs verify")
            suggested.append("node scripts/document-worker.mjs doctor")
        elif not all_available or not project_installed or version_mismatches:
            suggested.append("python -m amadeus_document_worker setup --formats-lite")
        if not startup_public["ok"]:
            suggested.append("python -m amadeus_document_worker verify --json")
    if not suggested and not active_venv:
        suggested.append("python -m amadeus_document_worker setup --formats-lite")
    # Preserve order, drop duplicates.
    suggested = list(dict.fromkeys(suggested))

    report: dict[str, Any] = {
        "ok": ok,
        "status": status,
        "fullyReady": fully_ready,
        "protocol": PROTOCOL,
        "python": {
            "version": platform.python_version(),
            "implementation": platform.python_implementation(),
            "minimum": MIN_PYTHON_TEXT,
            "meetsMinimum": python_ok,
        },
        "venv": {
            "active": active_venv,
            "selfContained": active_venv,
            "projectVenvPresent": project_present,
            "projectVenvHealth": project_venv_health,
            "usingProjectVenv": using_project_venv,
            "projectPackageInstalled": project_installed,
            "baseOnly": base_only,
        },
        "formats": formats_public,
        "missingByFormat": missing_by_format,
        "versionMismatches": version_mismatches,
        "startup": startup_public,
        "installSize": install_size,
        "suggestedFixes": suggested,
        "limits": caps.get("limits"),
        "features": caps.get("features"),
        "backend": caps.get("backend"),
        "runtime": caps.get("runtime"),
        "durationMs": round((time.perf_counter() - started) * 1000.0, 3),
    }
    if local:
        report["local"] = {
            "executable": exe,
            "projectRoot": str(PROJECT_ROOT),
            "projectVenvDir": str(DEFAULT_VENV_DIR),
            "activeVenvDir": str(sys.prefix) if active_venv else None,
            "startupStderrTail": sanitize_text(str(worker_probe.get("stderrTail", ""))[-2000:], local=True),
            "rawStartupErrors": worker_probe.get("errors", []),
        }
    return report


# ---------------------------------------------------------------------------
# Verify
# ---------------------------------------------------------------------------


def run_verify(
    *,
    python_exe: str | Path | None = None,
    startup_timeout: float = DEFAULT_STARTUP_TIMEOUT,
    request_timeout: float = DEFAULT_REQUEST_TIMEOUT,
    local: bool = False,
) -> dict[str, Any]:
    """Validate dependencies and run a full worker health/capabilities/shutdown cycle."""
    started = time.perf_counter()
    exe = str(python_exe or sys.executable)
    env_probe = probe_environment(exe)
    formats_public: dict[str, Any] = {}
    missing: dict[str, list[str]] = {}
    probe_formats = env_probe.get("formats") or {}
    all_available = env_probe.get("probeOk", False)
    for fmt in SUPPORTED_FORMATS:
        info = probe_formats.get(fmt) or {}
        available = bool(info.get("available"))
        fmt_missing = list(info.get("missing") or [])
        formats_public[fmt] = {"available": available, "missing": fmt_missing}
        if fmt_missing:
            missing[fmt] = fmt_missing
        if not available:
            all_available = False
    mismatches = list(env_probe.get("versionMismatches") or [])

    worker_probe = probe_worker(
        python_exe=exe,
        startup_timeout=startup_timeout,
        request_timeout=request_timeout,
    )
    worker_public = _public_probe(worker_probe, local=local)

    checks = {
        "pythonVersion": bool(env_probe.get("pythonOk")),
        "packageInstalled": bool(env_probe.get("projectInstalled")),
        "dependenciesComplete": bool(all_available and not mismatches),
        "workerStarted": bool(worker_public["ready"]),
        "health": bool(worker_public["health"]),
        "capabilities": bool(worker_public["capabilities"]),
        "shutdown": bool(worker_public["shutdown"]),
    }
    ok = all(checks.values())
    errors: list[dict[str, Any]] = []
    if not checks["pythonVersion"]:
        errors.append({"code": "PYTHON_TOO_OLD", "message": f"Python >= {MIN_PYTHON_TEXT} is required."})
    if not checks["packageInstalled"]:
        errors.append(
            {
                "code": "PACKAGE_NOT_INSTALLED",
                "message": "amadeus-document-worker is not installed in the target environment.",
            }
        )
    if not all_available:
        errors.append(
            {
                "code": "DEPENDENCY_MISSING",
                "message": "One or more document format dependencies are missing.",
                "missing": missing,
            }
        )
    if mismatches:
        errors.append(
            {
                "code": "DEPENDENCY_VERSION_MISMATCH",
                "message": "Installed dependency versions do not match the expected runtime.",
                "mismatches": mismatches,
            }
        )
    errors.extend(worker_public["errors"])

    suggested: list[str] = []
    if not checks["pythonVersion"]:
        suggested.append(
            f"Install Python {MIN_PYTHON_TEXT}+ and re-run: python -m amadeus_document_worker setup --formats-lite"
        )
    if not checks["packageInstalled"] or not all_available or mismatches:
        suggested.append("python -m amadeus_document_worker setup --formats-lite")
    if not (checks["workerStarted"] and checks["health"] and checks["capabilities"] and checks["shutdown"]):
        suggested.append("python -m amadeus_document_worker verify --json")
    suggested = list(dict.fromkeys(suggested))

    report: dict[str, Any] = {
        "status": "PASS" if ok else "FAIL",
        "ok": ok,
        "protocol": PROTOCOL,
        "python": {
            "version": env_probe.get("pythonVersion") or platform.python_version(),
            "minimum": MIN_PYTHON_TEXT,
            "meetsMinimum": bool(env_probe.get("pythonOk")),
        },
        "package": {
            "installed": bool(env_probe.get("projectInstalled")),
            "version": env_probe.get("projectVersion"),
        },
        "formats": formats_public,
        "missingByFormat": missing,
        "versionMismatches": mismatches,
        "checks": checks,
        "worker": worker_public,
        "errors": errors,
        "suggestedFixes": suggested,
        "durationMs": round((time.perf_counter() - started) * 1000.0, 3),
    }
    if local:
        report["local"] = {
            "executable": exe,
            "projectRoot": str(PROJECT_ROOT),
            "workerStderrTail": sanitize_text(str(worker_probe.get("stderrTail", ""))[-2000:], local=True),
        }
    return report
