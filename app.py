from __future__ import annotations

import base64
import json
import mimetypes
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from converter import ConversionError, convert_file


ROOT = Path(__file__).resolve().parent
STATIC_DIR = ROOT / "static"
HOST = "127.0.0.1"
PORT = 8765
MAX_FILE_SIZE = 50 * 1024 * 1024


class Docs2MDHandler(SimpleHTTPRequestHandler):
    server_version = "Docs2MD/0.1"

    def do_GET(self) -> None:
        if self.path in ("/", "/index.html"):
            self._send_file(STATIC_DIR / "index.html", "text/html; charset=utf-8")
            return

        if self.path.startswith("/static/"):
            target = STATIC_DIR / self.path.removeprefix("/static/")
            if not target.resolve().is_relative_to(STATIC_DIR.resolve()) or not target.is_file():
                self.send_error(404)
                return
            content_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            if content_type.startswith("text/") or target.suffix == ".js":
                content_type += "; charset=utf-8"
            self._send_file(target, content_type)
            return

        self.send_error(404)

    def do_POST(self) -> None:
        if self.path != "/api/convert":
            self.send_error(404)
            return

        try:
            payload = self._read_json()
            filename = str(payload.get("filename", ""))
            encoded = str(payload.get("content", ""))
            settings = payload.get("settings") if isinstance(payload.get("settings"), dict) else {}

            if not filename:
                raise ConversionError("文件名缺失。", "请重新选择文件后再试。")

            raw = base64.b64decode(encoded, validate=True)
            if len(raw) > MAX_FILE_SIZE:
                raise ConversionError("文件超过 50MB 限制。", "请拆分文件或选择更小的文件。")

            result = convert_file(filename, raw, settings)
            self._send_json({"ok": True, "result": result})
        except ConversionError as exc:
            self._send_json(
                {
                    "ok": False,
                    "error": {
                        "message": exc.message,
                        "stage": exc.stage,
                        "suggestion": exc.suggestion,
                    },
                },
                status=422,
            )
        except Exception as exc:
            self._send_json(
                {
                    "ok": False,
                    "error": {
                        "message": "解析失败，可能原因是文件内容损坏、格式异常或包含暂不支持的结构。",
                        "stage": "转换阶段",
                        "suggestion": f"请确认文件可以正常打开；技术细节：{type(exc).__name__}",
                    },
                },
                status=500,
            )

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        max_body = 70 * 1024 * 1024
        if length <= 0:
            raise ConversionError("没有收到文件内容。", "请重新上传文件。")
        if length > max_body:
            raise ConversionError("上传请求过大。", "单个文件最大 50MB。")
        data = self.rfile.read(length)
        return json.loads(data.decode("utf-8"))

    def _send_file(self, path: Path, content_type: str) -> None:
        data = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _send_json(self, payload: dict[str, Any], status: int = 200) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, format: str, *args: Any) -> None:
        print(f"[Docs2MD] {self.address_string()} - {format % args}")


def main() -> None:
    httpd = ThreadingHTTPServer((HOST, PORT), Docs2MDHandler)
    print(f"Docs2MD running at http://{HOST}:{PORT}")
    print("Press Ctrl+C to stop.")
    httpd.serve_forever()


if __name__ == "__main__":
    main()
