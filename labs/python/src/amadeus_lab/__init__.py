"""Amadeus Lab: independent Python embedding experiment package.

This package is a laboratory project. It does not change the Node.js runtime
and does not require a model download for its core CLI/worker protocol tests.
"""
from __future__ import annotations

from .errors import PROTOCOL, LabError

__version__ = "0.1.0"

__all__ = ["__version__", "PROTOCOL", "LabError"]
