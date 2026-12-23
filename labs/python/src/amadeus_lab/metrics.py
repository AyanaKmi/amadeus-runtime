"""Process memory and latency summarisation helpers (cross-platform)."""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import math
import os
import sys
from typing import Iterable, Sequence


class _PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", wt.DWORD),
        ("PageFaultCount", wt.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


def _windows_memory_mb() -> dict[str, float] | None:
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        psapi = ctypes.WinDLL("psapi", use_last_error=True)
        kernel32.GetCurrentProcess.restype = wt.HANDLE
        psapi.GetProcessMemoryInfo.argtypes = [
            wt.HANDLE,
            ctypes.POINTER(_PROCESS_MEMORY_COUNTERS),
            wt.DWORD,
        ]
        psapi.GetProcessMemoryInfo.restype = wt.BOOL
        counters = _PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(_PROCESS_MEMORY_COUNTERS)
        ok = psapi.GetProcessMemoryInfo(
            kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb
        )
        if not ok:
            return None
        return {
            "rssMB": round(counters.WorkingSetSize / 1024 / 1024, 2),
            "peakRssMB": round(counters.PeakWorkingSetSize / 1024 / 1024, 2),
        }
    except Exception:
        return None


def _posix_memory_mb() -> dict[str, float] | None:
    rss_mb: float | None = None
    peak_mb: float | None = None
    try:
        import resource

        usage = resource.getrusage(resource.RUSAGE_SELF)
        # ru_maxrss is bytes on macOS and kilobytes on Linux.
        scale = 1.0 if sys.platform == "darwin" else 1024.0
        peak_mb = usage.ru_maxrss * scale / 1024 / 1024
    except Exception:
        pass
    try:
        with open("/proc/self/statm", encoding="ascii") as handle:
            pages = int(handle.read().split()[1])
        rss_mb = pages * float(os.sysconf("SC_PAGE_SIZE")) / 1024 / 1024
    except Exception:
        pass
    if rss_mb is None and peak_mb is None:
        return None
    return {
        "rssMB": round(rss_mb, 2) if rss_mb is not None else None,
        "peakRssMB": round(peak_mb, 2) if peak_mb is not None else None,
    }


def process_memory_mb() -> dict[str, float | None]:
    """Return current RSS and peak RSS in MB for this process."""
    info = _windows_memory_mb() if sys.platform == "win32" else _posix_memory_mb()
    if info is None:
        return {"rssMB": None, "peakRssMB": None}
    return info


def percentile(values: Sequence[float], p: float) -> float | None:
    """Nearest-rank percentile."""
    ordered = sorted(float(v) for v in values)
    if not ordered:
        return None
    if p <= 0:
        return ordered[0]
    if p >= 100:
        return ordered[-1]
    index = math.ceil(p / 100.0 * len(ordered)) - 1
    return ordered[max(0, min(len(ordered) - 1, index))]


def _r(value: float | None, digits: int = 3) -> float | None:
    return None if value is None else round(float(value), digits)


def summarize_latencies(values: Iterable[float]) -> dict[str, float | int | None]:
    """Summarise millisecond latencies with stable keys."""
    samples = [float(v) for v in values]
    if not samples:
        return {
            "runs": 0,
            "minMs": None,
            "p50Ms": None,
            "p95Ms": None,
            "maxMs": None,
            "meanMs": None,
            "perSecond": None,
        }
    total = sum(samples)
    return {
        "runs": len(samples),
        "minMs": _r(min(samples)),
        "p50Ms": _r(percentile(samples, 50)),
        "p95Ms": _r(percentile(samples, 95)),
        "maxMs": _r(max(samples)),
        "meanMs": _r(total / len(samples)),
        "perSecond": _r(len(samples) / (total / 1000.0)) if total > 0 else None,
    }
