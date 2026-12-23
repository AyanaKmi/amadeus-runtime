"""Benchmark suite for the Python Lab experiment.

Produces structured JSON with top-level keys:
  protocol, schemaVersion, generatedBy, timestamp, environment, model, meta,
  timings, memory, transport

Covered:
  - cold model load, first inference, warm single-text inference, warm batch inference
  - P50/P95, throughput, RSS/peak RSS
  - worker stdio JSONL transport overhead (spawn to ready + request roundtrips)
  - HTTP transport overhead (spawn to ready + request roundtrips)
"""
from __future__ import annotations

import json
import os
import platform
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable

from .config import ModelConfig
from .errors import PROTOCOL, LabError
from .inference import (
    EmbeddingCore,
    load_embedding_core,
)
from .metrics import percentile, process_memory_mb, summarize_latencies

SAMPLE_SINGLE_TEXTS = [
    "量子纠缠与贝尔不等式的基本原理",
    "How to reset a router password safely",
    "Python asyncio event loop and tasks",
    "PostgreSQL index tuning for slow queries",
    "跨语言检索中的向量归一化",
    "docker compose healthcheck best practices",
    "FastAPI request validation error handling",
    "ONNX Runtime CPU thread configuration",
]

SAMPLE_BATCH_TEXTS = [f"{text} （sample {index + 1}）" for index in range(4) for text in SAMPLE_SINGLE_TEXTS]


def _r(value: float | None, digits: int = 3) -> float | None:
    return None if value is None else round(float(value), digits)


def model_cli_args(config: ModelConfig) -> list[str]:
    """Arguments that reproduce the resolved config in a child process."""
    return [
        "--model",
        str(config.model_path),
        "--tokenizer",
        str(config.tokenizer_path),
        "--model-id",
        config.model_id,
        "--revision",
        config.revision,
        "--precision",
        config.resolved_precision(),
        "--query-prefix",
        config.query_prefix,
        "--passage-prefix",
        config.passage_prefix,
        "--max-length",
        str(config.max_length),
        "--provider",
        config.provider,
    ]


def _readline_with_timeout(stream: Any, timeout: float) -> str:
    result: dict[str, Any] = {}

    def target() -> None:
        try:
            result["line"] = stream.readline()
        except Exception as exc:  # pragma: no cover - defensive
            result["error"] = exc

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    thread.join(timeout)
    if thread.is_alive():
        raise LabError("TRANSPORT_TIMEOUT", f"timed out after {timeout}s waiting for worker output")
    if "error" in result:
        raise result["error"]
    line: str = result.get("line", "")
    return line


def _worker_rpc(proc: subprocess.Popen[str], req_id: str, payload: dict[str, Any], timeout: float) -> dict[str, Any]:
    assert proc.stdin is not None and proc.stdout is not None
    proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
    proc.stdin.flush()
    line = _readline_with_timeout(proc.stdout, timeout)
    if not line:
        raise LabError("TRANSPORT_ERROR", "worker closed stdout before responding")
    try:
        response = json.loads(line)
    except json.JSONDecodeError as exc:
        raise LabError("TRANSPORT_ERROR", f"worker returned non-JSON line: {line[:200]!r}") from exc
    if response.get("id") != req_id:
        raise LabError(
            "TRANSPORT_ERROR",
            f"worker response id mismatch: expected {req_id!r}, got {response.get('id')!r}",
        )
    if not response.get("ok"):
        error = response.get("error") or {}
        raise LabError(error.get("code", "WORKER_ERROR"), error.get("message", "worker request failed"))
    return response


def benchmark_worker(
    config: ModelConfig,
    *,
    iterations: int = 10,
    batch_size: int = 16,
    kind: str = "raw",
    timeout: float = 180.0,
) -> dict[str, Any]:
    """Measure worker startup and stdio JSONL roundtrip overhead."""
    text = SAMPLE_SINGLE_TEXTS[0]
    batch_texts = SAMPLE_BATCH_TEXTS
    cmd = [sys.executable, "-m", "amadeus_lab", "worker", *model_cli_args(config)]
    t0 = time.perf_counter()
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )
    try:
        line = _readline_with_timeout(proc.stdout, timeout)  # type: ignore[arg-type]
        spawn_to_ready_ms = (time.perf_counter() - t0) * 1000.0
        if not line:
            proc.wait(timeout=5)
            stderr_text = proc.stderr.read() if proc.stderr else ""  # type: ignore[union-attr]
            raise LabError("TRANSPORT_ERROR", f"worker exited before ready: {stderr_text.strip()[:500]}")
        ready = json.loads(line)
        if ready.get("event") != "ready":
            raise LabError("TRANSPORT_ERROR", f"unexpected worker startup event: {line.strip()[:200]}")

        # Warmup request so the first measured request is not affected by lazy code paths.
        _worker_rpc(proc, "warmup", {"id": "warmup", "method": "health"}, timeout)

        health_latencies: list[float] = []
        for index in range(iterations):
            req_id = f"health-{index}"
            start = time.perf_counter()
            _worker_rpc(proc, req_id, {"id": req_id, "method": "health"}, timeout)
            health_latencies.append((time.perf_counter() - start) * 1000.0)

        embed_latencies: list[float] = []
        embed_server_ms: list[float] = []
        embed_overhead: list[float] = []
        for index in range(iterations):
            req_id = f"embed-{index}"
            start = time.perf_counter()
            response = _worker_rpc(
                proc,
                req_id,
                {"id": req_id, "method": "embed", "texts": [text], "kind": kind, "batch_size": batch_size},
                timeout,
            )
            roundtrip_ms = (time.perf_counter() - start) * 1000.0
            server_ms = float(response.get("ms", 0.0))
            embed_latencies.append(roundtrip_ms)
            embed_server_ms.append(server_ms)
            embed_overhead.append(max(0.0, roundtrip_ms - server_ms))

        req_id = "embed-batch"
        start = time.perf_counter()
        batch_response = _worker_rpc(
            proc,
            req_id,
            {
                "id": req_id,
                "method": "embed",
                "texts": batch_texts,
                "kind": kind,
                "batch_size": batch_size,
            },
            timeout,
        )
        batch_roundtrip_ms = (time.perf_counter() - start) * 1000.0

        start = time.perf_counter()
        _worker_rpc(proc, "shutdown", {"id": "shutdown", "method": "shutdown"}, timeout)
        shutdown_ms = (time.perf_counter() - start) * 1000.0
        try:
            exit_code = proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            exit_code = proc.wait(timeout=5)
        stderr_text = proc.stderr.read() if proc.stderr else ""  # type: ignore[union-attr]
        return {
            "ok": True,
            "protocol": ready.get("protocol"),
            "spawnToReadyMs": _r(spawn_to_ready_ms),
            "workerLoadMs": ready.get("load_ms"),
            "workerDim": ready.get("dim"),
            "providers": ready.get("providers"),
            "requests": {
                "health": summarize_latencies(health_latencies),
                "embedSingle": {
                    **summarize_latencies(embed_latencies),
                    "serverMs": summarize_latencies(embed_server_ms),
                    "transportOverheadMs": summarize_latencies(embed_overhead),
                },
                "embedBatch": {
                    "count": batch_response.get("count"),
                    "roundtripMs": _r(batch_roundtrip_ms),
                    "serverMs": batch_response.get("ms"),
                    "transportOverheadMs": _r(max(0.0, batch_roundtrip_ms - float(batch_response.get("ms", 0.0)))),
                },
                "shutdown": {
                    "ms": _r(shutdown_ms),
                    "exitCode": exit_code,
                },
            },
            "stderrTail": stderr_text.strip()[-500:] if stderr_text.strip() else "",
        }
    finally:
        if proc.poll() is None:
            proc.kill()
            try:
                proc.wait(timeout=5)
            except Exception:
                pass


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _http_call(method: str, url: str, payload: dict[str, Any] | None = None, timeout: float = 120.0) -> dict[str, Any]:
    data: bytes | None = None
    headers = {"Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(body)
            error = parsed.get("error", {})
        except Exception:
            error = {"code": "HTTP_ERROR", "message": body[:200]}
        raise LabError(
            f"HTTP_{exc.code}",
            f"HTTP {exc.code} for {method} {url}: {error.get('code')}: {error.get('message')}",
        ) from exc


def benchmark_http(
    config: ModelConfig,
    *,
    iterations: int = 10,
    batch_size: int = 16,
    kind: str = "raw",
    timeout: float = 180.0,
) -> dict[str, Any]:
    """Start `amadeus-lab serve` on a free loopback port and measure HTTP overhead."""
    text = SAMPLE_SINGLE_TEXTS[0]
    batch_texts = SAMPLE_BATCH_TEXTS
    port = _find_free_port()
    base_url = f"http://127.0.0.1:{port}"
    cmd = [
        sys.executable,
        "-m",
        "amadeus_lab",
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--preload",
        "--log-level",
        "warning",
        *model_cli_args(config),
    ]
    t0 = time.perf_counter()
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    try:
        deadline = time.time() + timeout
        spawn_to_ready_ms: float | None = None
        health_body: dict[str, Any] | None = None
        while time.time() < deadline:
            if proc.poll() is not None:
                stderr_text = proc.stderr.read() if proc.stderr else ""  # type: ignore[union-attr]
                raise LabError("TRANSPORT_ERROR", f"HTTP server exited early: {stderr_text.strip()[:500]}")
            try:
                health_body = _http_call("GET", f"{base_url}/health", timeout=5.0)
            except LabError:
                raise
            except Exception:
                time.sleep(0.05)
                continue
            if health_body.get("status") == "ready":
                spawn_to_ready_ms = (time.perf_counter() - t0) * 1000.0
                break
            if health_body.get("status") == "model_missing":
                raise LabError(
                    "MODEL_NOT_FOUND",
                    f"HTTP server reports model_missing: {health_body.get('error')}",
                )
            time.sleep(0.05)
        if spawn_to_ready_ms is None or health_body is None:
            raise LabError("TRANSPORT_TIMEOUT", f"HTTP server did not become ready within {timeout}s")

        # Warmup (model already loaded by --preload).
        _http_call("POST", f"{base_url}/embed", {"texts": [text], "kind": kind}, timeout=timeout)

        health_latencies: list[float] = []
        for _ in range(iterations):
            start = time.perf_counter()
            _http_call("GET", f"{base_url}/health", timeout=timeout)
            health_latencies.append((time.perf_counter() - start) * 1000.0)

        embed_latencies: list[float] = []
        embed_server_ms: list[float] = []
        embed_overhead: list[float] = []
        for _ in range(iterations):
            start = time.perf_counter()
            response = _http_call(
                "POST",
                f"{base_url}/embed",
                {"texts": [text], "kind": kind, "batch_size": batch_size},
                timeout=timeout,
            )
            roundtrip_ms = (time.perf_counter() - start) * 1000.0
            server_ms = float(response.get("ms", 0.0))
            embed_latencies.append(roundtrip_ms)
            embed_server_ms.append(server_ms)
            embed_overhead.append(max(0.0, roundtrip_ms - server_ms))

        start = time.perf_counter()
        batch_response = _http_call(
            "POST",
            f"{base_url}/embed",
            {"texts": batch_texts, "kind": kind, "batch_size": batch_size},
            timeout=timeout,
        )
        batch_roundtrip_ms = (time.perf_counter() - start) * 1000.0

        start = time.perf_counter()
        similarity_response = _http_call(
            "POST",
            f"{base_url}/similarity",
            {"a": text, "b": SAMPLE_SINGLE_TEXTS[1], "kind": kind},
            timeout=timeout,
        )
        similarity_roundtrip_ms = (time.perf_counter() - start) * 1000.0

        start = time.perf_counter()
        proc.terminate()
        try:
            exit_code = proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            exit_code = proc.wait(timeout=5)
        shutdown_ms = (time.perf_counter() - start) * 1000.0
        stderr_text = proc.stderr.read() if proc.stderr else ""  # type: ignore[union-attr]
        return {
            "ok": True,
            "baseUrl": base_url,
            "spawnToReadyMs": _r(spawn_to_ready_ms),
            "httpLoadMs": health_body.get("load_ms"),
            "requests": {
                "health": summarize_latencies(health_latencies),
                "embedSingle": {
                    **summarize_latencies(embed_latencies),
                    "serverMs": summarize_latencies(embed_server_ms),
                    "transportOverheadMs": summarize_latencies(embed_overhead),
                },
                "embedBatch": {
                    "count": batch_response.get("count"),
                    "roundtripMs": _r(batch_roundtrip_ms),
                    "serverMs": batch_response.get("ms"),
                    "transportOverheadMs": _r(
                        max(0.0, batch_roundtrip_ms - float(batch_response.get("ms", 0.0)))
                    ),
                },
                "similarity": {
                    "roundtripMs": _r(similarity_roundtrip_ms),
                    "serverMs": similarity_response.get("ms"),
                    "similarity": similarity_response.get("similarity"),
                },
                "shutdown": {"ms": _r(shutdown_ms), "exitCode": exit_code},
            },
            "stderrTail": stderr_text.strip()[-500:] if stderr_text.strip() else "",
        }
    finally:
        if proc.poll() is None:
            proc.kill()
            try:
                proc.wait(timeout=5)
            except Exception:
                pass


def run_benchmark(
    config: ModelConfig,
    *,
    iterations: int = 10,
    batch_size: int = 16,
    batch_runs: int = 2,
    warmup: int = 3,
    kind: str = "raw",
    include_worker: bool = True,
    include_http: bool = True,
    core_factory: Callable[[ModelConfig], EmbeddingCore] | None = None,
    worker_fn: Callable[..., dict[str, Any]] | None = None,
    http_fn: Callable[..., dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Run the full benchmark and return the structured result dict."""
    if iterations < 1:
        raise LabError("INVALID_INPUT", "iterations must be >= 1")
    if not 1 <= batch_size <= 128:
        raise LabError("INVALID_INPUT", "batch_size must be between 1 and 128")
    if batch_runs < 1:
        raise LabError("INVALID_INPUT", "batch_runs must be >= 1")
    if warmup < 0:
        raise LabError("INVALID_INPUT", "warmup must be >= 0")

    single_texts = SAMPLE_SINGLE_TEXTS
    batch_texts = SAMPLE_BATCH_TEXTS
    load_fn = core_factory or (lambda cfg: load_embedding_core(cfg))

    t0 = time.perf_counter()
    core = load_fn(config)
    cold_load_ms = (time.perf_counter() - t0) * 1000.0
    memory_after_load = process_memory_mb()

    try:
        start = time.perf_counter()
        first_vectors = core.embed([single_texts[0]], kind=kind, batch_size=batch_size)
        first_inference_ms = (time.perf_counter() - start) * 1000.0
        memory_after_first = process_memory_mb()

        for index in range(warmup):
            core.embed([single_texts[index % len(single_texts)]], kind=kind, batch_size=batch_size)
        memory_after_warmup = process_memory_mb()

        single_latencies: list[float] = []
        for index in range(iterations):
            text = single_texts[index % len(single_texts)]
            start = time.perf_counter()
            core.embed([text], kind=kind, batch_size=batch_size)
            single_latencies.append((time.perf_counter() - start) * 1000.0)

        batch_latencies: list[float] = []
        batch_count = 0
        for _ in range(batch_runs):
            start = time.perf_counter()
            vectors = core.embed(batch_texts, kind=kind, batch_size=batch_size)
            batch_latencies.append((time.perf_counter() - start) * 1000.0)
            batch_count = int(vectors.shape[0])
        memory_after_batch = process_memory_mb()

        warm_single = summarize_latencies(single_latencies)
        warm_single["p50Ms"] = _r(percentile(single_latencies, 50))
        warm_single["p95Ms"] = _r(percentile(single_latencies, 95))

        batch_summary = summarize_latencies(batch_latencies)
        mean_batch_ms = batch_summary.get("meanMs")
        items_per_second = (
            _r(batch_count / (float(mean_batch_ms) / 1000.0))
            if mean_batch_ms not in (None, 0) and batch_count > 0
            else None
        )

        model_info: dict[str, Any] = {
            **core.metadata.model_dump(),
            "file": config.model_path.name,
            "modelBytes": config.model_path.stat().st_size if config.model_path.is_file() else None,
            "tokenizerBytes": config.tokenizer_path.stat().st_size if config.tokenizer_path.is_file() else None,
            "providers": core.providers,
            "sampleNorm": _r(float((first_vectors[0].astype("float64") ** 2).sum() ** 0.5), 6),
        }

        result: dict[str, Any] = {
            "protocol": PROTOCOL,
            "schemaVersion": 1,
            "generatedBy": "amadeus-lab benchmark",
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "environment": {
                "python": platform.python_version(),
                "platform": platform.platform(),
                "machine": platform.machine(),
                "cpuCount": os.cpu_count(),
                "pid": os.getpid(),
            },
            "model": model_info,
            "meta": {
                "iterations": iterations,
                "warmup": warmup,
                "batchSize": batch_size,
                "batchRuns": batch_runs,
                "batchTexts": len(batch_texts),
                "singleTextCount": len(single_texts),
                "kind": kind,
                "transports": {"worker": include_worker, "http": include_http},
            },
            "timings": {
                "coldLoadMs": _r(cold_load_ms),
                "backendLoadMs": _r(core.load_ms),
                "firstInferenceMs": _r(first_inference_ms),
                "warmSingle": warm_single,
                "warmBatch": {
                    "runs": batch_summary["runs"],
                    "count": batch_count,
                    "batchSize": batch_size,
                    "minMs": batch_summary["minMs"],
                    "p50Ms": batch_summary["p50Ms"],
                    "p95Ms": batch_summary["p95Ms"],
                    "maxMs": batch_summary["maxMs"],
                    "meanMs": batch_summary["meanMs"],
                    "itemsPerSecond": items_per_second,
                },
            },
            "memory": {
                "afterLoad": memory_after_load,
                "afterFirstInference": memory_after_first,
                "afterWarmup": memory_after_warmup,
                "afterBatch": memory_after_batch,
                "final": process_memory_mb(),
            },
            "transport": {},
        }
    finally:
        core.close()

    if include_worker:
        worker_runner = worker_fn or benchmark_worker
        try:
            result["transport"]["worker"] = worker_runner(
                config,
                iterations=iterations,
                batch_size=batch_size,
                kind=kind,
            )
        except LabError as exc:
            result["transport"]["worker"] = {"ok": False, "error": exc.to_dict()}
        except Exception as exc:  # pragma: no cover - defensive
            result["transport"]["worker"] = {
                "ok": False,
                "error": {"code": "TRANSPORT_ERROR", "message": str(exc)},
            }
    else:
        result["transport"]["worker"] = {"skipped": True}

    if include_http:
        http_runner = http_fn or benchmark_http
        try:
            result["transport"]["http"] = http_runner(
                config,
                iterations=iterations,
                batch_size=batch_size,
                kind=kind,
            )
        except LabError as exc:
            result["transport"]["http"] = {"ok": False, "error": exc.to_dict()}
        except Exception as exc:  # pragma: no cover - defensive
            result["transport"]["http"] = {
                "ok": False,
                "error": {"code": "TRANSPORT_ERROR", "message": str(exc)},
            }
    else:
        result["transport"]["http"] = {"skipped": True}

    return result


def format_summary(result: dict[str, Any]) -> str:
    """Human-readable one-screen summary for the CLI (without --json)."""
    timings = result.get("timings", {})
    single = timings.get("warmSingle", {})
    batch = timings.get("warmBatch", {})
    memory = result.get("memory", {})
    model = result.get("model", {})
    lines = [
        f"amadeus-lab benchmark ({result.get('protocol')})",
        f"model: {model.get('id')} dim={model.get('dim')} precision={model.get('precision')} provider={model.get('provider')}",
        f"cold load: {timings.get('coldLoadMs')} ms | first inference: {timings.get('firstInferenceMs')} ms",
        (
            f"warm single: runs={single.get('runs')} p50={single.get('p50Ms')} ms "
            f"p95={single.get('p95Ms')} ms {single.get('perSecond')} req/s"
        ),
        (
            f"warm batch: count={batch.get('count')} runs={batch.get('runs')} p50={batch.get('p50Ms')} ms "
            f"p95={batch.get('p95Ms')} ms {batch.get('itemsPerSecond')} items/s"
        ),
        f"memory: afterLoad={memory.get('afterLoad')} afterBatch={memory.get('afterBatch')}",
    ]
    for name, section in (result.get("transport") or {}).items():
        if section.get("skipped"):
            lines.append(f"transport [{name}]: skipped")
        elif section.get("ok"):
            req = (section.get("requests") or {}).get("embedSingle", {})
            lines.append(
                f"transport [{name}]: spawnToReady={section.get('spawnToReadyMs')} ms "
                f"embed p50={req.get('p50Ms')} ms p95={req.get('p95Ms')} ms"
            )
        else:
            error = section.get("error") or {}
            lines.append(f"transport [{name}]: failed {error.get('code')}: {error.get('message')}")
    return "\n".join(lines)


def dumps_result(result: dict[str, Any]) -> str:
    return json.dumps(result, ensure_ascii=False, indent=2)
