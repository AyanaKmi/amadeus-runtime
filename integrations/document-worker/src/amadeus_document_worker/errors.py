"""Structured worker errors shared by protocol, validation and converters."""
from __future__ import annotations

from typing import Any

ERROR_CODES = frozenset(
    {
        "UNAVAILABLE",
        "DEPENDENCY_MISSING",
        "UNSUPPORTED_FORMAT",
        "INVALID_REQUEST",
        "INVALID_INPUT",
        "FILE_CORRUPT",
        "EMPTY_CONTENT",
        "NO_TEXT_LAYER",
        "EXTENSION_MISMATCH",
        "TOO_LARGE",
        "OUTPUT_LIMIT",
        "TIMEOUT",
        "INTERNAL_ERROR",
        "UNKNOWN_METHOD",
        "INVALID_JSON",
    }
)


class WorkerError(Exception):
    """Error with a stable protocol code, message and optional JSON details."""

    def __init__(self, code: str, message: str, *, details: Any = None) -> None:
        if code not in ERROR_CODES:
            code = "INTERNAL_ERROR"
        super().__init__(message)
        self.code = code
        self.message = str(message)
        self.details = details

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details is not None:
            payload["details"] = self.details
        return payload
