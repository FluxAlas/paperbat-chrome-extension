"""Integration tests for Paperbat Chrome Native Messaging Host."""

from __future__ import annotations

import base64
import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HOST_PATH = Path(__file__).resolve().parent / "paperbat_host.py"
CLI_PATH = Path.home() / ".local" / "bin" / "paperbat-cli"
CHUNK_SIZE = 512 * 1024


def send_frame(proc: subprocess.Popen, obj: dict) -> None:
    raw = json.dumps(obj, ensure_ascii=True, separators=(",", ":"))
    if len(raw) <= 700 * 1024:
        enc = raw.encode("utf-8")
        proc.stdin.write(struct.pack("<I", len(enc)) + enc)
        proc.stdin.flush()
        return
    req_id = obj.get("id", "chunked")
    total = (len(raw) + CHUNK_SIZE - 1) // CHUNK_SIZE
    for i in range(total):
        piece = raw[i * CHUNK_SIZE : (i + 1) * CHUNK_SIZE]
        env = json.dumps(
            {"type": "chunk", "id": req_id, "chunkIndex": i, "totalChunks": total, "data": piece},
            ensure_ascii=True,
            separators=(",", ":"),
        ).encode("utf-8")
        proc.stdin.write(struct.pack("<I", len(env)) + env)
    proc.stdin.flush()


def recv_response(proc: subprocess.Popen) -> dict:
    buffers: dict[str, dict] = {}
    while True:
        hdr = proc.stdout.read(4)
        if len(hdr) < 4:
            raise RuntimeError("Host closed stdout unexpectedly")
        length = struct.unpack("<I", hdr)[0]
        assert length <= 1024 * 1024, f"Frame exceeded Chrome 1 MiB limit: {length}"
        msg = json.loads(proc.stdout.read(length).decode("utf-8"))
        if msg.get("type") == "chunk":
            rid = msg["id"]
            buf = buffers.setdefault(rid, {"total": msg["totalChunks"], "parts": {}})
            buf["parts"][msg["chunkIndex"]] = msg["data"]
            if len(buf["parts"]) == buf["total"]:
                assembled = "".join(buf["parts"][i] for i in range(buf["total"]))
                return json.loads(assembled)
            continue
        return msg


class PaperbatHostTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.TemporaryDirectory(prefix="paperbat-host-test-")
        cls.sample_pdf = Path(cls.tmp.name) / "sample.pdf"
        subprocess.run(
            [str(CLI_PATH), "sample", "-o", str(cls.sample_pdf), "--pages", "3"],
            check=True,
            capture_output=True,
        )
        cls.sample_b64 = base64.b64encode(cls.sample_pdf.read_bytes()).decode("ascii")
        cls.proc = subprocess.Popen(
            [sys.executable, str(HOST_PATH)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

    @classmethod
    def tearDownClass(cls) -> None:
        if cls.proc.stdin:
            cls.proc.stdin.close()
        cls.proc.wait(timeout=5)
        cls.tmp.cleanup()

    def rpc(self, payload: dict) -> dict:
        send_frame(self.proc, payload)
        return recv_response(self.proc)

    def test_ping(self) -> None:
        res = self.rpc({"id": "1", "action": "ping"})
        self.assertTrue(res["ok"], res)
        self.assertTrue(res["cliAvailable"])
        self.assertIn("1.1.6", res["cliVersion"])
        self.assertTrue(res["desktopAvailable"])

    def test_preflight(self) -> None:
        res = self.rpc({"id": "2", "action": "preflight", "dataBase64": self.sample_b64})
        self.assertTrue(res["ok"], res)
        self.assertIn("report", res)
        self.assertIsInstance(res["report"], dict)

    def test_compress(self) -> None:
        res = self.rpc({"id": "3", "action": "compress", "dataBase64": self.sample_b64, "preset": "balanced"})
        self.assertTrue(res["ok"], res)
        out = base64.b64decode(res["dataBase64"])
        self.assertTrue(out.startswith(b"%PDF-"))
        self.assertEqual(res["newSize"], len(out))

    def test_exports(self) -> None:
        for action, magic in [
            ("export_docx", b"PK"),
            ("export_md", b""),
            ("export_html", b"<"),
        ]:
            res = self.rpc({"id": f"exp-{action}", "action": action, "dataBase64": self.sample_b64})
            self.assertTrue(res["ok"], f"{action}: {res}")
            out = base64.b64decode(res["dataBase64"])
            self.assertGreater(len(out), 10)
            if magic:
                self.assertIn(magic, out[:16])

    def test_sanitize_watermark_bates_summary(self) -> None:
        res = self.rpc({"id": "san", "action": "sanitize", "dataBase64": self.sample_b64})
        self.assertTrue(res["ok"], res)
        self.assertTrue(base64.b64decode(res["dataBase64"]).startswith(b"%PDF-"))

        res = self.rpc({
            "id": "wm",
            "action": "watermark",
            "dataBase64": self.sample_b64,
            "text": "DRAFT",
            "opacity": 0.25,
            "size": 48,
        })
        self.assertTrue(res["ok"], res)
        self.assertTrue(base64.b64decode(res["dataBase64"]).startswith(b"%PDF-"))

        res = self.rpc({
            "id": "bt",
            "action": "bates",
            "dataBase64": self.sample_b64,
            "prefix": "PB-",
            "pageNumbers": True,
            "header": "Header",
            "footer": "Footer",
        })
        self.assertTrue(res["ok"], res)
        self.assertTrue(base64.b64decode(res["dataBase64"]).startswith(b"%PDF-"))

        res = self.rpc({"id": "sum", "action": "summary", "dataBase64": self.sample_b64, "maxPoints": 3})
        self.assertTrue(res["ok"], res)
        self.assertIn("summary", res)

    def test_protect_and_unlock_roundtrip(self) -> None:
        res = self.rpc({
            "id": "prot",
            "action": "protect",
            "dataBase64": self.sample_b64,
            "password": "test-secret-password",
        })
        self.assertTrue(res["ok"], res)
        locked_b64 = res["dataBase64"]

        locked_path = Path(self.tmp.name) / "locked.pdf"
        locked_path.write_bytes(base64.b64decode(locked_b64))
        info = json.loads(
            subprocess.check_output([str(CLI_PATH), "inspect", str(locked_path), "--json"], text=True)
        )
        self.assertTrue(info["encrypted"])

        res_u = self.rpc({
            "id": "unlk",
            "action": "unlock",
            "dataBase64": locked_b64,
            "password": "test-secret-password",
        })
        self.assertTrue(res_u["ok"], res_u)
        unlocked_path = Path(self.tmp.name) / "unlocked.pdf"
        unlocked_path.write_bytes(base64.b64decode(res_u["dataBase64"]))
        info_u = json.loads(
            subprocess.check_output([str(CLI_PATH), "inspect", str(unlocked_path), "--json"], text=True)
        )
        self.assertFalse(info_u["encrypted"])

    def test_chunked_large_payload_roundtrip(self) -> None:
        # Build a >1.2 MiB request by adding a harmless padding field, then verify chunked response too
        # Create a 1.3 MiB watermarked-free valid PDF padded with a trailing PDF comment (ignored by parsers)
        padded_bytes = self.sample_pdf.read_bytes() + b"\n%" + (b"X" * (1_100_000)) + b"\n"
        padded_b64 = base64.b64encode(padded_bytes).decode("ascii")
        self.assertGreater(len(padded_b64), 1_400_000)

        # Sending padded PDF triggers incoming multi-chunk reassembly; returning it via sanitize/watermark checks >1MiB safety
        res = self.rpc({"id": "big-1", "action": "preflight", "dataBase64": padded_b64})
        self.assertTrue(res["ok"], res)
        self.assertIn("report", res)

        # Also test outgoing multi-chunk framing directly via a 1x1? No, test send_response with a 1.3 MiB mock response
        import io
        sys.path.insert(0, str(HOST_PATH.parent))
        import paperbat_host

        buf = io.BytesIO()
        big_out = {"id": "out-1", "ok": True, "dataBase64": "A" * 1_400_000}
        paperbat_host.send_response(buf, big_out)
        buf.seek(0)
        parts = {}
        total = None
        frame_count = 0
        while True:
            hdr = buf.read(4)
            if not hdr:
                break
            n = struct.unpack("<I", hdr)[0]
            self.assertLessEqual(n, 1024 * 1024)
            frame = json.loads(buf.read(n).decode("utf-8"))
            self.assertEqual(frame["type"], "chunk")
            total = frame["totalChunks"]
            parts[frame["chunkIndex"]] = frame["data"]
            frame_count += 1
        self.assertGreaterEqual(frame_count, 3)
        self.assertEqual(len(parts), total)
        reassembled = json.loads("".join(parts[i] for i in range(total)))
        self.assertEqual(len(reassembled["dataBase64"]), 1_400_000)


if __name__ == "__main__":
    unittest.main()
