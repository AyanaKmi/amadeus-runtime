"""Acceptance tests for one-click setup, redacted doctor, verify and Node wrapper."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import venv
from pathlib import Path

import pytest

from amadeus_document_worker import setup_doctor

PROJECT_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = PROJECT_ROOT.parents[1]
NODE_WRAPPER = REPO_ROOT / "scripts" / "document-worker.mjs"
DEFAULT_VENV = PROJECT_ROOT / ".venv"
BASE_VENV = PROJECT_ROOT / ".venv-base"
SRC_DIR = PROJECT_ROOT / "src"


def _python_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONPATH"] = os.pathsep.join(
        [str(SRC_DIR), env["PYTHONPATH"]] if env.get("PYTHONPATH") else [str(SRC_DIR)]
    )
    if extra:
        env.update(extra)
    return env


def _run_cli(args: list[str], *, timeout: float = 60.0) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "amadeus_document_worker", *args],
        cwd=str(PROJECT_ROOT),
        env=_python_env(),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )


def _run_node(args: list[str], *, env: dict[str, str] | None = None, timeout: float = 60.0):
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not available on PATH")
    # Migrated source layout has no bundled project .venv; default the wrapper to
    # the interpreter running these tests unless a test explicitly overrides it.
    default_env = os.environ.copy()
    default_env.setdefault("AMADEUS_DOCUMENT_WORKER_PYTHON", sys.executable)
    return subprocess.run(
        [node, str(NODE_WRAPPER), *args],
        cwd=str(REPO_ROOT),
        env=env if env is not None else default_env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )


def _assert_no_local_paths(text: str) -> None:
    assert str(PROJECT_ROOT) not in text
    assert str(REPO_ROOT) not in text
    assert str(Path.home()) not in text
    assert "Traceback (most recent call last)" not in text
    assert not re.search(r"(?<![A-Za-z0-9])[A-Za-z]:[\\/]", text), text


# ---------------------------------------------------------------------------
# Python CLI: setup / doctor / verify
# ---------------------------------------------------------------------------


def test_cli_help_and_version_preserved():
    version = _run_cli(["--version"])
    assert version.returncode == 0
    assert "amadeus-document-worker" in version.stdout
    assert "amadeus-document-worker-1" in version.stdout

    help_result = _run_cli(["--help"])
    assert help_result.returncode == 0
    for command in ("worker", "setup", "doctor", "verify"):
        assert command in help_result.stdout


def test_doctor_json_is_redacted_and_backward_compatible():
    result = _run_cli(["doctor", "--json"])
    assert result.returncode == 0, result.stderr
    report = json.loads(result.stdout)

    # Legacy consumers read protocol and formats.*.available at top level.
    assert report["protocol"] == "amadeus-document-worker-1"
    assert report["ok"] is True
    assert report["status"] == "PASS"
    assert report["python"]["meetsMinimum"] is True
    assert report["venv"]["active"] is True
    for fmt in ("pdf", "docx", "xlsx", "pptx"):
        assert report["formats"][fmt]["available"] is True, fmt
    assert report["missingByFormat"] == {fmt: [] for fmt in ("pdf", "docx", "xlsx", "pptx")}
    assert report["versionMismatches"] == []
    assert report["startup"]["ok"] is True
    assert report["startup"]["ready"] is True
    assert report["startup"]["health"] is True
    assert report["startup"]["capabilities"] is True
    assert report["startup"]["shutdown"] is True
    assert "stderrTail" not in report["startup"]
    assert report["startup"]["error"] is None
    assert report["installSize"]["bytes"] > 0
    assert report["installSize"]["mb"] > 0
    assert isinstance(report["suggestedFixes"], list)
    assert "local" not in report
    _assert_no_local_paths(result.stdout)


def test_doctor_local_includes_paths_only_when_requested():
    local_result = _run_cli(["doctor", "--local", "--json"])
    assert local_result.returncode == 0, local_result.stderr
    local_report = json.loads(local_result.stdout)
    assert local_report["local"]["projectRoot"] == str(PROJECT_ROOT)
    assert local_report["local"]["projectVenvDir"] == str(DEFAULT_VENV)
    assert "executable" in local_report["local"]

    default_report = setup_doctor.run_doctor(local=False)
    assert "local" not in default_report
    encoded = json.dumps(default_report, ensure_ascii=False)
    _assert_no_local_paths(encoded)


def test_doctor_redacts_injected_startup_failure(monkeypatch):
    raw_message = (
        f"failed to import at {PROJECT_ROOT}\\src\\worker.py and C:\\Temp\\someone\\secret.py\n"
        "Traceback (most recent call last):\n"
        '  File "C:\\Temp\\someone\\secret.py", line 1, in <module>\n'
        "RuntimeError: boom"
    )
    monkeypatch.setattr(
        setup_doctor,
        "probe_worker",
        lambda **kwargs: {
            "ok": False,
            "ready": False,
            "health": False,
            "capabilities": False,
            "shutdown": False,
            "protocol": None,
            "pid": None,
            "startupMs": None,
            "shutdownMs": None,
            "exitCode": 1,
            "errors": [{"code": "WORKER_START_FAILED", "message": raw_message}],
            "stderrTail": f"Traceback ... {PROJECT_ROOT}\\src\\worker.py",
        },
    )
    report = setup_doctor.run_doctor(local=False)
    encoded = json.dumps(report, ensure_ascii=False)
    assert report["ok"] is False
    assert report["status"] == "FAIL"
    assert report["startup"]["ok"] is False
    assert report["startup"]["error"]["code"] == "WORKER_START_FAILED"
    assert report["suggestedFixes"]
    assert "Traceback" not in encoded
    _assert_no_local_paths(encoded)


def test_sanitize_text_redacts_paths_and_tracebacks():
    raw = (
        f"cannot read {PROJECT_ROOT}\\secret.txt from C:\\Temp\\demo\\file.py\n"
        "Traceback (most recent call last):\n"
        '  File "C:\\Temp\\demo\\file.py", line 12, in run\n'
        "ValueError: bad"
    )
    cleaned = setup_doctor.sanitize_text(raw, local=False)
    assert "Traceback" not in cleaned
    assert "secret.txt" not in cleaned
    assert "C:\\Temp" not in cleaned
    assert str(PROJECT_ROOT) not in cleaned
    assert setup_doctor.sanitize_text(raw, local=True) == raw


def test_verify_pass_json():
    result = _run_cli(["verify", "--json"])
    assert result.returncode == 0, result.stderr
    report = json.loads(result.stdout)
    assert report["status"] == "PASS"
    assert report["ok"] is True
    assert report["protocol"] == "amadeus-document-worker-1"
    assert report["checks"] == {
        "pythonVersion": True,
        "packageInstalled": True,
        "dependenciesComplete": True,
        "workerStarted": True,
        "health": True,
        "capabilities": True,
        "shutdown": True,
    }
    assert report["worker"]["ok"] is True
    assert report["worker"]["startupMs"] is not None
    assert report["worker"]["shutdownMs"] is not None
    assert report["errors"] == []
    _assert_no_local_paths(result.stdout)


def test_verify_failure_is_redacted_and_actionable(tmp_path):
    missing = tmp_path / "missing-python.exe"
    report = setup_doctor.run_verify(python_exe=missing)
    assert report["status"] == "FAIL"
    assert report["ok"] is False
    assert report["checks"]["workerStarted"] is False
    codes = [item["code"] for item in report["errors"]]
    assert "WORKER_LAUNCH_FAILED" in codes
    assert report["suggestedFixes"]
    encoded = json.dumps(report, ensure_ascii=False)
    assert str(missing) not in encoded
    assert str(tmp_path) not in encoded
    _assert_no_local_paths(encoded)


def test_verify_cli_exit_code_failure(monkeypatch, capsys):
    from amadeus_document_worker import cli

    monkeypatch.setattr(
        cli,
        "run_verify",
        lambda **kwargs: {"status": "FAIL", "ok": False, "checks": {}, "errors": [], "suggestedFixes": []},
    )
    code = cli.main(["verify", "--json"])
    assert code == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out)["status"] == "FAIL"


def test_setup_plan_commands_profiles():
    formats = setup_doctor.plan_setup_commands("py", formats_lite=True, dev=False)
    assert len(formats) == 2
    assert formats[0]["command"][-2:] == ["--no-deps", "markitdown==0.1.10"]
    assert formats[1]["command"][-2:] == ["-e", ".[formats-lite]"]

    formats_dev = setup_doctor.plan_setup_commands("py", formats_lite=True, dev=True)
    assert formats_dev[1]["command"][-2:] == ["-e", ".[formats-lite,dev]"]

    base = setup_doctor.plan_setup_commands("py", formats_lite=False, dev=False)
    assert len(base) == 1
    assert base[0]["command"][-2:] == ["-e", "."]
    assert all("markitdown" not in " ".join(step["command"]) for step in base)

    base_dev = setup_doctor.plan_setup_commands("py", formats_lite=False, dev=True)
    assert base_dev[0]["command"][-2:] == ["-e", ".[dev]"]


def test_setup_skips_healthy_venv_and_cli_profile():
    if not setup_doctor.venv_python_path(DEFAULT_VENV).is_file():
        pytest.skip("project .venv is not present")
    probe = setup_doctor.probe_environment(setup_doctor.venv_python_path(DEFAULT_VENV))
    if not setup_doctor.environment_is_healthy(probe, formats_lite=True, dev=False):
        pytest.skip("project .venv is not healthy")
    before = sorted(path.name for path in DEFAULT_VENV.iterdir())
    report = setup_doctor.run_setup(formats_lite=True, dev=False)
    assert report["ok"] is True
    assert report["action"] == "skipped"
    assert report["steps"] == []
    assert report["mode"] == "formats-lite"
    assert sorted(path.name for path in DEFAULT_VENV.iterdir()) == before

    cli_result = _run_cli(["setup", "--formats-lite", "--dev", "--json"])
    assert cli_result.returncode == 0, cli_result.stderr
    cli_report = json.loads(cli_result.stdout)
    assert cli_report["ok"] is True
    assert cli_report["action"] == "skipped"
    assert cli_report["mode"] == "formats-lite"
    assert cli_report["dev"] is True


def test_setup_base_profile_skip_and_probe():
    if not setup_doctor.venv_python_path(BASE_VENV).is_file():
        pytest.skip("project .venv-base is not present")
    base_python = setup_doctor.venv_python_path(BASE_VENV)
    probe = setup_doctor.probe_environment(base_python)
    assert probe["probeOk"] is True
    assert probe["projectInstalled"] is True
    assert probe["pythonOk"] is True
    assert probe["formats"]["pdf"]["available"] is False
    assert "markitdown" in probe["formats"]["pdf"]["missing"]
    assert setup_doctor.environment_is_healthy(probe, formats_lite=False, dev=False) is True
    assert setup_doctor.environment_issues(probe, formats_lite=True, dev=False)

    report = setup_doctor.run_setup(venv_dir=BASE_VENV, formats_lite=False, dev=False)
    assert report["ok"] is True
    assert report["action"] == "skipped"
    assert report["mode"] == "base"
    assert report["steps"] == []

    cli_result = _run_cli(["setup", "--base", "--json", "--venv-dir", str(BASE_VENV)])
    assert cli_result.returncode == 0, cli_result.stderr
    cli_report = json.loads(cli_result.stdout)
    assert cli_report["ok"] is True
    assert cli_report["action"] == "skipped"
    assert cli_report["mode"] == "base"


def test_setup_conflicting_flags_and_invalid_venv_dir(tmp_path):
    conflict = _run_cli(["setup", "--base", "--formats-lite"])
    assert conflict.returncode == 2
    assert "--base" in conflict.stderr and "--formats-lite" in conflict.stderr

    target_file = tmp_path / "not-a-directory"
    target_file.write_text("x", encoding="utf-8")
    result = _run_cli(["setup", "--json", "--venv-dir", str(target_file)])
    assert result.returncode == 1
    report = json.loads(result.stdout)
    assert report["ok"] is False
    assert report["error"]["code"] == "VENV_PATH_INVALID"
    assert target_file.read_text(encoding="utf-8") == "x"


def test_environment_probe_on_fresh_venv(tmp_path, monkeypatch):
    # Running pytest against the migrated src layout sets PYTHONPATH; strip it
    # so the fresh probe environment does not inherit the project source tree.
    monkeypatch.delenv("PYTHONPATH", raising=False)
    fresh = tmp_path / "fresh-venv"
    venv.EnvBuilder(with_pip=False, clear=True).create(fresh)
    fresh_python = setup_doctor.venv_python_path(fresh)
    probe = setup_doctor.probe_environment(fresh_python)
    assert probe["probeOk"] is True
    assert probe["pythonOk"] is True
    assert probe["projectInstalled"] is False
    assert probe["formats"] == {}
    assert setup_doctor.environment_is_healthy(probe, formats_lite=False, dev=False) is False
    issues = setup_doctor.environment_issues(probe, formats_lite=True, dev=False)
    assert any("not installed" in issue for issue in issues)


def test_classify_install_failure_reasons():
    network = setup_doctor.classify_install_failure(
        "ERROR: Could not find a version that satisfies the requirement markitdown==0.1.10\n"
        "NameResolutionError: failed to resolve"
    )
    assert network["code"] == "NETWORK_UNAVAILABLE"
    assert "network" in network["hint"].lower() or "proxy" in network["hint"].lower()

    hatch = setup_doctor.classify_install_failure(
        "No module named 'hatchling'\nFailed to build editable wheel"
    )
    assert hatch["code"] == "BUILD_BACKEND_UNAVAILABLE"

    permission = setup_doctor.classify_install_failure("ERROR: Access is denied (WinError 5)")
    assert permission["code"] == "PERMISSION_DENIED"

    disk = setup_doctor.classify_install_failure("OSError: [Errno 28] No space left on device")
    assert disk["code"] == "DISK_FULL"

    generic = setup_doctor.classify_install_failure("something went wrong")
    assert generic["code"] == "PIP_INSTALL_FAILED"
    for reason in (network, hatch, permission, disk, generic):
        assert reason["message"] and reason["hint"]


# ---------------------------------------------------------------------------
# Node wrapper (scripts/document-worker.mjs)
# ---------------------------------------------------------------------------


def test_node_wrapper_help_and_unknown_command():
    help_result = _run_node(["--help"])
    assert help_result.returncode == 0
    for command in ("setup", "doctor", "verify"):
        assert command in help_result.stdout

    unknown = _run_node(["bogus"])
    assert unknown.returncode == 2
    assert "unknown command" in unknown.stderr


def test_node_wrapper_doctor_verify_setup_forwarding():
    doctor = _run_node(["doctor", "--json"])
    assert doctor.returncode == 0, doctor.stderr
    report = json.loads(doctor.stdout)
    assert report["protocol"] == "amadeus-document-worker-1"
    assert report["ok"] is True
    assert report["startup"]["ok"] is True
    _assert_no_local_paths(doctor.stdout)

    verify = _run_node(["verify", "--json"])
    assert verify.returncode == 0, verify.stderr
    verify_report = json.loads(verify.stdout)
    assert verify_report["status"] == "PASS"
    assert verify_report["checks"]["workerStarted"] is True
    assert verify_report["checks"]["shutdown"] is True

    if DEFAULT_VENV.exists():
        setup = _run_node(["setup", "--json"])
        assert setup.returncode == 0, setup.stderr
        setup_report = json.loads(setup.stdout)
        assert setup_report["ok"] is True
        assert setup_report["action"] == "skipped"
        assert setup_report["steps"] == []
    else:
        # The public migration does not bundle a .venv; invoking setup without
        # one would create a venv and attempt package installation. Skip that
        # sub-check instead of touching the network.
        pytest.skip_if_no_venv = True


def test_doctor_default_command_compatibility_and_node_custom_venv():
    # Existing callers invoke `doctor` without --json and expect top-level protocol/formats.
    result = _run_cli(["doctor"])
    assert result.returncode == 0, result.stderr
    report = json.loads(result.stdout)
    assert report["protocol"] == "amadeus-document-worker-1"
    assert report["formats"]["pdf"]["available"] is True
    assert report["startup"]["ok"] is True
    _assert_no_local_paths(result.stdout)

    custom = _run_node(["doctor", "--venv-dir", str(DEFAULT_VENV), "--json"])
    assert custom.returncode == 0, custom.stderr
    custom_report = json.loads(custom.stdout)
    assert custom_report["ok"] is True
    assert custom_report["protocol"] == "amadeus-document-worker-1"


def test_node_wrapper_missing_python_degrades_clearly(tmp_path):
    missing = tmp_path / "no-such-python.exe"
    env = os.environ.copy()
    env["AMADEUS_DOCUMENT_WORKER_PYTHON"] = str(missing)

    json_result = _run_node(["doctor", "--json"], env=env)
    assert json_result.returncode == 3
    report = json.loads(json_result.stdout)
    assert report["ok"] is False
    assert report["status"] == "FAIL"
    assert report["error"]["code"] == "PYTHON_NOT_FOUND"
    assert "PYTHON" in report["error"]["message"].upper() or "Python" in report["error"]["message"]
    assert report["suggestedFixes"]
    assert "install" in report["suggestedFixes"][0].lower()

    text_result = _run_node(["doctor"], env=env)
    assert text_result.returncode == 3
    assert text_result.stdout == ""
    assert "document-worker:" in text_result.stderr
    assert "Python" in text_result.stderr


def test_node_wrapper_old_python_rejected(tmp_path):
    if os.name == "nt":
        pytest.skip("Node spawnSync cannot execute a fake .cmd interpreter without a shell")
    fake = tmp_path / "fake-python"
    fake.write_text("#!/bin/sh\necho 3.9.18\nexit 1\n", encoding="utf-8")
    fake.chmod(0o755)
    env = os.environ.copy()
    env["AMADEUS_DOCUMENT_WORKER_PYTHON"] = str(fake)
    result = _run_node(["verify", "--json"], env=env)
    assert result.returncode == 3
    report = json.loads(result.stdout)
    assert report["ok"] is False
    assert report["error"]["code"] == "PYTHON_TOO_OLD"
    assert "3.9.18" in report["error"]["message"]
