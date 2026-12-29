#!/usr/bin/env python3
"""Paperbat Studio Chrome Native Messaging Host.

Zero-idle-RAM stdio bridge connecting the Paperbat Chrome MV3 extension to the
local `paperbat-cli` v1.1.6 binary and `/usr/bin/paperbat-desktop`.

Supports symmetric chunked JSON framing (512 KiB chunks) to safely bypass
Chrome's 1 MiB Native Messaging message size limit in both directions.
"""

from __future__ import annotations

import base64
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Any

CHUNK_SIZE = 512 * 1024  # 512 KiB ASCII JSON slice (well below Chrome's 1 MiB limit)
DIRECT_LIMIT = 700 * 1024
CLI_TIMEOUT_SEC = 120
DESKTOP_CANDIDATES = ["/usr/bin/paperbat-desktop", "paperbat-desktop"]
CLI_CANDIDATES = [
    str(Path.home() / ".local" / "bin" / "paperbat-cli"),
    "paperbat-cli",
    "paperbat",
]


def find_executable(candidates: list[str]) -> str | None:
    for candidate in candidates:
        if os.path.isabs(candidate):
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                return candidate
        else:
            found = shutil.which(candidate)
            if found:
                return found
    return None


def safe_filename(name: str | None, default: str = "document.pdf", ext: str = ".pdf") -> str:
    base = os.path.basename(name or default).strip()
    base = re.sub(r"[^A-Za-z0-9._\-\u0600-\u06FF ]+", "_", base)
    base = base.strip(" .") or default
    if ext and not base.lower().endswith(ext.lower()):
        base = f"{base}{ext}"
    return base[:120]


def read_frame(stream) -> dict[str, Any] | None:
    raw_len = stream.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    if msg_len == 0:
        return None
    payload = stream.read(msg_len)
    if len(payload) < msg_len:
        return None
    return json.loads(payload.decode("utf-8"))


def write_frame(stream, obj: dict[str, Any]) -> None:
    encoded = json.dumps(obj, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
    stream.write(struct.pack("<I", len(encoded)))
    stream.write(encoded)
    stream.flush()


def send_response(stream, obj: dict[str, Any]) -> None:
    serialized = json.dumps(obj, ensure_ascii=True, separators=(",", ":"))
    if len(serialized) <= DIRECT_LIMIT:
        encoded = serialized.encode("utf-8")
        stream.write(struct.pack("<I", len(encoded)))
        stream.write(encoded)
        stream.flush()
        return

    req_id = str(obj.get("id") or uuid.uuid4())
    total = (len(serialized) + CHUNK_SIZE - 1) // CHUNK_SIZE
    for i in range(total):
        start = i * CHUNK_SIZE
        write_frame(
            stream,
            {
                "type": "chunk",
                "id": req_id,
                "chunkIndex": i,
                "totalChunks": total,
                "data": serialized[start : start + CHUNK_SIZE],
            },
        )


def decode_b64(data: str | None) -> bytes:
    if not data:
        raise ValueError("Missing binary payload (dataBase64)")
    return base64.b64decode(data)


def encode_b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def run_cli(cli_path: str, args: list[str], timeout: int = CLI_TIMEOUT_SEC) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        [cli_path, *args],
        shell=False,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or f"paperbat-cli exited with code {proc.returncode}").strip()
        raise RuntimeError(err)
    return proc


def get_cli_version(cli_path: str | None) -> str | None:
    if not cli_path:
        return None
    try:
        proc = subprocess.run(
            [cli_path, "--version"],
            shell=False,
            capture_output=True,
            text=True,
            timeout=5,
        )
        if proc.returncode == 0:
            return proc.stdout.strip()
    except Exception:
        return None
    return None


def detect_ocr_status() -> dict[str, Any]:
    tesseract = shutil.which("tesseract")
    langs: list[str] = []
    if tesseract:
        try:
            proc = subprocess.run(
                [tesseract, "--list-langs"],
                shell=False,
                capture_output=True,
                text=True,
                timeout=5,
            )
            if proc.returncode == 0:
                lines = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
                langs = [ln for ln in lines if not ln.lower().startswith("list of available")]
        except Exception:
            pass
    return {
        "tesseractAvailable": bool(tesseract),
        "tesseractLanguages": langs,
    }


def handle_request(req: dict[str, Any]) -> dict[str, Any]:
    req_id = req.get("id")
    action = req.get("action")
    cli_path = find_executable(CLI_CANDIDATES)
    desktop_path = find_executable(DESKTOP_CANDIDATES)

    def ok(**kwargs: Any) -> dict[str, Any]:
        return {"id": req_id, "ok": True, **kwargs}

    def err(message: str, code: str = "ERROR") -> dict[str, Any]:
        return {"id": req_id, "ok": False, "error": message, "code": code}

    try:
        if action == "ping":
            return ok(
                cliAvailable=bool(cli_path),
                cliPath=cli_path,
                cliVersion=get_cli_version(cli_path),
                desktopAvailable=bool(desktop_path),
                desktopPath=desktop_path,
                ocrStatus=detect_ocr_status(),
            )

        if action == "open_desktop":
            if not desktop_path:
                return err("Paperbat Desktop is not installed", "DESKTOP_NOT_FOUND")
            pdf_bytes = decode_b64(req.get("dataBase64"))
            cache_dir = Path.home() / ".cache" / "paperbat-chrome"
            cache_dir.mkdir(parents=True, exist_ok=True)
            fname = safe_filename(req.get("fileName"), "document.pdf", ".pdf")
            target = cache_dir / f"{uuid.uuid4().hex[:8]}-{fname}"
            target.write_bytes(pdf_bytes)
            subprocess.Popen(
                [desktop_path, str(target)],
                shell=False,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            return ok(openedPath=str(target))

        if not cli_path:
            return err("paperbat-cli not found in ~/.local/bin or PATH", "CLI_NOT_FOUND")

        with tempfile.TemporaryDirectory(prefix="paperbat-chrome-") as tmp:
            tmp_dir = Path(tmp)
            in_pdf = tmp_dir / "input.pdf"

            if action == "cut_signature":
                ext = safe_filename(req.get("fileName"), "sig.png", "")
                suffix = Path(ext).suffix.lower()
                if suffix not in {".png", ".jpg", ".jpeg", ".webp", ".bmp"}:
                    suffix = ".png"
                img_in = tmp_dir / f"sig_input{suffix}"
                img_out = tmp_dir / "sig_output.png"
                img_in.write_bytes(decode_b64(req.get("dataBase64")))
                sensitivity = float(req.get("sensitivity", 0.5))
                sensitivity = max(0.0, min(1.0, sensitivity))
                args = ["cut-signature", str(img_in), "--sensitivity", f"{sensitivity:.3f}", "-o", str(img_out)]
                ink = req.get("ink")
                if isinstance(ink, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", ink.strip()):
                    args.extend(["--ink", ink.strip()])
                run_cli(cli_path, args)
                out_bytes = img_out.read_bytes()
                return ok(dataBase64=encode_b64(out_bytes), mimeType="image/png", sizeBytes=len(out_bytes))

            pdf_bytes = decode_b64(req.get("dataBase64"))
            in_pdf.write_bytes(pdf_bytes)
            original_size = len(pdf_bytes)

            if action == "compress":
                preset = req.get("preset", "balanced")
                if preset not in {"light", "balanced", "extreme"}:
                    preset = "balanced"
                out_pdf = tmp_dir / "compressed.pdf"
                run_cli(cli_path, ["compress", str(in_pdf), "--preset", preset, "-o", str(out_pdf)])
                out_bytes = out_pdf.read_bytes()
                return ok(
                    dataBase64=encode_b64(out_bytes),
                    mimeType="application/pdf",
                    originalSize=original_size,
                    newSize=len(out_bytes),
                    preset=preset,
                )

            if action == "export_docx":
                out_file = tmp_dir / "export.docx"
                run_cli(cli_path, ["export-docx", str(in_pdf), "-o", str(out_file)])
                out_bytes = out_file.read_bytes()
                return ok(
                    dataBase64=encode_b64(out_bytes),
                    mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    ext=".docx",
                    sizeBytes=len(out_bytes),
                )

            if action == "export_md":
                out_file = tmp_dir / "export.md"
                run_cli(cli_path, ["export-md", str(in_pdf), "-o", str(out_file)])
                out_bytes = out_file.read_bytes()
                return ok(
                    dataBase64=encode_b64(out_bytes),
                    mimeType="text/markdown",
                    ext=".md",
                    sizeBytes=len(out_bytes),
                )

            if action == "export_html":
                out_file = tmp_dir / "export.html"
                run_cli(cli_path, ["export-html", str(in_pdf), "-o", str(out_file)])
                out_bytes = out_file.read_bytes()
                return ok(
                    dataBase64=encode_b64(out_bytes),
                    mimeType="text/html",
                    ext=".html",
                    sizeBytes=len(out_bytes),
                )

            if action == "protect":
                password = req.get("password")
                if not isinstance(password, str) or not password:
                    return err("Password is required", "INVALID_INPUT")
                out_pdf = tmp_dir / "protected.pdf"
                run_cli(cli_path, ["protect", str(in_pdf), "-p", password, "-o", str(out_pdf)])
                out_bytes = out_pdf.read_bytes()
                return ok(
                    dataBase64=encode_b64(out_bytes),
                    mimeType="application/pdf",
                    sizeBytes=len(out_bytes),
                )

            if action == "unlock":
                password = req.get("password")
                if not isinstance(password, str) or not password:
                    return err("Password is required", "INVALID_INPUT")
                out_pdf = tmp_dir / "unlocked.pdf"
                run_cli(cli_path, ["unlock", str(in_pdf), "-p", password, "-o", str(out_pdf)])
                out_bytes = out_pdf.read_bytes()
                return ok(
                    dataBase64=encode_b64(out_bytes),
                    mimeType="application/pdf",
                    sizeBytes=len(out_bytes),
                )

            if action == "ocr":
                out_pdf = tmp_dir / "ocr.pdf"
                lang = str(req.get("lang") or "auto").strip()
                dpi = max(72, min(600, int(req.get("dpi", 220))))
                engine = str(req.get("engine") or "auto").strip()
                if engine not in {"auto", "ocrs", "ppocr", "tesseract", "windows"}:
                    engine = "auto"
                args = ["ocr", str(in_pdf), "-o", str(out_pdf), "--lang", lang, "--dpi", str(dpi), "--engine", engine]
                if req.get("force"):
                    args.append("--force")
                pages = req.get("pages")
                if isinstance(pages, str) and pages.strip():
                    args.extend(["--pages", pages.strip()])
                proc = run_cli(cli_path, args)
                out_bytes = out_pdf.read_bytes()
                return ok(
                    dataBase64=encode_b64(out_bytes),
                    mimeType="application/pdf",
                    sizeBytes=len(out_bytes),
                    log=proc.stdout.strip(),
                )

            if action == "preflight":
                proc = run_cli(cli_path, ["preflight", str(in_pdf), "--json"])
                report = json.loads(proc.stdout)
                return ok(report=report)

            if action == "sanitize":
                out_pdf = tmp_dir / "sanitized.pdf"
                run_cli(cli_path, ["sanitize", str(in_pdf), "-o", str(out_pdf)])
                out_bytes = out_pdf.read_bytes()
                return ok(
                    dataBase64=encode_b64(out_bytes),
                    mimeType="application/pdf",
                    originalSize=original_size,
                    newSize=len(out_bytes),
                )

            if action == "watermark":
                text = str(req.get("text") or "").strip()
                if not text:
                    return err("Watermark text is required", "INVALID_INPUT")
                opacity = max(0.05, min(1.0, float(req.get("opacity", 0.22))))
                size = max(8.0, min(200.0, float(req.get("size", 54.0))))
                out_pdf = tmp_dir / "watermarked.pdf"
                run_cli(
                    cli_path,
                    ["watermark", str(in_pdf), "-t", text, "--opacity", f"{opacity:.2f}", "--size", f"{size:.1f}", "-o", str(out_pdf)],
                )
                out_bytes = out_pdf.read_bytes()
                return ok(dataBase64=encode_b64(out_bytes), mimeType="application/pdf", sizeBytes=len(out_bytes))

            if action == "bates":
                out_pdf = tmp_dir / "bates.pdf"
                args = ["bates", str(in_pdf), "-o", str(out_pdf)]
                if isinstance(req.get("header"), str) and req["header"].strip():
                    args.extend(["--header", req["header"].strip()])
                if isinstance(req.get("footer"), str) and req["footer"].strip():
                    args.extend(["--footer", req["footer"].strip()])
                if req.get("pageNumbers"):
                    args.append("--page-numbers")
                if isinstance(req.get("prefix"), str) and req["prefix"].strip():
                    args.extend(["--prefix", req["prefix"].strip()])
                if req.get("start") is not None:
                    args.extend(["--start", str(max(0, int(req["start"])))])
                if req.get("fontSize") is not None:
                    args.extend(["--font-size", f"{max(5.0, min(36.0, float(req['fontSize']))):.1f}"])
                run_cli(cli_path, args)
                out_bytes = out_pdf.read_bytes()
                return ok(dataBase64=encode_b64(out_bytes), mimeType="application/pdf", sizeBytes=len(out_bytes))

            if action == "summary":
                max_points = max(1, min(20, int(req.get("maxPoints", 5))))
                proc = run_cli(cli_path, ["summary", str(in_pdf), "--max-points", str(max_points), "--json"])
                try:
                    data = json.loads(proc.stdout)
                except json.JSONDecodeError:
                    data = {"summary": proc.stdout.strip()}
                return ok(summary=data)

            return err(f"Unknown action: {action}", "UNKNOWN_ACTION")

    except subprocess.TimeoutExpired:
        return err(f"Operation '{action}' timed out after {CLI_TIMEOUT_SEC}s", "TIMEOUT")
    except Exception as exc:
        return err(str(exc), "EXCEPTION")


def main() -> int:
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    chunk_buffers: dict[str, dict[str, Any]] = {}

    while True:
        try:
            msg = read_frame(stdin)
        except Exception as exc:
            send_response(stdout, {"ok": False, "error": f"Invalid frame: {exc}", "code": "BAD_FRAME"})
            continue

        if msg is None:
            break

        if msg.get("type") == "chunk":
            req_id = str(msg.get("id", ""))
            idx = int(msg.get("chunkIndex", -1))
            total = int(msg.get("totalChunks", 0))
            data = msg.get("data", "")
            if not req_id or total <= 0 or idx < 0 or idx >= total:
                send_response(stdout, {"id": req_id, "ok": False, "error": "Invalid chunk envelope", "code": "BAD_CHUNK"})
                continue
            buf = chunk_buffers.setdefault(req_id, {"total": total, "parts": {}})
            buf["parts"][idx] = data
            if len(buf["parts"]) == total:
                assembled = "".join(buf["parts"][i] for i in range(total))
                chunk_buffers.pop(req_id, None)
                try:
                    inner = json.loads(assembled)
                except Exception as exc:
                    send_response(stdout, {"id": req_id, "ok": False, "error": f"Invalid assembled JSON: {exc}", "code": "BAD_CHUNK_JSON"})
                    continue
                response = handle_request(inner)
                send_response(stdout, response)
            continue

        response = handle_request(msg)
        send_response(stdout, response)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
