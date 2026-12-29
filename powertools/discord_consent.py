"""Status opt-in untuk Listening to/Watching Discord.

Discord tidak pernah menerima activity secara otomatis. Saat sebuah pemutar
mulai memutar, pemutar itu menjadi *kandidat* yang opsinya ditampilkan di
dynamic island. Opsi tetap tersedia selama ``CANDIDATE_TTL`` detik; kalau
pengguna mengabaikannya, status Discord tidak berubah.

Kandidat baru hanya dibuat saat pemutar/platform berbeda mulai memutar.
Pergantian lagu di pemutar yang sama (owner + sumber yang sama) tidak memicu
opsi baru. Modul ini murni (tanpa GTK/D-Bus) supaya bisa diuji terpisah.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Callable

#: Lama opsi kandidat tetap tersedia setelah media mulai diputar.
CANDIDATE_TTL = 120.0


def target_id(owner: object, source: object) -> str:
    """Kunci stabil satu pemutar/platform."""
    return f"{str(owner or '')}\x1f{str(source or '')}"


def _track_id(track: object) -> str:
    return target_id(
        getattr(track, "owner", ""),
        getattr(track, "source", ""),
    )


def _entry(track: object) -> dict[str, str]:
    owner = str(getattr(track, "owner", "") or "")
    source = str(getattr(track, "source", "") or "")
    return {
        "id": target_id(owner, source),
        "owner": owner,
        "source": source,
        "key": str(getattr(track, "key", "") or ""),
        "title": str(getattr(track, "title", "") or ""),
        "artist": str(getattr(track, "artist", "") or ""),
    }


@dataclass(slots=True)
class ConsentResult:
    """Hasil pemrosesan snapshot pemutar untuk service."""

    selected_track: object | None = None
    selection_cleared: bool = False


class DiscordConsent:
    """Simpan pilihan pengguna dan kandidat baru untuk Listening to."""

    def __init__(
        self,
        ttl_seconds: float = CANDIDATE_TTL,
        *,
        clock: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], float] = time.time,
        eligible: Callable[[object], bool] | None = None,
    ) -> None:
        self.ttl = max(0.0, float(ttl_seconds))
        self._clock = clock
        self._wall = wall_clock
        self._eligible = eligible
        self.selected: dict[str, str] | None = None
        self.candidates: dict[str, dict] = {}
        # Target yang sudah pernah mulai memutar di sesi ini. Dipakai supaya
        # pause/resume atau refresh metadata tidak memunculkan opsi berulang.
        self._known: set[str] = set()

    def reset(self) -> None:
        self.selected = None
        self.candidates.clear()
        self._known.clear()

    def _prune(self) -> None:
        now = self._clock()
        for key in [
            key
            for key, value in self.candidates.items()
            if value["expires_at"] is not None and value["expires_at"] <= now
        ]:
            self.candidates.pop(key, None)

    def _create_candidate(self, track: object) -> None:
        entry = _entry(track)
        # Hitung mundur 2 menit baru dimulai setelah opsi benar-benar tampil
        # di dynamic island (mark_seen), supaya tidak kedaluwarsa diam-diam
        # saat ekstensi belum sempat menampilkannya.
        entry["expires_at"] = None
        entry["expires_ms"] = 0
        self.candidates[entry["id"]] = entry

    def handle_tracks(
        self,
        tracks: object,
        *,
        present_owners: set[str] | None = None,
    ) -> ConsentResult:
        """Perbarui kandidat dari snapshot semua pemutar MPRIS."""
        self._prune()

        by_id: dict[str, object] = {}
        for track in tracks or ():
            if not getattr(track, "owner", "") or not getattr(track, "source", ""):
                continue
            by_id[_track_id(track)] = track

        current_ids = set(by_id)
        self._known &= current_ids

        cleared = False
        if self.selected and self.selected["id"] not in current_ids:
            owner = self.selected.get("owner", "")
            has_metadata = any(
                getattr(track, "owner", "") == owner
                for track in by_id.values()
            )
            # Browser kadang mengosongkan Metadata sesaat saat Next/Prev.
            # Selama pemutarnya masih ada (belum ditutup), pilihan jangan
            # dihapus hanya karena metadata sedang transien.
            transient_missing = bool(
                present_owners is not None
                and owner in present_owners
                and not has_metadata
            )
            if not transient_missing:
                self.selected = None
                cleared = True

        # Kandidat yang pemutarnya hilang atau berganti sumber dibuang.
        for cid in list(self.candidates):
            if cid not in current_ids:
                self.candidates.pop(cid, None)

        selected_id = self.selected["id"] if self.selected else None
        for tid, track in by_id.items():
            status = str(getattr(track, "status", "") or "")
            playing = bool(getattr(track, "playing", False))

            # Pemutar yang benar-benar berhenti (bukan sekadar dijeda) memulai
            # sesi baru saat memutar lagi, jadi opsi boleh ditawarkan kembali.
            if tid != selected_id and status == "Stopped":
                self._known.discard(tid)
                self.candidates.pop(tid, None)
                continue

            if not playing:
                continue

            if tid == selected_id:
                self._known.add(tid)
                self.candidates.pop(tid, None)
                continue

            is_new = tid not in self._known
            if is_new:
                if self._eligible is not None and not self._eligible(track):
                    continue
                self._known.add(tid)
                self._create_candidate(track)
            elif tid in self.candidates:
                info = _entry(track)
                candidate = self.candidates[tid]
                candidate["key"] = info["key"]
                candidate["title"] = info["title"]
                candidate["artist"] = info["artist"]

        selected_track = by_id.get(selected_id) if selected_id else None
        if selected_track is not None and self.selected is not None:
            info = _entry(selected_track)
            for field in ("key", "title", "artist"):
                self.selected[field] = info[field]

        return ConsentResult(
            selected_track=selected_track,
            selection_cleared=cleared,
        )

    def find_candidate(
        self, owner: object, track_key: object = ""
    ) -> dict[str, str] | None:
        self._prune()
        owner_text = str(owner or "")
        matches = [
            candidate
            for candidate in self.candidates.values()
            if candidate["owner"] == owner_text
        ]
        if not matches:
            return None
        key = str(track_key or "")
        if key:
            exact = [item for item in matches if item["key"] == key]
            if exact:
                matches = exact
        return dict(matches[0])

    def mark_seen(
        self, owner: object, track_key: object = ""
    ) -> bool:
        """Mulai hitung mundur 2 menit saat opsi pertama kali tampil."""
        self._prune()
        owner_text = str(owner or "")
        key_text = str(track_key or "")
        matches = [
            candidate
            for candidate in self.candidates.values()
            if candidate["owner"] == owner_text
            and (not key_text or candidate["key"] == key_text)
        ]
        if not matches:
            return False
        candidate = matches[0]
        if candidate["expires_at"] is None:
            candidate["expires_at"] = self._clock() + self.ttl
            candidate["expires_ms"] = int((self._wall() + self.ttl) * 1000)
        return True

    def select_track(self, track: object) -> dict[str, str] | None:
        """Pilih pemutar aktif langsung (tombol toggle selalu tersedia)."""
        entry = _entry(track)
        if not entry["owner"] or not entry["source"]:
            return None
        entry.pop("id", None)
        entry = {
            "id": _track_id(track),
            **entry,
        }
        self._known.add(entry["id"])
        self.candidates.pop(entry["id"], None)
        self.selected = {
            field: entry[field]
            for field in ("id", "owner", "source", "key", "title", "artist")
        }
        return dict(self.selected)

    def clear_selection(self) -> bool:
        """Matikan Listening to untuk target yang sedang aktif."""
        if self.selected is None:
            return False
        self.selected = None
        return True

    def select(
        self, owner: object, track_key: object = ""
    ) -> dict[str, str] | None:
        """Pilih kandidat sebagai target Listening to yang aktif."""
        candidate = self.find_candidate(owner, track_key)
        if candidate is None:
            return None
        entry = self.candidates.pop(candidate["id"], None)
        if entry is None:
            return None
        self._known.add(entry["id"])
        self.selected = {
            field: entry[field]
            for field in ("id", "owner", "source", "key", "title", "artist")
        }
        return dict(self.selected)

    def state(self) -> dict[str, object]:
        """Bentuk JSON-friendly untuk dynamic island."""
        self._prune()
        selected = (
            {
                field: self.selected.get(field, "")
                for field in ("id", "owner", "source", "key", "title", "artist")
            }
            if self.selected
            else None
        )
        candidates: list[dict[str, object]] = []
        for candidate in self.candidates.values():
            candidates.append(
                {
                    "id": candidate["id"],
                    "owner": candidate["owner"],
                    "source": candidate["source"],
                    "key": candidate["key"],
                    "title": candidate["title"],
                    "artist": candidate["artist"],
                    "expiresAt": candidate["expires_ms"],
                }
            )
        return {"selected": selected, "candidates": candidates}
