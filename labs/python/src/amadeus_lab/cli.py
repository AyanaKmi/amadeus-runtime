"""Command-line interface for the Amadeus Lab experiment.

Commands: doctor, embed, similarity, benchmark, serve, worker.
Exit codes: 0 success, 1 runtime/model missing, 2 argument/input error.
"""
from __future__ import annotations

import argparse
import importlib.metadata
import importlib.util
import json
import platform
import sys
import time
from pathlib import Path
from typing import Any, Callable

import numpy as np

from . import __version__
from .benchmark import dumps_result, format_summary, run_benchmark
from .config import ModelConfig, add_model_cli_arguments, config_from_args
from .errors import PROTOCOL, LabError
from .inference import (
    EmbeddingCore,
    cosine_similarity,
    load_embedding_core,
    round_vectors,
    validate_batch_size,
    validate_kind,
    validate_texts,
)

CoreFactory = Callable[[ModelConfig], EmbeddingCore]


def _make_core(config: ModelConfig, core_factory: CoreFactory | None) -> EmbeddingCore:
    factory = core_factory or (lambda cfg: load_embedding_core(cfg))
    return factory(config)


def _print_json(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2))


def _package_version(name: str) -> str | None:
    try:
        return importlib.metadata.version(name)
    except importlib.metadata.PackageNotFoundError:
        return None


def _has_module(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def _parse_vector_arg(raw: str, option: str) -> np.ndarray:
    text = raw.strip()
    values: Any
    if text.startswith("["):
        try:
            values = json.loads(text)
        except json.JSONDecodeError as exc:
            raise LabError("INVALID_INPUT", f"{option} is not valid JSON: {exc.msg}") from exc
        if not isinstance(values, list):
            raise LabError("INVALID_INPUT", f"{option} must be a JSON array of numbers")
    else:
        try:
            values = [float(part) for part in text.replace(";", ",").split(",") if part.strip() != ""]
        except ValueError as exc:
            raise LabError(
                "INVALID_INPUT",
                f"{option} must be a JSON array or comma-separated numbers",
            ) from exc
    for value in values:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise LabError("INVALID_INPUT", f"{option} must contain only numbers")
    if not values:
        raise LabError("INVALID_INPUT", f"{option} must not be empty")
    return np.asarray(values, dtype=np.float64)


# ---------------------------------------------------------------------------
# doctor
# ---------------------------------------------------------------------------
def build_doctor_report(config: ModelConfig) -> dict[str, Any]:
    dependency_names = ["pydantic", "numpy", "tokenizers", "onnxruntime", "fastapi", "uvicorn", "httpx", "pytest"]
    dependencies = {name: _package_version(name) for name in dependency_names}
    inference_ready = bool(dependencies.get("tokenizers") and dependencies.get("onnxruntime"))
    api_ready = bool(dependencies.get("fastapi") and dependencies.get("uvicorn"))
    missing = config.missing_files()

    providers_available: list[str] = []
    if dependencies.get("onnxruntime"):
        try:
            import onnxruntime as ort

            providers_available = list(ort.get_available_providers())
        except Exception:
            providers_available = []

    if missing:
        status = "model_missing"
    elif not inference_ready:
        status = "runtime_missing"
    else:
        status = "ok"

    metadata = config.model_metadata().model_dump()
    return {
        "status": status,
        "protocol": PROTOCOL,
        "package": {"name": "amadeus-lab", "version": __version__},
        "python": {
            "version": platform.python_version(),
            "implementation": platform.python_implementation(),
            "executable": sys.executable,
            "platform": platform.platform(),
        },
        "dependencies": dependencies,
        "capabilities": {
            "core_cli": True,
            "inference": inference_ready,
            "worker": inference_ready,
            "api": api_ready and inference_ready,
        },
        "model": {
            "metadata": metadata,
            "model_path": str(config.model_path),
            "tokenizer_path": str(config.tokenizer_path),
            "model_found": config.model_path.is_file(),
            "tokenizer_found": config.tokenizer_path.is_file(),
            "missing": missing,
            "providers_requested": [config.provider],
            "providers_available": providers_available,
        },
        "hints": {
            "install_base": 'pip install -e "labs/python"',
            "install_inference": 'pip install -e "labs/python[inference]"',
            "install_api": 'pip install -e "labs/python[api]"',
            "install_dev": 'pip install -e "labs/python[dev]"',
            "configure_model": "set AMADEUS_LAB_MODEL_DIR or pass --model-dir/--model/--tokenizer",
        },
    }


def format_doctor_human(report: dict[str, Any]) -> str:
    model = report["model"]
    caps = report["capabilities"]
    deps = report["dependencies"]
    lines = [
        f"amadeus-lab {report['package']['version']} doctor",
        f"status: {report['status']}",
        f"python: {report['python']['version']} ({report['python']['platform']})",
        f"dependencies: pydantic={deps.get('pydantic')} numpy={deps.get('numpy')} "
        f"tokenizers={deps.get('tokenizers')} onnxruntime={deps.get('onnxruntime')} "
        f"fastapi={deps.get('fastapi')} uvicorn={deps.get('uvicorn')}",
        f"capabilities: core_cli={caps['core_cli']} inference={caps['inference']} "
        f"worker={caps['worker']} api={caps['api']}",
        f"model id: {model['metadata']['id']} (revision={model['metadata']['revision']}, "
        f"expected dim={model['metadata']['dim']}, precision={model['metadata']['precision']})",
        f"model file: {model['model_path']} [{'found' if model['model_found'] else 'MISSING'}]",
        f"tokenizer file: {model['tokenizer_path']} [{'found' if model['tokenizer_found'] else 'MISSING'}]",
    ]
    if model["missing"]:
        lines.append("missing: " + "; ".join(model["missing"]))
        lines.append("hint: pass --model-dir or set AMADEUS_LAB_MODEL_DIR to a local multilingual-e5-small directory")
    if report["status"] == "runtime_missing":
        lines.append('hint: pip install -e "labs/python[inference]"')
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# commands
# ---------------------------------------------------------------------------
def _cmd_doctor(args: argparse.Namespace, core_factory: CoreFactory | None) -> int:
    config = config_from_args(args)
    report = build_doctor_report(config)
    if args.json:
        _print_json(report)
    else:
        print(format_doctor_human(report))
    return 0 if report["status"] == "ok" else 1


def _collect_texts(args: argparse.Namespace) -> list[str]:
    texts = list(args.texts or [])
    if args.input is not None:
        if texts:
            raise LabError("INVALID_INPUT", "use either --text or --input, not both")
        if args.input == "-":
            content = sys.stdin.read()
        else:
            path = Path(args.input)
            if not path.is_file():
                raise LabError("INVALID_INPUT", f"input file not found: {args.input}")
            content = path.read_text(encoding="utf-8")
        texts = [line for line in content.splitlines() if line.strip()]
    if not texts:
        raise LabError("EMPTY_INPUT", "provide at least one --text or --input")
    return texts


def _cmd_embed(args: argparse.Namespace, core_factory: CoreFactory | None) -> int:
    texts = _collect_texts(args)
    validate_kind(args.kind)
    validate_texts(texts)
    batch_size = validate_batch_size(args.batch_size)
    config = config_from_args(args)
    core = _make_core(config, core_factory)
    try:
        start = time.perf_counter()
        vectors = core.embed(texts, kind=args.kind, batch_size=batch_size)
        ms = (time.perf_counter() - start) * 1000.0
        payload = {
            "protocol": PROTOCOL,
            "vectors": round_vectors(vectors),
            "dim": int(vectors.shape[1]),
            "count": int(vectors.shape[0]),
            "kind": args.kind,
            "model": core.metadata.model_dump(),
            "ms": round(ms, 3),
        }
        _print_json(payload)
        return 0
    finally:
        core.close()


def _cmd_similarity(args: argparse.Namespace, core_factory: CoreFactory | None) -> int:
    has_text = args.a is not None or args.b is not None
    has_vector = args.a_vector is not None or args.b_vector is not None
    if has_text and has_vector:
        raise LabError("INVALID_INPUT", "use either --a/--b or --a-vector/--b-vector, not both")
    if has_vector:
        if args.a_vector is None or args.b_vector is None:
            raise LabError("INVALID_INPUT", "both --a-vector and --b-vector are required")
        va = _parse_vector_arg(args.a_vector, "--a-vector")
        vb = _parse_vector_arg(args.b_vector, "--b-vector")
        start = time.perf_counter()
        similarity = cosine_similarity(va, vb)
        ms = (time.perf_counter() - start) * 1000.0
        _print_json(
            {
                "protocol": PROTOCOL,
                "similarity": round(similarity, 6),
                "mode": "vector",
                "kind": None,
                "model": None,
                "ms": round(ms, 3),
            }
        )
        return 0
    if args.a is None or args.b is None:
        raise LabError("INVALID_INPUT", "provide --a and --b (or --a-vector and --b-vector)")
    validate_kind(args.kind)
    validate_texts([args.a, args.b])
    config = config_from_args(args)
    core = _make_core(config, core_factory)
    try:
        start = time.perf_counter()
        similarity = core.similarity(a=args.a, b=args.b, kind=args.kind)
        ms = (time.perf_counter() - start) * 1000.0
        _print_json(
            {
                "protocol": PROTOCOL,
                "similarity": round(similarity, 6),
                "mode": "text",
                "kind": args.kind,
                "model": core.metadata.model_dump(),
                "ms": round(ms, 3),
            }
        )
        return 0
    finally:
        core.close()


def _cmd_benchmark(args: argparse.Namespace, core_factory: CoreFactory | None) -> int:
    validate_kind(args.kind)
    if args.iterations < 1:
        raise LabError("INVALID_INPUT", "iterations must be >= 1")
    if args.batch_runs < 1:
        raise LabError("INVALID_INPUT", "batch-runs must be >= 1")
    if args.warmup < 0:
        raise LabError("INVALID_INPUT", "warmup must be >= 0")
    validate_batch_size(args.batch_size)
    config = config_from_args(args)
    result = run_benchmark(
        config,
        iterations=args.iterations,
        batch_size=args.batch_size,
        batch_runs=args.batch_runs,
        warmup=args.warmup,
        kind=args.kind,
        include_worker=not args.skip_worker,
        include_http=not args.skip_http,
        core_factory=core_factory,
    )
    serialized = dumps_result(result)
    if args.output:
        try:
            output_path = Path(args.output)
            if output_path.parent and not output_path.parent.exists():
                output_path.parent.mkdir(parents=True, exist_ok=True)
            output_path.write_text(serialized + "\n", encoding="utf-8")
        except OSError as exc:
            raise LabError("INVALID_INPUT", f"cannot write output file: {exc}") from exc
    if args.json:
        print(serialized)
    else:
        print(format_summary(result))
    return 0


def _cmd_serve(args: argparse.Namespace, core_factory: CoreFactory | None) -> int:
    if not 1 <= args.port <= 65535:
        raise LabError("INVALID_INPUT", "port must be between 1 and 65535")
    config = config_from_args(args)
    try:
        import uvicorn
    except ImportError as exc:
        raise LabError(
            "DEPENDENCY_MISSING",
            'uvicorn is not installed. Run: pip install -e "labs/python[api]"',
        ) from exc
    try:
        from .api import create_app
    except ImportError as exc:
        raise LabError(
            "DEPENDENCY_MISSING",
            'fastapi is not installed. Run: pip install -e "labs/python[api]"',
        ) from exc
    app = create_app(config, preload=args.preload, core_factory=core_factory)
    uvicorn.run(app, host=args.host, port=args.port, log_level=args.log_level)
    return 0


def _cmd_worker(args: argparse.Namespace, core_factory: CoreFactory | None) -> int:
    from .worker import run_worker_with_config

    config = config_from_args(args)
    return run_worker_with_config(config, core_factory=core_factory)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="amadeus-lab",
        description="Amadeus Lab independent Python embedding experiment. "
        "Standalone local lab; no production runtime is modified.",
    )
    parser.add_argument("--version", action="version", version=f"amadeus-lab {__version__}")
    subparsers = parser.add_subparsers(dest="command", metavar="<command>")

    doctor = subparsers.add_parser("doctor", help="Check Python environment, dependencies and model files")
    add_model_cli_arguments(doctor)
    doctor.add_argument("--json", action="store_true", help="Print JSON report only")

    embed = subparsers.add_parser("embed", help="Embed texts (JSON output)")
    add_model_cli_arguments(embed)
    embed.add_argument("--text", action="append", dest="texts", default=None, metavar="TEXT", help="Text to embed (repeatable)")
    embed.add_argument("--input", default=None, metavar="FILE", help="Read texts one per line from FILE ('-' for stdin)")
    embed.add_argument("--kind", default="raw", choices=["raw", "query", "passage"], help="Prefix kind (default: raw = no prefix)")
    embed.add_argument("--batch-size", type=int, default=16, help="Batch size 1-128 (default: 16)")

    similarity = subparsers.add_parser("similarity", help="Cosine similarity between two texts or two vectors (JSON output)")
    add_model_cli_arguments(similarity)
    similarity.add_argument("--a", default=None, help="First text")
    similarity.add_argument("--b", default=None, help="Second text")
    similarity.add_argument("--a-vector", default=None, help="First vector as JSON array or comma-separated numbers")
    similarity.add_argument("--b-vector", default=None, help="Second vector as JSON array or comma-separated numbers")
    similarity.add_argument("--kind", default="raw", choices=["raw", "query", "passage"], help="Prefix kind for text mode")

    benchmark = subparsers.add_parser("benchmark", help="Benchmark core inference, memory, worker and HTTP transport")
    add_model_cli_arguments(benchmark)
    benchmark.add_argument("--json", action="store_true", help="Print full structured JSON to stdout")
    benchmark.add_argument("--output", default=None, metavar="FILE", help="Also write structured JSON to FILE")
    benchmark.add_argument("--iterations", type=int, default=10, help="Warm request iterations (default: 10)")
    benchmark.add_argument("--batch-size", type=int, default=16, help="Batch size 1-128 (default: 16)")
    benchmark.add_argument("--batch-runs", type=int, default=2, help="Batch benchmark runs (default: 2)")
    benchmark.add_argument("--warmup", type=int, default=3, help="Warmup inferences before measurement (default: 3)")
    benchmark.add_argument("--kind", default="raw", choices=["raw", "query", "passage"], help="Prefix kind (default: raw)")
    benchmark.add_argument("--skip-worker", action="store_true", help="Skip worker transport benchmark")
    benchmark.add_argument("--skip-http", action="store_true", help="Skip HTTP transport benchmark")

    serve = subparsers.add_parser("serve", help="Start the optional FastAPI service (default 127.0.0.1:8300)")
    add_model_cli_arguments(serve)
    serve.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    serve.add_argument("--port", type=int, default=8300, help="Bind port (default: 8300)")
    serve.add_argument("--preload", action="store_true", help="Load the model during startup (default: lazy)")
    serve.add_argument("--log-level", default="info", help="Uvicorn log level (default: info)")

    worker = subparsers.add_parser("worker", help="Run the stdio JSONL worker (protocol ta01-lab-protocol-1)")
    add_model_cli_arguments(worker)

    return parser


_COMMANDS: dict[str, Callable[[argparse.Namespace, CoreFactory | None], int]] = {
    "doctor": _cmd_doctor,
    "embed": _cmd_embed,
    "similarity": _cmd_similarity,
    "benchmark": _cmd_benchmark,
    "serve": _cmd_serve,
    "worker": _cmd_worker,
}


def main(argv: list[str] | None = None, *, core_factory: CoreFactory | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if not args.command:
        parser.print_help(sys.stderr)
        return 2
    try:
        handler = _COMMANDS[args.command]
        return handler(args, core_factory)
    except LabError as exc:
        print(f"error [{exc.code}]: {exc.message}", file=sys.stderr)
        return exc.exit_code
    except KeyboardInterrupt:  # pragma: no cover - interactive
        return 130
