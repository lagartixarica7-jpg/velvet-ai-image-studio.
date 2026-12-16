#!/usr/bin/env python3
"""Velvet LAN bridge: phone UI -> local ComfyUI -> image bytes back to phone.

Privacy rules:
- Never log request bodies or prompt text.
- Never write prompts or images to files from this bridge.
- Use PreviewImage (ComfyUI temp output), return bytes, then remove that temp file.
- Delete the ComfyUI prompt-history record after each generation.
- The pairing token is generated in RAM at startup and printed once.
"""
from __future__ import annotations

import json
import os
import secrets
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parent.parent
COMFY_URL = os.environ.get("VELVET_COMFYUI_URL", "http://127.0.0.1:8188").rstrip("/")
COMFY_TEMP = Path(os.environ.get("VELVET_COMFYUI_TEMP_DIR", "")).expanduser() if os.environ.get("VELVET_COMFYUI_TEMP_DIR") else None
PREFERRED_CHECKPOINT = os.environ.get("VELVET_CHECKPOINT", "").strip()
PORT = int(os.environ.get("VELVET_PORT", "8765"))
MAX_PROMPT = 4000
MAX_BODY = 16 * 1024
MAX_WAIT_SECONDS = 60 * 60
POLL_SECONDS = 2
PAIRING_TOKEN = secrets.token_urlsafe(24)
GENERATION_LOCK = threading.Lock()

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".webmanifest": "application/manifest+json",
    ".svg": "image/svg+xml",
}


def http_json(url: str, method: str = "GET", payload: dict | None = None, timeout: int = 20):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    request = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method=method,
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        raw = response.read()
        return json.loads(raw.decode("utf-8")) if raw else {}


def comfy_status():
    try:
        http_json(COMFY_URL + "/system_stats", timeout=3)
        return True
    except Exception:
        return False


def local_addresses():
    addresses = set()
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("192.0.2.1", 80))
        addresses.add(sock.getsockname()[0])
        sock.close()
    except Exception:
        pass
    try:
        for item in socket.gethostbyname_ex(socket.gethostname())[2]:
            if not item.startswith("127.") and not item.startswith("169.254."):
                addresses.add(item)
    except Exception:
        pass
    return sorted(addresses)


LOCAL_IPS = set(local_addresses())


def choose_checkpoint():
    data = http_json(COMFY_URL + "/object_info/CheckpointLoaderSimple", timeout=15)
    node = data.get("CheckpointLoaderSimple", {})
    required = node.get("input", {}).get("required", {})
    choices = []
    raw = required.get("ckpt_name", [])
    if raw and isinstance(raw[0], list):
        choices = raw[0]
    if PREFERRED_CHECKPOINT:
        if choices and PREFERRED_CHECKPOINT not in choices:
            raise RuntimeError("The configured checkpoint is not installed in ComfyUI.")
        return PREFERRED_CHECKPOINT
    if not choices:
        raise RuntimeError("No Stable Diffusion checkpoint is installed in ComfyUI.")
    return choices[0]


def make_workflow(prompt_text: str, width: int, height: int, checkpoint: str):
    seed = secrets.randbelow(2**32 - 1)
    return {
        "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": checkpoint}},
        "2": {"class_type": "CLIPTextEncode", "inputs": {"text": prompt_text, "clip": ["1", 1]}},
        "3": {"class_type": "CLIPTextEncode", "inputs": {"text": "low quality, blurry, distorted, watermark, text, logo", "clip": ["1", 1]}},
        "4": {"class_type": "EmptyLatentImage", "inputs": {"width": width, "height": height, "batch_size": 1}},
        "5": {"class_type": "KSampler", "inputs": {
            "seed": seed, "steps": 22, "cfg": 6.5, "sampler_name": "euler",
            "scheduler": "normal", "denoise": 1.0, "model": ["1", 0],
            "positive": ["2", 0], "negative": ["3", 0], "latent_image": ["4", 0]
        }},
        "6": {"class_type": "VAEDecode", "inputs": {"samples": ["5", 0], "vae": ["1", 2]}},
        "7": {"class_type": "PreviewImage", "inputs": {"images": ["6", 0]}},
    }


def remove_comfy_temp_image(image_info: dict):
    if COMFY_TEMP is None or not COMFY_TEMP.is_dir():
        return False
    filename = str(image_info.get("filename", ""))
    subfolder = str(image_info.get("subfolder", ""))
    if not filename or PurePosixPath(filename).name != filename:
        return False
    if ".." in PurePosixPath(subfolder).parts:
        return False
    try:
        temp_root = COMFY_TEMP.resolve()
        candidate = (temp_root / subfolder / filename).resolve()
        if candidate == temp_root or temp_root not in candidate.parents:
            return False
        if candidate.is_file():
            candidate.unlink()
        return not candidate.exists()
    except Exception:
        # Never include paths or prompt data in logs or client errors.
        return False

def clear_comfy_history(prompt_id: str):
    try:
        http_json(COMFY_URL + "/history", method="POST", payload={"delete": [prompt_id]}, timeout=5)
    except Exception:
        pass


def generate_image(prompt_text: str, width: int, height: int) -> bytes:
    if COMFY_TEMP is None or not COMFY_TEMP.is_dir():
        raise RuntimeError("ComfyUI temp directory must be configured before private generation.")
    prompt_id = None
    image_info = None
    workflow = None
    try:
        checkpoint = choose_checkpoint()
        workflow = make_workflow(prompt_text, width, height, checkpoint)
        queued = http_json(COMFY_URL + "/prompt", method="POST", payload={"prompt": workflow}, timeout=30)
        prompt_id = queued.get("prompt_id")
        if not prompt_id:
            raise RuntimeError("ComfyUI did not accept the generation job.")

        deadline = time.monotonic() + MAX_WAIT_SECONDS
        while time.monotonic() < deadline:
            time.sleep(POLL_SECONDS)
            history = http_json(COMFY_URL + "/history/" + urllib.parse.quote(prompt_id), timeout=15)
            entry = history.get(prompt_id, {})
            outputs = entry.get("outputs", {})
            images = outputs.get("7", {}).get("images", [])
            if images:
                image_info = images[0]
                query = urllib.parse.urlencode({
                    "filename": image_info.get("filename", ""),
                    "subfolder": image_info.get("subfolder", ""),
                    "type": image_info.get("type", "temp"),
                })
                request = urllib.request.Request(COMFY_URL + "/view?" + query, headers={"Accept": "image/png"})
                with urllib.request.urlopen(request, timeout=60) as response:
                    image_bytes = response.read()
                if not image_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
                    raise RuntimeError("The local image engine returned an invalid image.")
                if not remove_comfy_temp_image(image_info):
                    raise RuntimeError("ComfyUI's temporary preview could not be removed.")
                image_info = None
                return image_bytes
            status = entry.get("status", {})
            if status.get("status_str") == "error" or status.get("completed") is True and not outputs:
                raise RuntimeError("The local image engine could not complete this request.")
        raise TimeoutError("Local image generation timed out.")
    finally:
        if prompt_id:
            clear_comfy_history(prompt_id)
        if image_info:
            remove_comfy_temp_image(image_info)
        if workflow:
            workflow.clear()
        prompt_text = None


PC_NOTICE = b"""<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Velvet PC Engine</title><body style="margin:0;background:#17101f;color:#f5eaf7;font:16px system-ui;display:grid;min-height:100vh;place-items:center"><main style="max-width:520px;padding:32px;text-align:center"><h1>Velvet PC Engine is running</h1><p>This computer is the image-generation engine. Open Velvet from your phone using the local network address printed in this terminal.</p><p style="color:#c9a9d1">Prompts and image results are not shown on this computer's page.</p></main></body></html>"""


class Handler(BaseHTTPRequestHandler):
    server_version = "VelvetBridge/1.0"

    def log_message(self, _format, *args):
        # Do not log paths, query strings, request data, or prompt content.
        return

    def send_json(self, status: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/api/status":
            self.send_json(200, {
                "ok": True,
                "engine": "ComfyUI",
                "online": comfy_status(),
                "pairingRequired": True,
                "maxPromptLength": MAX_PROMPT,
            })
            return

        if self.path in ("/", "/index.html") and (self.client_address[0] in ("127.0.0.1", "::1") or self.client_address[0] in LOCAL_IPS):
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(PC_NOTICE)))
            self.end_headers()
            self.wfile.write(PC_NOTICE)
            return

        allowed = {
            "/": "index.html",
            "/index.html": "index.html",
            "/app.js": "app.js",
            "/styles.css": "styles.css",
            "/manifest.webmanifest": "manifest.webmanifest",
            "/icon.svg": "icon.svg",
        }
        relative = allowed.get(self.path.split("?", 1)[0])
        if not relative:
            self.send_error(404)
            return
        path = (ROOT / relative).resolve()
        if ROOT.resolve() not in path.parents and path != ROOT.resolve():
            self.send_error(404)
            return
        try:
            content = path.read_bytes()
        except OSError:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", MIME_TYPES.get(path.suffix, "application/octet-stream"))
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def do_POST(self):
        if self.path == "/api/test":
            authorization = self.headers.get("Authorization", "")
            supplied = authorization.removeprefix("Bearer ").strip()
            if not secrets.compare_digest(supplied, PAIRING_TOKEN):
                self.send_json(401, {"ok": False, "error": "Pairing code was not accepted."})
            elif not comfy_status():
                self.send_json(503, {"ok": False, "error": "Pairing is valid, but ComfyUI is not responding on this PC."})
            else:
                self.send_json(200, {"ok": True, "engine": "ComfyUI", "message": "Phone is paired and the local image engine is online."})
            return

        if self.path != "/api/generate":
            self.send_json(404, {"error": "Unknown endpoint."})
            return
        authorization = self.headers.get("Authorization", "")
        supplied = authorization.removeprefix("Bearer ").strip()
        if not secrets.compare_digest(supplied, PAIRING_TOKEN):
            self.send_json(401, {"error": "Pair this phone with the code shown in the PC engine terminal."})
            return
        if self.client_address[0] in ("127.0.0.1", "::1") or self.client_address[0] in LOCAL_IPS:
            self.send_json(403, {"error": "Generation requests must come from your phone on the local network."})
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size <= 0 or size > MAX_BODY:
                self.send_json(413, {"error": "Invalid request size."})
                return
            body = self.rfile.read(size)
            data = json.loads(body.decode("utf-8"))
            prompt_text = data.get("prompt")
            width = int(data.get("width", 512))
            height = int(data.get("height", 512))
            if not isinstance(prompt_text, str) or not prompt_text.strip() or len(prompt_text) > MAX_PROMPT:
                self.send_json(400, {"error": "Enter a prompt of up to 4,000 characters."})
                return
            if width not in (384, 512, 640) or height not in (384, 512, 640):
                self.send_json(400, {"error": "Unsupported image dimensions."})
                return
            # ComfyUI queues the job; serialize requests so this bridge handles one prompt at a time.
            if not GENERATION_LOCK.acquire(blocking=False):
                self.send_json(429, {"error": "The PC is already generating an image. Please wait for it to finish."})
                return
            started = time.monotonic()
            try:
                image_bytes = generate_image(prompt_text, width, height)
            finally:
                GENERATION_LOCK.release()
                # Drop Python references as soon as generation and response preparation finish.
                prompt_text = None
                data = None
                body = None
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
            self.send_header("Pragma", "no-cache")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(image_bytes)))
            self.end_headers()
            self.wfile.write(image_bytes)
            image_bytes = None
            _elapsed = int(time.monotonic() - started)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as error:
            # Return a generic response. Never forward exception details which might include prompt data.
            self.send_json(500, {"error": "Local generation failed. Check that ComfyUI is running, a checkpoint is installed, and the ComfyUI temp-folder path is correct."})


def main():
    print("\nVELVET PC ENGINE — PRIVATE LAN MODE")
    print("-----------------------------------")
    print("Pairing code (enter this in Velvet on your phone):")
    print(PAIRING_TOKEN)
    print("\nStart ComfyUI on this PC with its API available at:", COMFY_URL)
    print("The bridge does not log prompt text or write generated images to its own files.")
    print("ComfyUI will process the prompt in memory and may create a temporary PreviewImage file;")
    print("set VELVET_COMFYUI_TEMP_DIR so the bridge can remove that file after sending it.")
    addresses = local_addresses()
    if addresses:
        for address in addresses:
            print(f"Open this address on your phone (same Wi-Fi): http://{address}:{PORT}/")
    else:
        print(f"Open http://<PC-LAN-IP>:{PORT}/ on your phone (same Wi-Fi).")
    print("\nKeep this window open while using Velvet. Press Ctrl+C to stop.")
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.daemon_threads = True
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nVelvet PC Engine stopped.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
