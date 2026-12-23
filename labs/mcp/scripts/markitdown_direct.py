"""MarkItDown Python direct-call probe for the Phase 03-D sandbox.

Modes:
  --file <path> [--json]        one-shot subprocess call (cold import each time)
  --repeat N --file <path>      in-process repeated conversion (hot conversion; one import)
  --batch-jsonl                 read JSON lines {"path": "...", "repeat": 1} from stdin,
                                keep one process/import for all conversions

Outputs JSON on stdout. Never performs network fetches: only convert_local/convert
on an explicitly supplied local path. enable_plugins is always False.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import traceback

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass


def convert_one(md, path: str) -> dict:
    t0 = time.perf_counter()
    try:
        result = md.convert_local(path)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        markdown = result.markdown if hasattr(result, "markdown") else str(result)
        title = getattr(result, "title", None)
        return {
            "ok": True,
            "ms": round(elapsed_ms, 3),
            "markdown": markdown,
            "title": title,
            "chars": len(markdown),
        }
    except Exception as exc:  # recorded as data, never crashes the batch
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        chain = []
        cur = exc
        while cur is not None:
            chain.append(type(cur).__name__ + ": " + str(cur))
            cur = getattr(cur, "__cause__", None)
        return {
            "ok": False,
            "ms": round(elapsed_ms, 3),
            "errorType": type(exc).__name__,
            "error": str(exc),
            "errorChain": chain,
        }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--file")
    parser.add_argument("--repeat", type=int, default=1)
    parser.add_argument("--batch-jsonl", action="store_true")
    args = parser.parse_args()

    t_import0 = time.perf_counter()
    from markitdown import MarkItDown  # noqa: WPS433 (intentional import timing)

    import_ms = (time.perf_counter() - t_import0) * 1000.0
    t_init0 = time.perf_counter()
    md = MarkItDown(enable_plugins=False)
    init_ms = (time.perf_counter() - t_init0) * 1000.0

    if args.batch_jsonl:
        for raw in sys.stdin:
            raw = raw.strip()
            if not raw:
                continue
            req = json.loads(raw)
            path = req["path"]
            repeat = int(req.get("repeat", 1))
            runs = [convert_one(md, path) for _ in range(repeat)]
            out = {
                "path": path,
                "importMs": round(import_ms, 3),
                "initMs": round(init_ms, 3),
                "runs": runs,
                "markdown": runs[-1].get("markdown"),
                "ok": runs[-1]["ok"],
                "coldTotalMs": round(import_ms + init_ms + runs[0]["ms"], 3) if runs else None,
            }
            print(json.dumps(out, ensure_ascii=False), flush=True)
        return 0

    if not args.file:
        parser.error("--file is required unless --batch-jsonl")
    runs = [convert_one(md, args.file) for _ in range(max(1, args.repeat))]
    out = {
        "path": args.file,
        "importMs": round(import_ms, 3),
        "initMs": round(init_ms, 3),
        "runs": runs,
        "markdown": runs[-1].get("markdown"),
        "ok": runs[-1]["ok"],
        "coldTotalMs": round(import_ms + init_ms + runs[0]["ms"], 3),
        "processTotalMs": round(sum(r["ms"] for r in runs) + import_ms + init_ms, 3),
    }
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception:
        traceback.print_exc()
        raise SystemExit(2)
