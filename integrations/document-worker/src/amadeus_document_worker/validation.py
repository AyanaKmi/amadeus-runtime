"""Request parameter, path, signature and container validation.

All checks here use the standard library only. They run before any document
parser touches the file so malformed, disguised, encrypted or oversized input
fails with a stable error code.
"""
from __future__ import annotations

import os
import re
import stat
import zipfile
from dataclasses import dataclass
from typing import Any
from xml.etree import ElementTree as ET

from .constants import (
    DEFAULT_MAX_CHARS,
    MAX_INPUT_BYTES,
    MAX_MAX_CHARS,
    MAX_ZIP_COMPRESSION_RATIO,
    MAX_ZIP_ENTRIES,
    MAX_ZIP_ENTRY_BYTES,
    MAX_ZIP_UNCOMPRESSED_BYTES,
    MIN_MAX_CHARS,
    SUPPORTED_FORMATS,
)
from .errors import WorkerError

_URL_SCHEME_RE = re.compile(r"^(?:[A-Za-z][A-Za-z0-9+.-]*://|(?:file|http|https|data|ftp):)", re.IGNORECASE)

_ZIP_MAGICS = (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")
_OLE_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"

_OOXML_REQUIRED = {
    "docx": "word/document.xml",
    "xlsx": "xl/workbook.xml",
    "pptx": "ppt/presentation.xml",
}
_OOXML_ROOT_NAMES = {
    "docx": "document",
    "xlsx": "workbook",
    "pptx": "presentation",
}
_OOXML_MARKERS = {
    "docx": ("word/document.xml", "word/"),
    "xlsx": ("xl/workbook.xml", "xl/"),
    "pptx": ("ppt/presentation.xml", "ppt/"),
}


@dataclass(frozen=True)
class ConvertRequest:
    input_path: str
    format: str
    max_chars: int
    file_name: str | None


@dataclass(frozen=True)
class ValidatedFile:
    path: str
    format: str
    size: int


def validate_convert_params(params: Any) -> ConvertRequest:
    if not isinstance(params, dict):
        raise WorkerError("INVALID_INPUT", "params must be a JSON object")

    allowed = {"inputPath", "format", "maxChars", "fileName"}
    unknown = sorted(set(params) - allowed)
    if unknown:
        raise WorkerError(
            "INVALID_INPUT",
            f"unknown convert parameter(s): {', '.join(unknown)}",
            details={"unknown": unknown},
        )

    fmt = params.get("format")
    if not isinstance(fmt, str) or not fmt:
        raise WorkerError("INVALID_INPUT", "format must be a non-empty string")
    if fmt not in SUPPORTED_FORMATS:
        raise WorkerError(
            "UNSUPPORTED_FORMAT",
            f"unsupported format: {fmt}",
            details={"format": fmt, "supported": list(SUPPORTED_FORMATS)},
        )

    max_chars = params.get("maxChars", DEFAULT_MAX_CHARS)
    if isinstance(max_chars, bool) or not isinstance(max_chars, int):
        raise WorkerError("INVALID_INPUT", "maxChars must be an integer")
    if max_chars < MIN_MAX_CHARS or max_chars > MAX_MAX_CHARS:
        raise WorkerError(
            "INVALID_INPUT",
            f"maxChars must be between {MIN_MAX_CHARS} and {MAX_MAX_CHARS}",
            details={"maxChars": max_chars, "min": MIN_MAX_CHARS, "max": MAX_MAX_CHARS},
        )

    file_name = params.get("fileName")
    if file_name is not None:
        if not isinstance(file_name, str) or not file_name:
            raise WorkerError("INVALID_INPUT", "fileName must be a non-empty string when provided")
        if "\x00" in file_name or len(file_name) > 1024:
            raise WorkerError("INVALID_INPUT", "fileName is invalid or too long")
        # Metadata only: keep the base name to avoid echoing arbitrary paths.
        file_name = os.path.basename(file_name.replace("\\", "/")) or file_name

    raw_path = params.get("inputPath")
    if not isinstance(raw_path, str) or not raw_path:
        raise WorkerError("INVALID_INPUT", "inputPath must be a non-empty string")
    if "\x00" in raw_path:
        raise WorkerError("INVALID_INPUT", "inputPath must not contain NUL bytes")
    if _URL_SCHEME_RE.match(raw_path):
        raise WorkerError("INVALID_INPUT", "inputPath must be a local filesystem path, not a URL")
    if not os.path.isabs(raw_path):
        raise WorkerError("INVALID_INPUT", "inputPath must be an absolute local path")
    if os.name == "nt":
        # Reject UNC shares, device paths and extended UNC paths (network access).
        if raw_path.startswith(("\\\\", "//")):
            raise WorkerError("INVALID_INPUT", "UNC/network or device paths are not allowed")
    elif raw_path.startswith("//"):
        raise WorkerError("INVALID_INPUT", "network paths are not allowed")

    return ConvertRequest(
        input_path=raw_path,
        format=fmt,
        max_chars=max_chars,
        file_name=file_name,
    )


def validate_extract_params(params: Any) -> ConvertRequest:
    """Validate `extract` params: {inputPath, format, fileName?}.

    Shares path/URL/extension metadata rules with `convert` without accepting
    the convert-only `maxChars` parameter (segmenting happens in Node).
    """
    if not isinstance(params, dict):
        raise WorkerError("INVALID_INPUT", "params must be a JSON object")

    allowed = {"inputPath", "format", "fileName"}
    unknown = sorted(set(params) - allowed)
    if unknown:
        raise WorkerError(
            "INVALID_INPUT",
            f"unknown extract parameter(s): {', '.join(unknown)}",
            details={"unknown": unknown},
        )

    fmt = params.get("format")
    if not isinstance(fmt, str) or not fmt:
        raise WorkerError("INVALID_INPUT", "format must be a non-empty string")
    if fmt not in SUPPORTED_FORMATS:
        raise WorkerError(
            "UNSUPPORTED_FORMAT",
            f"unsupported format: {fmt}",
            details={"format": fmt, "supported": list(SUPPORTED_FORMATS)},
        )

    file_name = params.get("fileName")
    if file_name is not None:
        if not isinstance(file_name, str) or not file_name:
            raise WorkerError("INVALID_INPUT", "fileName must be a non-empty string when provided")
        if "\x00" in file_name or len(file_name) > 1024:
            raise WorkerError("INVALID_INPUT", "fileName is invalid or too long")
        file_name = os.path.basename(file_name.replace("\\", "/")) or file_name

    raw_path = params.get("inputPath")
    if not isinstance(raw_path, str) or not raw_path:
        raise WorkerError("INVALID_INPUT", "inputPath must be a non-empty string")
    if "\x00" in raw_path:
        raise WorkerError("INVALID_INPUT", "inputPath must not contain NUL bytes")
    if _URL_SCHEME_RE.match(raw_path):
        raise WorkerError("INVALID_INPUT", "inputPath must be a local filesystem path, not a URL")
    if not os.path.isabs(raw_path):
        raise WorkerError("INVALID_INPUT", "inputPath must be an absolute local path")
    if os.name == "nt":
        if raw_path.startswith(("\\\\", "//")):
            raise WorkerError("INVALID_INPUT", "UNC/network or device paths are not allowed")
    elif raw_path.startswith("//"):
        raise WorkerError("INVALID_INPUT", "network paths are not allowed")

    return ConvertRequest(
        input_path=raw_path,
        format=fmt,
        max_chars=MAX_MAX_CHARS,
        file_name=file_name,
    )


def _looks_like_text(data: bytes) -> bool:
    if not data:
        return False
    if b"\x00" in data[:512]:
        return False
    sample = data[:512]
    printable = sum(1 for b in sample if b in (9, 10, 12, 13) or 32 <= b < 127 or b >= 128)
    return printable / len(sample) >= 0.9


def _file_contains_any(fh: Any, needles: tuple[bytes, ...]) -> bool:
    fh.seek(0)
    overlap = max(len(n) for n in needles) - 1
    tail = b""
    while True:
        chunk = fh.read(1024 * 1024)
        if not chunk:
            return False
        data = tail + chunk
        if any(n in data for n in needles):
            return True
        tail = data[-overlap:] if overlap > 0 else b""


def _validate_pdf(fh: Any, size: int, path: str) -> None:
    head = fh.read(1024)
    if b"%PDF-" not in head:
        if any(head.startswith(m) for m in _ZIP_MAGICS) or head.startswith(_OLE_MAGIC):
            raise WorkerError(
                "EXTENSION_MISMATCH",
                "file content is ZIP/OLE, not PDF",
                details={"format": "pdf"},
            )
        if _looks_like_text(head):
            raise WorkerError(
                "EXTENSION_MISMATCH",
                "file content looks like plain text, not PDF",
                details={"format": "pdf"},
            )
        raise WorkerError("FILE_CORRUPT", "PDF header (%PDF-) is missing", details={"format": "pdf"})

    # Encrypted PDFs expose /Encrypt in the trailer near the end of the file.
    fh.seek(max(0, size - 65536))
    tail = fh.read(65536)
    if b"/Encrypt" in tail:
        raise WorkerError(
            "UNSUPPORTED_FORMAT",
            "encrypted PDF documents are not supported",
            details={"format": "pdf", "reason": "encrypted"},
        )


def _validate_ooxml(fh: Any, fmt: str, size: int, path: str) -> None:
    head = fh.read(1024)
    if not any(head.startswith(m) for m in _ZIP_MAGICS):
        if b"%PDF-" in head:
            raise WorkerError(
                "EXTENSION_MISMATCH",
                f"file content is PDF, not OOXML .{fmt}",
                details={"format": fmt},
            )
        if head.startswith(_OLE_MAGIC):
            fh.seek(0)
            if _file_contains_any(
                fh,
                (
                    "EncryptedPackage".encode("ascii"),
                    "EncryptedPackage".encode("utf-16-le"),
                    "EncryptionInfo".encode("ascii"),
                    "EncryptionInfo".encode("utf-16-le"),
                ),
            ):
                raise WorkerError(
                    "UNSUPPORTED_FORMAT",
                    f"encrypted OOXML .{fmt} documents are not supported",
                    details={"format": fmt, "reason": "encrypted"},
                )
            raise WorkerError(
                "EXTENSION_MISMATCH",
                f"file content is legacy OLE binary Office, not OOXML .{fmt}",
                details={"format": fmt},
            )
        if _looks_like_text(head):
            raise WorkerError(
                "EXTENSION_MISMATCH",
                f"file content looks like plain text, not OOXML .{fmt}",
                details={"format": fmt},
            )
        raise WorkerError(
            "FILE_CORRUPT",
            f"OOXML .{fmt} ZIP header is missing or truncated",
            details={"format": fmt},
        )

    fh.seek(0)
    try:
        zf = zipfile.ZipFile(fh)
    except (zipfile.BadZipFile, zipfile.LargeZipFile, OSError, ValueError) as exc:
        raise WorkerError(
            "FILE_CORRUPT",
            f"invalid or truncated ZIP container for .{fmt}: {type(exc).__name__}",
            details={"format": fmt},
        ) from exc

    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            raise WorkerError(
                "TOO_LARGE",
                f"OOXML archive has too many entries ({len(infos)} > {MAX_ZIP_ENTRIES})",
                details={"format": fmt, "entries": len(infos), "limit": MAX_ZIP_ENTRIES},
            )
        total_uncompressed = 0
        for info in infos:
            if info.flag_bits & 0x1:
                raise WorkerError(
                    "UNSUPPORTED_FORMAT",
                    f"encrypted or password-protected OOXML entries are not supported (.{fmt})",
                    details={"format": fmt, "reason": "encrypted"},
                )
            if info.file_size < 0 or info.compress_size < 0:
                raise WorkerError("FILE_CORRUPT", f"invalid ZIP entry metadata in .{fmt}", details={"format": fmt})
            if info.file_size > MAX_ZIP_ENTRY_BYTES:
                raise WorkerError(
                    "TOO_LARGE",
                    f"OOXML entry exceeds size limit: {info.filename}",
                    details={"format": fmt, "entry": info.filename, "limit": MAX_ZIP_ENTRY_BYTES},
                )
            if (
                info.compress_size > 0
                and info.file_size > 1024 * 1024
                and info.file_size / info.compress_size > MAX_ZIP_COMPRESSION_RATIO
            ):
                raise WorkerError(
                    "TOO_LARGE",
                    f"OOXML entry exceeds compression ratio limit: {info.filename}",
                    details={"format": fmt, "entry": info.filename, "limit": MAX_ZIP_COMPRESSION_RATIO},
                )
            total_uncompressed += info.file_size
            if total_uncompressed > MAX_ZIP_UNCOMPRESSED_BYTES:
                raise WorkerError(
                    "TOO_LARGE",
                    "OOXML archive expansion exceeds total size limit",
                    details={"format": fmt, "limit": MAX_ZIP_UNCOMPRESSED_BYTES},
                )

        names = set(zf.namelist())
        required = _OOXML_REQUIRED[fmt]
        if required not in names:
            for other_fmt, (other_required, other_prefix) in _OOXML_MARKERS.items():
                if other_fmt == fmt:
                    continue
                if other_required in names or any(n.startswith(other_prefix) for n in names):
                    raise WorkerError(
                        "EXTENSION_MISMATCH",
                        f"OOXML container is {other_fmt} content, not .{fmt}",
                        details={"format": fmt, "detected": other_fmt},
                    )
            raise WorkerError(
                "EXTENSION_MISMATCH",
                f"ZIP archive does not contain {required} (.{fmt})",
                details={"format": fmt, "expectedEntry": required},
            )
        if "[Content_Types].xml" not in names:
            raise WorkerError(
                "FILE_CORRUPT",
                f"OOXML .{fmt} is missing [Content_Types].xml",
                details={"format": fmt},
            )
        _validate_ooxml_xml(zf, required, fmt)


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _validate_ooxml_xml(zf: zipfile.ZipFile, entry: str, fmt: str) -> None:
    """Reject malformed main XML parts before a lenient parser can recover."""
    try:
        with zf.open(entry) as member:
            root_name: str | None = None
            for event, elem in ET.iterparse(member, events=("start", "end")):
                if event == "start" and root_name is None:
                    root_name = _local_name(elem.tag)
                elif event == "end":
                    elem.clear()
    except ET.ParseError as exc:
        raise WorkerError(
            "FILE_CORRUPT",
            f"malformed XML in OOXML {entry}: {exc}",
            details={"format": fmt, "entry": entry},
        ) from exc
    except WorkerError:
        raise
    except Exception as exc:
        raise WorkerError(
            "FILE_CORRUPT",
            f"failed to read OOXML {entry}: {type(exc).__name__}",
            details={"format": fmt, "entry": entry},
        ) from exc
    expected_root = _OOXML_ROOT_NAMES[fmt]
    if root_name is not None and root_name != expected_root:
        raise WorkerError(
            "FILE_CORRUPT",
            f"unexpected OOXML root element '{root_name}' in {entry} (expected '{expected_root}')",
            details={"format": fmt, "entry": entry},
        )


def validate_file(request: ConvertRequest) -> ValidatedFile:
    path = request.input_path
    try:
        lst = os.lstat(path)
    except FileNotFoundError as exc:
        raise WorkerError("INVALID_INPUT", "input file does not exist", details={"format": request.format}) from exc
    except PermissionError as exc:
        raise WorkerError("UNAVAILABLE", "input file is not accessible", details={"format": request.format}) from exc
    except OSError as exc:
        raise WorkerError(
            "INVALID_INPUT",
            f"cannot stat input file: {exc.strerror or type(exc).__name__}",
            details={"format": request.format},
        ) from exc

    if stat.S_ISLNK(lst.st_mode) or os.path.islink(path):
        raise WorkerError(
            "INVALID_INPUT",
            "inputPath must not be a symbolic link",
            details={"format": request.format},
        )
    if hasattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT"):
        attrs = getattr(lst, "st_file_attributes", 0)
        if attrs & stat.FILE_ATTRIBUTE_REPARSE_POINT:  # type: ignore[attr-defined]
            raise WorkerError(
                "INVALID_INPUT",
                "inputPath must not be a symbolic link or reparse point",
                details={"format": request.format},
            )
    if not stat.S_ISREG(lst.st_mode):
        raise WorkerError(
            "INVALID_INPUT",
            "inputPath must point to a regular file",
            details={"format": request.format},
        )

    if request.file_name is not None:
        suffix = os.path.splitext(request.file_name)[1].lower()
        extension_source = "fileName"
    else:
        suffix = os.path.splitext(path)[1].lower()
        extension_source = "inputPath"
    expected_suffix = f".{request.format}"
    if suffix != expected_suffix:
        raise WorkerError(
            "EXTENSION_MISMATCH",
            f"{extension_source} extension '{suffix or '(none)'}' does not match requested format '{request.format}'",
            details={
                "format": request.format,
                "extension": suffix,
                "expected": expected_suffix,
                "extensionSource": extension_source,
            },
        )

    size = int(lst.st_size)
    if size == 0:
        raise WorkerError(
            "EMPTY_CONTENT",
            "input file is empty (0 bytes)",
            details={"format": request.format},
        )
    if size > MAX_INPUT_BYTES:
        raise WorkerError(
            "TOO_LARGE",
            f"input file is too large ({size} bytes > {MAX_INPUT_BYTES} bytes)",
            details={"format": request.format, "bytes": size, "limit": MAX_INPUT_BYTES},
        )

    flags = os.O_RDONLY
    flags |= getattr(os, "O_BINARY", 0)
    flags |= getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except FileNotFoundError as exc:
        raise WorkerError("INVALID_INPUT", "input file does not exist", details={"format": request.format}) from exc
    except PermissionError as exc:
        raise WorkerError("UNAVAILABLE", "input file is not accessible", details={"format": request.format}) from exc
    except OSError as exc:
        if exc.errno in (40, 62):  # ELOOP / Windows too many links
            raise WorkerError("INVALID_INPUT", "inputPath must not be a symbolic link", details={"format": request.format}) from exc
        raise WorkerError(
            "UNAVAILABLE",
            f"cannot open input file: {exc.strerror or type(exc).__name__}",
            details={"format": request.format},
        ) from exc

    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode):
            raise WorkerError("INVALID_INPUT", "inputPath must point to a regular file", details={"format": request.format})
        if lst.st_ino and fst.st_ino and fst.st_ino != lst.st_ino:
            raise WorkerError("INVALID_INPUT", "input file changed during validation", details={"format": request.format})
        with os.fdopen(fd, "rb") as fh:
            fd = -1
            if request.format == "pdf":
                _validate_pdf(fh, size, path)
            else:
                _validate_ooxml(fh, request.format, size, path)
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass

    return ValidatedFile(path=path, format=request.format, size=size)
