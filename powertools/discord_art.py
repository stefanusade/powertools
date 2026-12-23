"""Bantuan opsional: unggah cover lokal agar bisa dibaca Discord.

Discord Rich Presence hanya bisa menampilkan gambar dari HTTPS publik atau
asset yang diunggah di Developer Portal. Cover dari Chromium/Brave biasanya
berupa file sementara ``file:///tmp/...``. Modul ini membaca berkas itu lalu
mengunggahnya ke host sementara (default pomf2.lain.la) hanya
kalau pengguna mengaktifkan ``discord.upload_local_art``. Tanpa itu, tidak ada
data yang dikirim ke host luar.
"""

from __future__ import annotations

import base64
import json
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

DEFAULT_ENDPOINT = "https://pomf2.lain.la/upload.php"
MAX_ART_BYTES = 6 * 1024 * 1024


def local_art_data(art_url: object) -> tuple[bytes, str] | None:
    """Baca data gambar dari URL ``file:`` atau ``data:`` lokal."""
    url = str(art_url or "").strip()
    if not url:
        return None

    if url.startswith("file:"):
        try:
            parsed = urllib.parse.urlparse(url)
            path = Path(urllib.parse.unquote(parsed.path))
            if not path.is_file():
                return None
            size = path.stat().st_size
            if size <= 0 or size > MAX_ART_BYTES:
                return None
            data = path.read_bytes()
        except OSError:
            return None
        suffix = path.suffix.lower()
        if suffix not in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"):
            suffix = ".png"
        return data, f"cover{suffix}"

    if url.startswith("data:image/"):
        header, separator, payload = url.partition(",")
        if not separator or ";base64" not in header.lower():
            return None
        try:
            data = base64.b64decode(payload, validate=False)
        except Exception:
            return None
        if not data or len(data) > MAX_ART_BYTES:
            return None
        mime = header[5:].split(";", 1)[0].strip().lower()
        suffix = {
            "image/jpeg": ".jpg",
            "image/webp": ".webp",
            "image/gif": ".gif",
            "image/bmp": ".bmp",
        }.get(mime, ".png")
        return data, f"cover{suffix}"

    return None


def _multipart_body(
    fields: list[tuple[str, str]],
    file_field: str,
    filename: str,
    data: bytes,
) -> tuple[bytes, str]:
    boundary = f"----PowerTools{uuid.uuid4().hex}"
    chunks: list[bytes] = []
    for name, value in fields:
        chunks.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{name}"\r\n\r\n'
                f"{value}\r\n"
            ).encode("utf-8")
        )
    chunks.append(
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{file_field}"; '
            f'filename="{filename}"\r\n'
            "Content-Type: application/octet-stream\r\n\r\n"
        ).encode("utf-8")
    )
    chunks.append(data)
    chunks.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    return b"".join(chunks), boundary


def upload_bytes(
    data: bytes,
    filename: str,
    endpoint: str = DEFAULT_ENDPOINT,
    timeout: float = 15.0,
) -> str:
    """Unggah bytes sebagai multipart form dan kembalikan URL publiknya."""
    host = (urllib.parse.urlparse(endpoint).hostname or "").lower()
    if "litterbox" in host or "catbox" in host:
        fields = [("reqtype", "fileupload"), ("time", "1h")]
        file_field = "fileToUpload"
    elif "tmpfiles" in host:
        fields = []
        file_field = "file"
    else:
        fields = []
        file_field = "files[]"

    body, boundary = _multipart_body(fields, file_field, filename, data)
    request = urllib.request.Request(
        endpoint,
        data=body,
        method="POST",
        headers={
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "User-Agent": "PowerTools/1.0",
            "Accept": "text/plain, application/json",
        },
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        raw = response.read(4096).decode("utf-8", errors="replace").strip()

    candidates: list[str] = []

    def collect(value: object) -> None:
        if isinstance(value, dict):
            for item in value.values():
                collect(item)
        elif isinstance(value, (list, tuple)):
            for item in value:
                collect(item)
        elif isinstance(value, str):
            candidate = value.strip()
            if candidate.startswith(("http://", "https://")):
                candidates.append(candidate)

    for line in raw.splitlines():
        collect(line.strip())
    if raw.startswith(("{", "[")):
        try:
            collect(json.loads(raw))
        except ValueError:
            pass

    for candidate in candidates:
        if "tmpfiles.org/" in candidate and "/dl/" not in candidate:
            candidate = candidate.replace(
                "https://tmpfiles.org/", "https://tmpfiles.org/dl/", 1
            )
        if len(candidate) <= 512:
            return candidate
    raise ValueError("host unggah tidak mengembalikan URL publik")


def upload_art_url(
    art_url: object,
    endpoint: str = DEFAULT_ENDPOINT,
    timeout: float = 15.0,
) -> str:
    """Unggah cover lokal dan kembalikan URL publik, atau ``""`` kalau gagal."""
    local = local_art_data(art_url)
    if local is None:
        return ""
    data, filename = local
    return upload_bytes(data, filename, endpoint=endpoint, timeout=timeout)
