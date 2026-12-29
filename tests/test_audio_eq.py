"""Uji analyzer EQ 8 band untuk visualizer island (tanpa perangkat audio)."""

from __future__ import annotations

import math
import struct
import unittest

from powertools.audio_eq import BAND_COUNT, FFT_SIZE, SAMPLE_RATE, spectrum_frame


def _tone(freq: float, amplitude: int = 12000) -> bytes:
    return b"".join(
        struct.pack(
            "<h",
            int(amplitude * math.sin(2 * math.pi * freq * i / SAMPLE_RATE)),
        )
        for i in range(FFT_SIZE)
    )


class AudioEqTests(unittest.TestCase):
    def _levels(self, frame: bytes, frames: int = 4):
        peaks = [None] * BAND_COUNT
        smooth = [0.0] * BAND_COUNT
        levels = list(smooth)
        for _ in range(frames):
            levels = spectrum_frame(frame, peaks, smooth)
        return levels

    def test_band_tinggi_mengikuti_frekuensi_nada(self):
        expected = {
            120: 1,
            400: 3,
            900: 4,
            1600: 5,
            2400: 6,
            3400: 7,
        }
        for freq, band in expected.items():
            levels = self._levels(_tone(freq))
            loudest = max(range(BAND_COUNT), key=lambda i: levels[i])
            self.assertEqual(loudest, band, (freq, levels))
            self.assertGreater(levels[band], 0.8)
            far = expected[120] if band != expected[120] else expected[3400]
            self.assertLess(levels[far], 0.2)

    def test_senyap_menurunkan_semua_band(self):
        peaks = [None] * BAND_COUNT
        smooth = [0.8] * BAND_COUNT
        for _ in range(12):
            levels = spectrum_frame(b"\0\0" * FFT_SIZE, peaks, smooth)
        self.assertTrue(all(level < 0.1 for level in levels), levels)

    def test_frame_pendek_tidak_error(self):
        peaks = [None] * BAND_COUNT
        smooth = [0.25] * BAND_COUNT
        self.assertEqual(
            spectrum_frame(b"\0" * 10, peaks, smooth),
            [0.25] * BAND_COUNT,
        )


if __name__ == "__main__":
    unittest.main()
