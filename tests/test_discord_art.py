"""Uji pembacaan cover lokal dan respons unggah (tanpa jaringan sungguhan)."""

from __future__ import annotations

import base64
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from powertools import discord_art


class LocalArtTests(unittest.TestCase):
    def test_file_lokal_dibaca(self):
        with tempfile.NamedTemporaryFile(suffix=".png") as handle:
            handle.write(b"\x89PNGdata")
            handle.flush()
            data, name = discord_art.local_art_data(f"file://{handle.name}")
        self.assertEqual(data, b"\x89PNGdata")
        self.assertEqual(name, "cover.png")

    def test_file_tidak_ada(self):
        self.assertIsNone(discord_art.local_art_data("file:///tidak/ada.png"))

    def test_data_base64(self):
        raw = b"hello-cover"
        url = "data:image/jpeg;base64," + base64.b64encode(raw).decode()
        data, name = discord_art.local_art_data(url)
        self.assertEqual(data, raw)
        self.assertEqual(name, "cover.jpg")

    def test_url_http_bukan_art_lokal(self):
        self.assertIsNone(discord_art.local_art_data("https://example.test/a.jpg"))


class UploadTests(unittest.TestCase):
    def _response(self, body: bytes):
        response = mock.MagicMock()
        response.__enter__.return_value = response
        response.read.return_value = body
        return response

    def test_upload_multipart_dan_parsing_url(self):
        captured = {}

        def fake_urlopen(request, timeout=0):
            captured["request"] = request
            captured["timeout"] = timeout
            return self._response(b"https://files.example.test/abc.png\n")

        with mock.patch.object(discord_art.urllib.request, "urlopen", fake_urlopen):
            url = discord_art.upload_bytes(
                b"image-bytes", "cover.png",
                endpoint="https://upload.example.test/upload", timeout=5,
            )
        self.assertEqual(url, "https://files.example.test/abc.png")
        request = captured["request"]
        self.assertIn(b"image-bytes", request.data)
        self.assertIn(b'name="files[]"', request.data)
        self.assertIn(b"cover.png", request.data)
        self.assertEqual(captured["timeout"], 5)

    def test_litterbox_memakai_field_yang_benar(self):
        captured = {}

        def fake_urlopen(request, timeout=0):
            captured["request"] = request
            return self._response(b"https://litter.catbox.moe/abc.png\n")

        with mock.patch.object(discord_art.urllib.request, "urlopen", fake_urlopen):
            url = discord_art.upload_bytes(
                b"img", "cover.png",
                endpoint="https://litterbox.catbox.moe/resources/internals/api.php",
            )
        self.assertEqual(url, "https://litter.catbox.moe/abc.png")
        data = captured["request"].data
        self.assertIn(b'name="reqtype"', data)
        self.assertIn(b"fileupload", data)
        self.assertIn(b'name="time"', data)
        self.assertIn(b'name="fileToUpload"', data)

    def test_json_pomf_nested_url(self):
        raw = (b'{"success":true,"files":[{"url":"https://pomf2.lain.la/f/x.png"}]}')
        with mock.patch.object(
            discord_art.urllib.request, "urlopen",
            lambda *a, **k: self._response(raw),
        ):
            url = discord_art.upload_bytes(
                b"img", "x.png",
                endpoint="https://pomf2.lain.la/upload.php",
            )
        self.assertEqual(url, "https://pomf2.lain.la/f/x.png")

    def test_respons_bukan_url_ditolak(self):
        with mock.patch.object(
            discord_art.urllib.request, "urlopen",
            lambda *a, **k: self._response(b"error"),
        ):
            with self.assertRaises(ValueError):
                discord_art.upload_bytes(b"x", "cover.png")

    def test_upload_art_url_file_lokal(self):
        with tempfile.NamedTemporaryFile(suffix=".jpg") as handle:
            handle.write(b"cover")
            handle.flush()
            with mock.patch.object(
                discord_art, "upload_bytes",
                lambda data, name, endpoint, timeout: "https://pub.test/x.jpg",
            ):
                url = discord_art.upload_art_url(f"file://{handle.name}")
        self.assertEqual(url, "https://pub.test/x.jpg")


if __name__ == "__main__":
    unittest.main()
