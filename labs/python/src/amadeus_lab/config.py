"""Model configuration, path resolution and metadata.

Path resolution precedence (highest first):
  1. explicit CLI arguments (--model-dir / --model / --tokenizer)
  2. environment variables
  3. relative project lookup (cwd/models/..., cwd/model-cache/Xenova/..., <labs/python>/models/...)

No machine-specific absolute path is hard-coded here.
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
from typing import Any, Mapping

from pydantic import BaseModel, Field

from .errors import LabError

DEFAULT_MODEL_ID = "Xenova/multilingual-e5-small"
DEFAULT_REVISION = "main"
DEFAULT_PRECISION: str | None = None  # derived from file name
DEFAULT_POOLING = "mean"
DEFAULT_QUERY_PREFIX = "query: "
DEFAULT_PASSAGE_PREFIX = "passage: "
DEFAULT_MAX_LENGTH = 512
DEFAULT_PROVIDER = "CPUExecutionProvider"
DEFAULT_EXPECTED_DIM = 384
DEFAULT_MAX_TEXT_CHARS = 20000
DEFAULT_MODEL_SUBDIR = Path("models") / "multilingual-e5-small"

MODEL_FILE_CANDIDATES = (
    "onnx/model_quantized.onnx",
    "onnx/model.onnx",
    "model_quantized.onnx",
    "model.onnx",
)
TOKENIZER_FILE_CANDIDATES = ("tokenizer.json", "onnx/tokenizer.json")

ENV_MODEL_DIR = "AMADEUS_LAB_MODEL_DIR"
ENV_MODEL_PATH = "AMADEUS_LAB_MODEL_PATH"
ENV_TOKENIZER_PATH = "AMADEUS_LAB_TOKENIZER_PATH"
ENV_MODEL_ID = "AMADEUS_LAB_MODEL_ID"
ENV_MODEL_REVISION = "AMADEUS_LAB_MODEL_REVISION"
ENV_PRECISION = "AMADEUS_LAB_PRECISION"
ENV_QUERY_PREFIX = "AMADEUS_LAB_QUERY_PREFIX"
ENV_PASSAGE_PREFIX = "AMADEUS_LAB_PASSAGE_PREFIX"
ENV_PROVIDER = "AMADEUS_LAB_PROVIDER"
ENV_EXPECTED_DIM = "AMADEUS_LAB_DIM"
ENV_MAX_LENGTH = "AMADEUS_LAB_MAX_LENGTH"


class ModelMetadata(BaseModel):
    """Public model metadata shared by CLI JSON, worker ready event and HTTP."""

    id: str
    revision: str
    dim: int
    precision: str
    pooling: str = DEFAULT_POOLING
    normalize: bool = True
    query_prefix: str = DEFAULT_QUERY_PREFIX
    passage_prefix: str = DEFAULT_PASSAGE_PREFIX
    max_length: int = DEFAULT_MAX_LENGTH
    provider: str = DEFAULT_PROVIDER


class ModelConfig(BaseModel):
    """Resolved runtime configuration (paths may be missing until validated)."""

    model_path: Path
    tokenizer_path: Path
    model_id: str = DEFAULT_MODEL_ID
    revision: str = DEFAULT_REVISION
    precision: str | None = DEFAULT_PRECISION
    pooling: str = DEFAULT_POOLING
    query_prefix: str = DEFAULT_QUERY_PREFIX
    passage_prefix: str = DEFAULT_PASSAGE_PREFIX
    max_length: int = DEFAULT_MAX_LENGTH
    provider: str = DEFAULT_PROVIDER
    expected_dim: int = DEFAULT_EXPECTED_DIM
    max_text_chars: int = DEFAULT_MAX_TEXT_CHARS

    def resolved_precision(self) -> str:
        if self.precision:
            return self.precision
        name = self.model_path.name.lower()
        if "quantized" in name or "int8" in name or "q8" in name:
            return "q8"
        return "fp32"

    def model_metadata(self, *, dim: int | None = None, provider: str | None = None) -> ModelMetadata:
        return ModelMetadata(
            id=self.model_id,
            revision=self.revision,
            dim=int(dim if dim is not None else self.expected_dim),
            precision=self.resolved_precision(),
            pooling=self.pooling,
            normalize=True,
            query_prefix=self.query_prefix,
            passage_prefix=self.passage_prefix,
            max_length=self.max_length,
            provider=provider or self.provider,
        )

    def missing_files(self) -> list[str]:
        missing: list[str] = []
        if not self.model_path.is_file():
            missing.append(f"model: {self.model_path}")
        if not self.tokenizer_path.is_file():
            missing.append(f"tokenizer: {self.tokenizer_path}")
        return missing

    def file_error(self) -> LabError:
        missing = self.missing_files()
        hint = (
            f"missing model files: {'; '.join(missing)}. "
            "Pass --model-dir/--model/--tokenizer or set AMADEUS_LAB_MODEL_DIR "
            "(or AMADEUS_LAB_MODEL_PATH + AMADEUS_LAB_TOKENIZER_PATH) to a local "
            "multilingual-e5-small directory containing onnx/model_quantized.onnx "
            "(or onnx/model.onnx) and tokenizer.json."
        )
        return LabError("MODEL_NOT_FOUND", hint, details={"missing": missing})


def _env(env: Mapping[str, str], name: str) -> str | None:
    value = env.get(name)
    if value is None:
        return None
    value = value.strip()
    return value if value != "" else None


def _resolve_path(value: str | Path, cwd: Path) -> Path:
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = cwd / path
    return path.resolve()


def _first_existing(base: Path, candidates: tuple[str, ...]) -> Path:
    for rel in candidates:
        candidate = base / rel
        if candidate.is_file():
            return candidate.resolve()
    return (base / candidates[0]).resolve()


def _find_model_near(directory: Path) -> Path:
    for base in (directory, directory / "onnx", directory.parent):
        found = _first_existing(base, ("model_quantized.onnx", "model.onnx")) if base != directory else _first_existing(base, MODEL_FILE_CANDIDATES)
        if found.is_file():
            return found
    return (directory / MODEL_FILE_CANDIDATES[0]).resolve()


def _find_tokenizer_near(directory: Path) -> Path:
    for base in (directory, directory / "onnx", directory.parent):
        found = _first_existing(base, ("tokenizer.json",))
        if found.is_file():
            return found
    return (directory / "tokenizer.json").resolve()


def resolve_model_config(
    *,
    model_dir: str | Path | None = None,
    model_path: str | Path | None = None,
    tokenizer_path: str | Path | None = None,
    model_id: str | None = None,
    revision: str | None = None,
    precision: str | None = None,
    query_prefix: str | None = None,
    passage_prefix: str | None = None,
    max_length: int | None = None,
    provider: str | None = None,
    expected_dim: int | None = None,
    env: Mapping[str, str] | None = None,
    cwd: str | Path | None = None,
) -> ModelConfig:
    environ: Mapping[str, str] = os.environ if env is None else env
    workdir = Path(cwd).resolve() if cwd is not None else Path.cwd().resolve()
    package_root = Path(__file__).resolve().parents[2]  # labs/python

    chosen_dir_raw = model_dir or _env(environ, ENV_MODEL_DIR)
    chosen_model_raw = model_path or _env(environ, ENV_MODEL_PATH)
    chosen_tokenizer_raw = tokenizer_path or _env(environ, ENV_TOKENIZER_PATH)

    if chosen_dir_raw:
        base = _resolve_path(chosen_dir_raw, workdir)
        resolved_model = (
            _resolve_path(chosen_model_raw, workdir)
            if chosen_model_raw
            else _first_existing(base, MODEL_FILE_CANDIDATES)
        )
        resolved_tokenizer = (
            _resolve_path(chosen_tokenizer_raw, workdir)
            if chosen_tokenizer_raw
            else _first_existing(base, TOKENIZER_FILE_CANDIDATES)
        )
    elif chosen_model_raw or chosen_tokenizer_raw:
        if chosen_model_raw:
            resolved_model = _resolve_path(chosen_model_raw, workdir)
            if chosen_tokenizer_raw:
                resolved_tokenizer = _resolve_path(chosen_tokenizer_raw, workdir)
            else:
                resolved_tokenizer = _find_tokenizer_near(resolved_model.parent)
        else:
            assert chosen_tokenizer_raw is not None
            resolved_tokenizer = _resolve_path(chosen_tokenizer_raw, workdir)
            resolved_model = _find_model_near(resolved_tokenizer.parent)
    else:
        candidates = [
            workdir / "models" / "multilingual-e5-small",
            workdir / "model-cache" / "Xenova" / "multilingual-e5-small",
            package_root / DEFAULT_MODEL_SUBDIR,
        ]
        chosen = None
        for candidate in candidates:
            if _first_existing(candidate, MODEL_FILE_CANDIDATES).is_file() and _first_existing(
                candidate, TOKENIZER_FILE_CANDIDATES
            ).is_file():
                chosen = candidate
                break
        if chosen is None:
            chosen = package_root / DEFAULT_MODEL_SUBDIR
        resolved_model = _first_existing(chosen, MODEL_FILE_CANDIDATES)
        resolved_tokenizer = _first_existing(chosen, TOKENIZER_FILE_CANDIDATES)

    def pick(value: Any, env_name: str, default: Any) -> Any:
        if value is not None:
            return value
        from_env = environ.get(env_name)
        if from_env is not None and from_env != "":
            return from_env
        return default

    # Prefixes may legitimately be empty strings, so only fall back on None/unset.
    if query_prefix is not None:
        q_prefix = query_prefix
    elif ENV_QUERY_PREFIX in environ:
        q_prefix = environ[ENV_QUERY_PREFIX]
    else:
        q_prefix = DEFAULT_QUERY_PREFIX
    if passage_prefix is not None:
        p_prefix = passage_prefix
    elif ENV_PASSAGE_PREFIX in environ:
        p_prefix = environ[ENV_PASSAGE_PREFIX]
    else:
        p_prefix = DEFAULT_PASSAGE_PREFIX

    raw_max_length = pick(max_length, ENV_MAX_LENGTH, DEFAULT_MAX_LENGTH)
    try:
        max_length_value = int(raw_max_length)
    except (TypeError, ValueError) as exc:
        raise LabError("INVALID_INPUT", f"max_length must be an integer, got {raw_max_length!r}") from exc
    if not 1 <= max_length_value <= 4096:
        raise LabError("INVALID_INPUT", "max_length must be between 1 and 4096")

    raw_dim = pick(expected_dim, ENV_EXPECTED_DIM, DEFAULT_EXPECTED_DIM)
    try:
        dim_value = int(raw_dim)
    except (TypeError, ValueError) as exc:
        raise LabError("INVALID_INPUT", f"expected_dim must be an integer, got {raw_dim!r}") from exc
    if dim_value < 1:
        raise LabError("INVALID_INPUT", "expected_dim must be >= 1")

    return ModelConfig(
        model_path=resolved_model,
        tokenizer_path=resolved_tokenizer,
        model_id=str(pick(model_id, ENV_MODEL_ID, DEFAULT_MODEL_ID)),
        revision=str(pick(revision, ENV_MODEL_REVISION, DEFAULT_REVISION)),
        precision=pick(precision, ENV_PRECISION, None),
        pooling=DEFAULT_POOLING,
        query_prefix=str(q_prefix),
        passage_prefix=str(p_prefix),
        max_length=max_length_value,
        provider=str(pick(provider, ENV_PROVIDER, DEFAULT_PROVIDER)),
        expected_dim=dim_value,
    )


def add_model_cli_arguments(parser: argparse.ArgumentParser) -> None:
    group = parser.add_argument_group("model options")
    group.add_argument(
        "--model-dir",
        default=None,
        help="Model directory containing onnx/model_quantized.onnx (or onnx/model.onnx) and tokenizer.json "
        "(env: AMADEUS_LAB_MODEL_DIR)",
    )
    group.add_argument("--model", default=None, help="Path to ONNX model file (env: AMADEUS_LAB_MODEL_PATH)")
    group.add_argument("--tokenizer", default=None, help="Path to tokenizer.json (env: AMADEUS_LAB_TOKENIZER_PATH)")
    group.add_argument("--model-id", default=None, help=f"Model id metadata (default: {DEFAULT_MODEL_ID})")
    group.add_argument("--revision", default=None, help=f"Model revision metadata (default: {DEFAULT_REVISION})")
    group.add_argument("--precision", default=None, help="Precision metadata override (default: derived from file name)")
    group.add_argument("--query-prefix", default=None, help=f"Prefix for kind=query (default: {DEFAULT_QUERY_PREFIX!r})")
    group.add_argument(
        "--passage-prefix", default=None, help=f"Prefix for kind=passage (default: {DEFAULT_PASSAGE_PREFIX!r})"
    )
    group.add_argument("--max-length", type=int, default=None, help=f"Tokenizer truncation max_length (default: {DEFAULT_MAX_LENGTH})")
    group.add_argument("--provider", default=None, help=f"ONNX Runtime provider (default: {DEFAULT_PROVIDER})")


def config_from_args(args: argparse.Namespace) -> ModelConfig:
    return resolve_model_config(
        model_dir=getattr(args, "model_dir", None),
        model_path=getattr(args, "model", None),
        tokenizer_path=getattr(args, "tokenizer", None),
        model_id=getattr(args, "model_id", None),
        revision=getattr(args, "revision", None),
        precision=getattr(args, "precision", None),
        query_prefix=getattr(args, "query_prefix", None),
        passage_prefix=getattr(args, "passage_prefix", None),
        max_length=getattr(args, "max_length", None),
        provider=getattr(args, "provider", None),
    )
