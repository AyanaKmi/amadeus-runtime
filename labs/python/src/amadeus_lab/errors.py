"""Protocol constants and structured lab error type."""
from __future__ import annotations

from typing import Any

PROTOCOL = "ta01-lab-protocol-1"

# Error code -> (http status, cli exit code).
# CLI: 0 success, 1 runtime/model missing, 2 argument/input error.
_ERROR_META: dict[str, tuple[int, int]] = {
    "MODEL_NOT_FOUND": (503, 1),
    "MODEL_RUNTIME_MISSING": (503, 1),
    "MODEL_LOAD_FAILED": (503, 1),
    "DEPENDENCY_MISSING": (503, 1),
    "MODEL_LOADING": (503, 1),
    "INTERNAL_ERROR": (500, 1),
    "RERANK_NOT_IMPLEMENTED": (501, 1),
    "INVALID_INPUT": (400, 2),
    "EMPTY_INPUT": (400, 2),
    "TEXT_TOO_LONG": (400, 2),
    "DIMENSION_MISMATCH": (400, 2),
    "ZERO_VECTOR": (400, 2),
    "UNKNOWN_METHOD": (400, 2),
    "INVALID_JSON": (400, 2),
    "NOT_FOUND": (404, 2),
    "METHOD_NOT_ALLOWED": (405, 2),
    "HTTP_ERROR": (500, 1),
}


class LabError(Exception):
    """Structured error shared by CLI, stdio worker and FastAPI."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        http_status: int | None = None,
        exit_code: int | None = None,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        default_http, default_exit = _ERROR_META.get(code, (500, 1))
        self.code = code
        self.message = message
        self.details = details
        self.http_status = default_http if http_status is None else http_status
        self.exit_code = default_exit if exit_code is None else exit_code

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details is not None:
            data["details"] = self.details
        return data

    def __str__(self) -> str:  # pragma: no cover - trivial
        return f"{self.code}: {self.message}"
