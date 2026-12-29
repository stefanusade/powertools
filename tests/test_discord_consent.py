"""Uji logika opt-in Listening to/Watching Discord (tanpa GTK/D-Bus)."""

from __future__ import annotations

import unittest
from types import SimpleNamespace

from powertools.discord_consent import CANDIDATE_TTL, DiscordConsent


def _track(
    owner,
    source,
    key="k1",
    title="Lagu",
    artist="Artis",
    playing=True,
    status="Playing",
):
    return SimpleNamespace(
        owner=owner,
        source=source,
        key=key,
        title=title,
        artist=artist,
        playing=playing,
        status=status,
    )


class _Clock:
    def __init__(self) -> None:
        self.mono = 100.0
        self.wall = 1_700_000_000.0

        self.monotonic = lambda: self.mono
        self.time = lambda: self.wall

    def advance(self, seconds: float) -> None:
        self.mono += seconds
        self.wall += seconds


class ConsentTests(unittest.TestCase):
    def _consent(self, **kwargs):
        clock = _Clock()
        consent = DiscordConsent(
            clock=clock.monotonic, wall_clock=clock.time, **kwargs)
        return consent, clock

    def _offer(self, consent, owner="spotify", key="k1", **kwargs):
        consent.handle_tracks([_track(owner, owner, key=key, **kwargs)])
        self.assertTrue(consent.mark_seen(owner, key))
        return consent.state()["candidates"][0]

    def test_media_putar_menjadi_kandidat_120_detik_setelah_terlihat(self):
        consent, clock = self._consent()
        consent.handle_tracks([_track("a", "spotify")])
        state = consent.state()
        self.assertIsNone(state["selected"])
        self.assertEqual(len(state["candidates"]), 1)
        candidate = state["candidates"][0]
        self.assertEqual(candidate["owner"], "a")
        self.assertEqual(candidate["source"], "spotify")
        self.assertEqual(candidate["expiresAt"], 0)

        # Belum pernah tampil: tidak kedaluwarsa diam-diam.
        clock.advance(600)
        self.assertIsNotNone(consent.find_candidate("a", "k1"))

        self.assertTrue(consent.mark_seen("a", "k1"))
        candidate = consent.state()["candidates"][0]
        self.assertEqual(
            candidate["expiresAt"] - int(clock.wall * 1000),
            int(CANDIDATE_TTL * 1000),
        )

    def test_media_dijeda_tidak_membuat_kandidat(self):
        consent, _clock = self._consent()
        consent.handle_tracks([
            _track("a", "spotify", playing=False, status="Paused")
        ])
        self.assertEqual(consent.state()["candidates"], [])

    def test_ganti_lagu_pemutar_sama_tidak_memicu_kandidat_baru(self):
        consent, clock = self._consent()
        candidate = self._offer(consent)
        expiry = candidate["expiresAt"]
        clock.advance(30)
        consent.handle_tracks([
            _track("spotify", "spotify", key="k2", title="Lagu 2")
        ])
        state = consent.state()
        self.assertEqual(len(state["candidates"]), 1)
        self.assertEqual(state["candidates"][0]["key"], "k2")
        self.assertEqual(state["candidates"][0]["title"], "Lagu 2")
        # Mengganti lagu tidak memperpanjang masa berlaku opsi.
        self.assertEqual(state["candidates"][0]["expiresAt"], expiry)

    def test_pause_resume_tidak_memicu_kandidat_baru(self):
        consent, clock = self._consent()
        self._offer(consent)
        clock.advance(130)
        self.assertEqual(consent.state()["candidates"], [])
        consent.handle_tracks([
            _track("spotify", "spotify", playing=False, status="Paused")
        ])
        consent.handle_tracks([_track("spotify", "spotify")])
        self.assertEqual(consent.state()["candidates"], [])

    def test_status_stopped_lalu_putar_lagi_memunculkan_kandidat_baru(self):
        consent, clock = self._consent()
        self._offer(consent)
        clock.advance(130)
        self.assertEqual(consent.state()["candidates"], [])
        consent.handle_tracks([
            _track("spotify", "spotify", playing=False, status="Stopped")
        ])
        consent.handle_tracks([_track("spotify", "spotify", key="k2")])
        self.assertEqual(len(consent.state()["candidates"]), 1)
        self.assertEqual(consent.state()["candidates"][0]["key"], "k2")

    def test_pemutar_hilang_lalu_muncul_lagi_boleh_kandidat_baru(self):
        consent, clock = self._consent()
        self._offer(consent)
        clock.advance(130)
        self.assertEqual(consent.state()["candidates"], [])
        consent.handle_tracks([])
        consent.handle_tracks([
            _track("spotify", "spotify", key="k2", title="Lagu 2")
        ])
        self.assertEqual(len(consent.state()["candidates"]), 1)

    def test_pilih_kandidat_menjadi_target(self):
        consent, _clock = self._consent()
        self._offer(consent)
        chosen = consent.select("spotify", "k1")
        self.assertIsNotNone(chosen)
        self.assertEqual(chosen["owner"], "spotify")
        self.assertEqual(consent.state()["candidates"], [])
        self.assertEqual(consent.state()["selected"]["source"], "spotify")
        self.assertIsNone(consent.select("spotify", "k1"))

    def test_dua_platform_kandidat_baru_tidak_mengganti_target(self):
        consent, clock = self._consent()
        consent.handle_tracks([_track("spotify", "spotify")])
        consent.select("spotify", "k1")
        consent.handle_tracks([
            _track("spotify", "spotify", key="k1"),
            _track("brave", "youtube", key="v1", title="Video"),
        ])
        self.assertTrue(consent.mark_seen("brave", "v1"))
        state = consent.state()
        self.assertEqual(state["selected"]["owner"], "spotify")
        self.assertEqual(
            {(c["owner"], c["source"]) for c in state["candidates"]},
            {("brave", "youtube")},
        )
        # Setelah 2 menit diabaikan, pilihan lama tetap aktif.
        clock.advance(121)
        consent.handle_tracks([
            _track("spotify", "spotify", key="k1"),
            _track("brave", "youtube", key="v1", title="Video"),
        ])
        state = consent.state()
        self.assertEqual(state["selected"]["owner"], "spotify")
        self.assertEqual(state["candidates"], [])

    def test_pilih_platform_baru_mengoverride_target(self):
        consent, _clock = self._consent()
        consent.handle_tracks([_track("spotify", "spotify")])
        consent.select("spotify", "k1")
        consent.handle_tracks([
            _track("spotify", "spotify", key="k1"),
            _track("brave", "youtube", key="v1", title="Video"),
        ])
        chosen = consent.select("brave", "v1")
        self.assertEqual(chosen["owner"], "brave")
        self.assertEqual(chosen["source"], "youtube")
        self.assertEqual(consent.state()["selected"]["owner"], "brave")

    def test_ganti_lagu_target_aktif_tetap_diikuti(self):
        consent, _clock = self._consent()
        consent.handle_tracks([_track("spotify", "spotify", key="k1")])
        consent.select("spotify", "k1")
        result = consent.handle_tracks([
            _track("spotify", "spotify", key="k2", title="Lagu 2")
        ])
        self.assertEqual(result.selected_track.key, "k2")
        self.assertEqual(consent.state()["selected"]["key"], "k2")
        self.assertEqual(consent.state()["candidates"], [])

    def test_sumber_berubah_di_owner_sama_menjadi_kandidat_baru(self):
        consent, _clock = self._consent()
        consent.handle_tracks([_track("brave", "youtube", key="v1")])
        consent.select("brave", "v1")
        result = consent.handle_tracks([
            _track("brave", "youtube-music", key="m1", title="Musik")
        ])
        self.assertTrue(result.selection_cleared)
        self.assertIsNone(consent.state()["selected"])
        self.assertEqual(consent.state()["candidates"][0]["source"],
                         "youtube-music")

    def test_target_hilang_menghapus_pilihan(self):
        consent, _clock = self._consent()
        consent.handle_tracks([_track("spotify", "spotify")])
        consent.select("spotify", "k1")
        result = consent.handle_tracks([])
        self.assertTrue(result.selection_cleared)
        self.assertIsNone(result.selected_track)
        self.assertIsNone(consent.state()["selected"])

    def test_kandidat_tidak_layak_tidak_ditawarkan(self):
        consent, _clock = self._consent(eligible=lambda _track: False)
        consent.handle_tracks([_track("spotify", "spotify")])
        self.assertEqual(consent.state()["candidates"], [])

    def test_kandidat_kedaluwarsa_tidak_bisa_dipilih(self):
        consent, clock = self._consent()
        self._offer(consent)
        clock.advance(119)
        self.assertIsNotNone(consent.find_candidate("spotify", "k1"))
        clock.advance(2)
        self.assertIsNone(consent.find_candidate("spotify", "k1"))
        self.assertIsNone(consent.select("spotify", "k1"))


    def test_select_track_langsung_tanpa_kandidat(self):
        consent, _clock = self._consent()
        chosen = consent.select_track(_track("spotify", "spotify", key="k1"))
        self.assertEqual(chosen["source"], "spotify")
        self.assertEqual(consent.state()["selected"]["owner"], "spotify")

    def test_clear_selection_mematikan_target(self):
        consent, _clock = self._consent()
        consent.handle_tracks([_track("spotify", "spotify")])
        consent.select("spotify", "k1")
        self.assertTrue(consent.clear_selection())
        self.assertIsNone(consent.state()["selected"])
        self.assertFalse(consent.clear_selection())


    def test_metadata_hilang_sementara_tidak_menghapus_pilihan(self):
        consent, _clock = self._consent()
        tracks = [_track("spotify", "spotify")]
        consent.handle_tracks(tracks, present_owners={"spotify"})
        consent.select("spotify", "k1")
        result = consent.handle_tracks([], present_owners={"spotify"})
        self.assertFalse(result.selection_cleared)
        self.assertIsNotNone(consent.state()["selected"])
        result = consent.handle_tracks(tracks, present_owners={"spotify"})
        self.assertEqual(result.selected_track.key, "k1")
        # Pemutar benar-benar hilang -> pilihan dilepas.
        result = consent.handle_tracks([], present_owners=set())
        self.assertTrue(result.selection_cleared)

    def test_reset_mengosongkan_semua(self):
        consent, _clock = self._consent()
        consent.handle_tracks([_track("spotify", "spotify")])
        consent.select("spotify", "k1")
        consent.reset()
        self.assertIsNone(consent.state()["selected"])
        self.assertEqual(consent.state()["candidates"], [])


if __name__ == "__main__":
    unittest.main()
