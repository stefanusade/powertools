"""Spektrum audio ringkas untuk visualizer EQ di dynamic island.

Menangkap monitor keluaran default (PipeWire ``pw-record``, atau PulseAudio
``parec``) lalu menghitung energi 8 band dengan FFT kecil. Hanya memakai
pustaka standar; kalau alat tangkap tidak tersedia atau gagal, pemanggil
mendapat daftar kosong dan island memakai animasi cadangan.
"""

from __future__ import annotations

import array
import cmath
import math
import shutil
import subprocess
import sys
import threading
import time

SAMPLE_RATE = 8000
FFT_SIZE = 512
HOP_SIZE = FFT_SIZE // 2
FRAME_BYTES = FFT_SIZE * 2
HOP_BYTES = HOP_SIZE * 2
BAND_COUNT = 8
BAND_EDGES = (40, 80, 160, 315, 630, 1250, 2000, 2850, 3800)
IDLE_SECONDS = 3.0


def _build_plan() -> tuple[
    list[int],
    list[float],
    dict[int, list[complex]],
    list[tuple[int, int]],
]:
    bits = FFT_SIZE.bit_length() - 1
    bitrev = []
    for value in range(FFT_SIZE):
        reversed_bits = 0
        source = value
        for _ in range(bits):
            reversed_bits = (reversed_bits << 1) | (source & 1)
            source >>= 1
        bitrev.append(reversed_bits)

    hann = [
        0.5 - 0.5 * math.cos(2.0 * math.pi * i / (FFT_SIZE - 1))
        for i in range(FFT_SIZE)
    ]
    twiddles: dict[int, list[complex]] = {}
    size = 2
    while size <= FFT_SIZE:
        half = size // 2
        twiddles[size] = [
            cmath.exp(-2j * math.pi * k / size) for k in range(half)
        ]
        size <<= 1

    bins = []
    for index in range(BAND_COUNT):
        low = BAND_EDGES[index]
        high = BAND_EDGES[index + 1]
        start = max(1, int(low * FFT_SIZE / SAMPLE_RATE))
        end = min(
            FFT_SIZE // 2 - 1,
            max(start + 1, int(high * FFT_SIZE / SAMPLE_RATE)),
        )
        bins.append((start, end))
    return bitrev, hann, twiddles, bins


_BITREV, _HANN, _TWIDDLES, _BAND_BINS = _build_plan()


def _fft(values: list[complex]) -> None:
    n = len(values)
    for index in range(n):
        target = _BITREV[index]
        if index < target:
            values[index], values[target] = values[target], values[index]

    size = 2
    while size <= n:
        half = size // 2
        twiddles = _TWIDDLES[size]
        for start in range(0, n, size):
            for offset in range(half):
                left = values[start + offset]
                right = values[start + offset + half] * twiddles[offset]
                values[start + offset] = left + right
                values[start + offset + half] = left - right
        size <<= 1


def spectrum_frame(
    frame: bytes,
    peaks: list[float | None],
    smooth: list[float],
) -> list[float]:
    """Hitung 8 level band (0..1) dari satu frame PCM s16le mono."""
    samples = array.array("h")
    samples.frombytes(frame[:FRAME_BYTES])
    if sys.byteorder != "little":
        samples.byteswap()
    if len(samples) < FFT_SIZE:
        return list(smooth)

    mean = sum(samples) / FFT_SIZE
    rms = math.sqrt(
        sum((sample - mean) ** 2 for sample in samples) / FFT_SIZE
    )
    if rms < 20.0:
        for index in range(BAND_COUNT):
            smooth[index] *= 0.92
            peaks[index] = None
        return list(smooth)

    values = [
        complex((samples[i] - mean) * _HANN[i], 0.0)
        for i in range(FFT_SIZE)
    ]
    _fft(values)

    dbs = []
    for start, end in _BAND_BINS:
        power = 0.0
        for bin_index in range(start, end):
            value = values[bin_index]
            power += value.real * value.real + value.imag * value.imag
        magnitude = math.sqrt(power) / (FFT_SIZE / 2.0)
        dbs.append(math.log10(magnitude + 1e-9))

    # Normalisasi memakai puncak global yang meluruh lambat, bukan puncak
    # masing-masing band: band yang hening tidak boleh ikut terlihat penuh.
    loudest = max(dbs)
    reference = peaks[0]
    if reference is None:
        reference = loudest
    else:
        reference = max(loudest, reference - 0.0125)
    for index in range(BAND_COUNT):
        peaks[index] = reference

    span = 1.8
    floor = reference - span
    levels = []
    for index, db in enumerate(dbs):
        level = max(0.0, min(1.0, (db - floor) / span))
        smooth[index] = smooth[index] * 0.35 + level * 0.65
        levels.append(smooth[index])
    return levels


class AudioEq:
    """Penangkap audio latar yang berhenti sendiri saat tidak diminta."""

    def __init__(self, idle_seconds: float = IDLE_SECONDS) -> None:
        self._idle_seconds = max(0.5, float(idle_seconds))
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._bands = [0.0] * BAND_COUNT
        self._last_request = 0.0
        self._retry_after = 0.0

    def bands(self) -> list[float]:
        now = time.monotonic()
        with self._lock:
            self._last_request = now
            if self._stop.is_set():
                return []
            if (
                self._thread is None or not self._thread.is_alive()
            ) and now >= self._retry_after:
                self._thread = threading.Thread(
                    target=self._run,
                    name="powertools-audio-eq",
                    daemon=True,
                )
                self._thread.start()
            return list(self._bands)

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=1.5)

    @staticmethod
    def _command() -> list[str] | None:
        pw_record = shutil.which("pw-record")
        if pw_record:
            return [
                pw_record,
                "--format", "s16",
                "--rate", str(SAMPLE_RATE),
                "--channels", "1",
                "-P", "{ stream.capture.sink=true }",
                "-",
            ]
        parec = shutil.which("parec")
        if parec:
            return [
                parec,
                "--raw",
                "--format=s16le",
                f"--rate={SAMPLE_RATE}",
                "--channels=1",
                "--device=@DEFAULT_MONITOR@",
            ]
        return None

    def _run(self) -> None:
        command = self._command()
        if command is None:
            with self._lock:
                self._thread = None
                self._retry_after = time.monotonic() + 30.0
            return

        started = time.monotonic()
        process = None
        try:
            process = subprocess.Popen(
                command,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                bufsize=0,
            )
            peaks: list[float | None] = [None] * BAND_COUNT
            smooth = [0.0] * BAND_COUNT
            buffer = bytearray()
            while not self._stop.is_set():
                with self._lock:
                    idle = time.monotonic() - self._last_request
                if idle > self._idle_seconds:
                    break
                chunk = process.stdout.read(HOP_BYTES)
                if not chunk:
                    break
                buffer.extend(chunk)
                while len(buffer) >= FRAME_BYTES:
                    frame = bytes(buffer[:FRAME_BYTES])
                    del buffer[:HOP_BYTES]
                    levels = spectrum_frame(frame, peaks, smooth)
                    with self._lock:
                        self._bands = levels
        except Exception:
            pass
        finally:
            if process is not None:
                try:
                    process.terminate()
                    process.wait(timeout=1.0)
                except Exception:
                    try:
                        process.kill()
                    except Exception:
                        pass
            with self._lock:
                self._thread = None
                self._bands = [0.0] * BAND_COUNT
                if time.monotonic() - started < 1.0:
                    self._retry_after = time.monotonic() + 2.0
