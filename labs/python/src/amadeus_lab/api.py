"""Optional FastAPI adapter for the shared embedding core.

Design boundaries:
  - local experiment service only (default bind 127.0.0.1 via CLI `serve`)
  - no user system, no database, no background jobs
  - lazy model loading by default; GET /health never blocks on model load
  - all errors use {"error": {"code", "message"}} with explicit 400/404/501/503
"""
from __future__ import annotations

import asyncio
import logging
import time
from contextlib import asynccontextmanager
from typing import Any, Callable, Literal

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import __version__
from .config import ModelConfig
from .errors import PROTOCOL, LabError
from .inference import (
    EmbeddingCore,
    InferenceService,
    cosine_similarity,
    round_vector,
    validate_vector,
)
logger = logging.getLogger("amadeus_lab.api")

Kind = Literal["raw", "query", "passage"]


# ---------------------------------------------------------------------------
# Pydantic request / response models (OpenAPI is generated automatically)
# ---------------------------------------------------------------------------
class EmbedRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    texts: list[str] = Field(..., description="Texts to embed; output order matches input order")
    kind: Kind = Field("raw", description="raw = no prefix (default); query/passage apply configured prefixes")
    batch_size: int = Field(16, ge=1, le=128)
    model: str | None = Field(None, description="Optional model id; must match the configured model")


class SimilarityRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    a: str | None = Field(None, description="First text (text mode)")
    b: str | None = Field(None, description="Second text (text mode)")
    aVector: list[float] | None = Field(None, description="First vector (vector mode, no model load needed)")
    bVector: list[float] | None = Field(None, description="Second vector (vector mode)")
    kind: Kind = Field("raw", description="Prefix kind used in text mode")
    model: str | None = None


class RerankRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str
    passages: list[str] = Field(..., min_length=1, max_length=64)


class ErrorBody(BaseModel):
    code: str
    message: str
    details: Any | None = None


class ErrorResponse(BaseModel):
    error: ErrorBody


class EmbedResponse(BaseModel):
    protocol: str = PROTOCOL
    vectors: list[list[float]]
    dim: int
    count: int
    kind: Kind
    model: dict[str, Any]
    ms: float


class SimilarityResponse(BaseModel):
    protocol: str = PROTOCOL
    similarity: float
    mode: Literal["text", "vector"]
    kind: Kind | None = None
    model: dict[str, Any] | None = None
    ms: float


class HealthResponse(BaseModel):
    status: Literal["ready", "loading", "model_missing"]
    model_loaded: bool
    service_ready: bool = True
    protocol: str = PROTOCOL
    model: dict[str, Any]
    dim: int | None = None
    providers: list[str]
    load_ms: float | None = None
    memory: dict[str, Any]
    error: dict[str, Any] | None = None
    pid: int


class ModelsResponse(BaseModel):
    protocol: str = PROTOCOL
    models: list[dict[str, Any]]
    count: int
    default: str
    loaded: bool


class ModelResponse(BaseModel):
    protocol: str = PROTOCOL
    model: dict[str, Any]
    loaded: bool


# ---------------------------------------------------------------------------
# App factory
# ---------------------------------------------------------------------------
def create_app(
    config: ModelConfig,
    *,
    preload: bool = False,
    service: InferenceService | None = None,
    core_factory: Callable[[ModelConfig], EmbeddingCore] | None = None,
) -> FastAPI:
    """Create the FastAPI app. `preload=True` loads the model during startup."""
    svc = service if service is not None else InferenceService(config, core_factory=core_factory)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.service = svc
        if preload:
            try:
                await asyncio.to_thread(svc.ensure_loaded)
            except LabError as exc:
                # Keep serving: /health reports model_missing and requests return 503.
                logger.warning("model preload failed: %s", exc)
        try:
            yield
        finally:
            svc.close()

    app = FastAPI(
        title="Amadeus Lab Inference API",
        version=__version__,
        description=(
            "Independent Python embedding lab. Shared ONNX embedding core; "
            "lazy model loading by default; local experiment only."
        ),
        lifespan=lifespan,
    )
    app.state.service = svc
    app.state.config = config

    def get_service(request: Request) -> InferenceService:
        return request.app.state.service  # type: ignore[no-any-return]

    # -- error handlers ----------------------------------------------------
    @app.exception_handler(LabError)
    async def lab_error_handler(_request: Request, exc: LabError) -> JSONResponse:
        return JSONResponse(status_code=exc.http_status, content={"error": exc.to_dict()})

    @app.exception_handler(RequestValidationError)
    async def validation_error_handler(_request: Request, exc: RequestValidationError) -> JSONResponse:
        details = []
        for error in exc.errors():
            details.append(
                {
                    "loc": [str(part) for part in error.get("loc", [])],
                    "msg": str(error.get("msg", "")),
                    "type": str(error.get("type", "")),
                }
            )
        return JSONResponse(
            status_code=400,
            content={
                "error": {
                    "code": "INVALID_INPUT",
                    "message": "request validation failed",
                    "details": details,
                }
            },
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_error_handler(_request: Request, exc: StarletteHTTPException) -> JSONResponse:
        if exc.status_code == 404:
            code = "NOT_FOUND"
        elif exc.status_code == 405:
            code = "METHOD_NOT_ALLOWED"
        else:
            code = "HTTP_ERROR"
        return JSONResponse(
            status_code=exc.status_code,
            content={"error": {"code": code, "message": str(exc.detail)}},
        )

    def check_model_name(svc_ref: InferenceService, requested: str | None) -> None:
        if requested is not None and requested != svc_ref.config.model_id:
            raise LabError(
                "MODEL_NOT_FOUND",
                f"model '{requested}' is not configured (available: '{svc_ref.config.model_id}')",
                http_status=404,
            )

    # -- endpoints ---------------------------------------------------------
    @app.get("/health", response_model=HealthResponse, tags=["meta"])
    def health(request: Request) -> dict[str, Any]:
        """Always 200 when the service is up; status separates service from model load."""
        return get_service(request).health()

    @app.get("/models", response_model=ModelsResponse, tags=["meta"])
    def list_models(request: Request) -> dict[str, Any]:
        svc_ref = get_service(request)
        metadata = svc_ref.model_metadata()
        return {
            "protocol": PROTOCOL,
            "models": [metadata],
            "count": 1,
            "default": svc_ref.config.model_id,
            "loaded": svc_ref.model_loaded,
        }

    @app.get("/models/{model_id:path}", response_model=ModelResponse, tags=["meta"])
    def get_model(model_id: str, request: Request) -> dict[str, Any]:
        svc_ref = get_service(request)
        if model_id != svc_ref.config.model_id:
            raise LabError(
                "MODEL_NOT_FOUND",
                f"model '{model_id}' is not configured (available: '{svc_ref.config.model_id}')",
                http_status=404,
            )
        return {"protocol": PROTOCOL, "model": svc_ref.model_metadata(), "loaded": svc_ref.model_loaded}

    @app.post("/embed", response_model=EmbedResponse, tags=["inference"])
    def embed(req: EmbedRequest, request: Request) -> dict[str, Any]:
        svc_ref = get_service(request)
        check_model_name(svc_ref, req.model)
        core = svc_ref.ensure_loaded()
        t0 = time.perf_counter()
        vectors = core.embed(req.texts, kind=req.kind, batch_size=req.batch_size)
        ms = (time.perf_counter() - t0) * 1000.0
        return {
            "protocol": PROTOCOL,
            "vectors": [round_vector(row) for row in vectors],
            "dim": int(vectors.shape[1]),
            "count": int(vectors.shape[0]),
            "kind": req.kind,
            "model": core.metadata.model_dump(),
            "ms": round(ms, 3),
        }

    @app.post("/similarity", response_model=SimilarityResponse, tags=["inference"])
    def similarity(req: SimilarityRequest, request: Request) -> dict[str, Any]:
        svc_ref = get_service(request)
        check_model_name(svc_ref, req.model)
        text_mode = req.a is not None or req.b is not None
        vector_mode = req.aVector is not None or req.bVector is not None
        if text_mode and vector_mode:
            raise LabError("INVALID_INPUT", "provide either a/b or aVector/bVector, not both")
        if text_mode:
            if req.a is None or req.b is None:
                raise LabError("INVALID_INPUT", "both a and b are required for text similarity")
            core = svc_ref.ensure_loaded()
            t0 = time.perf_counter()
            value = core.similarity(a=req.a, b=req.b, kind=req.kind)
            ms = (time.perf_counter() - t0) * 1000.0
            return {
                "protocol": PROTOCOL,
                "similarity": round(value, 6),
                "mode": "text",
                "kind": req.kind,
                "model": core.metadata.model_dump(),
                "ms": round(ms, 3),
            }
        if vector_mode:
            if req.aVector is None or req.bVector is None:
                raise LabError("INVALID_INPUT", "both aVector and bVector are required for vector similarity")
            t0 = time.perf_counter()
            va = validate_vector(req.aVector, "aVector")
            vb = validate_vector(req.bVector, "bVector")
            value = cosine_similarity(va, vb)
            ms = (time.perf_counter() - t0) * 1000.0
            return {
                "protocol": PROTOCOL,
                "similarity": round(value, 6),
                "mode": "vector",
                "kind": None,
                "model": None,
                "ms": round(ms, 3),
            }
        raise LabError("INVALID_INPUT", "provide a/b or aVector/bVector")

    @app.post("/rerank", tags=["inference"])
    def rerank(_req: RerankRequest) -> None:
        raise LabError(
            "RERANK_NOT_IMPLEMENTED",
            "rerank is not implemented in the Python Lab experiment; it returns 501 by design",
            http_status=501,
        )

    return app
