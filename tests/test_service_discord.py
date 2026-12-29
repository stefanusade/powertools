"""Uji keputusan service yang tidak butuh jendela GTK.

Yang dijaga di sini adalah regresi yang membuat Discord berhenti mengirim
activity sama sekali: pemantau MPRIS tidak pernah dinyalakan kalau service
mengira tidak ada Application ID yang bisa dipakai. Sejak ada opt-in wajib,
activity juga tidak boleh terkirim sebelum pengguna memilih opsi di island.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

try:
    from powertools.discord_consent import DiscordConsent
    from powertools.service import PowerToolsApp
    from powertools.sources import BUILTIN_APP_IDS

    SERVICE_READY = True
except Exception:  # pragma: no cover - lingkungan tanpa GTK
    SERVICE_READY = False

class _Cfg:
    def __init__(self, enabled: bool) -> None:
        self.enabled = enabled

    def module_enabled(self, name: str) -> bool:
        return self.enabled and name == "discord"

class _FakeApp:
    """Bagian PowerToolsApp yang dipakai ``_discord_active`` saja."""

    def __init__(self, enabled: bool, mapping=None, app_id: str = "") -> None:
        self.cfg = _Cfg(enabled)
        self._mapping = dict(mapping or {})
        self._app_id = app_id

    def _discord_mapping(self):
        return self._mapping

    def _discord_app_id_for(self, _track):
        return self._app_id

    _discord_active = PowerToolsApp._discord_active

@unittest.skipUnless(SERVICE_READY, "GTK 4 tidak tersedia")
class DiscordActiveTests(unittest.TestCase):
    def test_modul_mati(self):
        self.assertFalse(_FakeApp(False)._discord_active())

    def test_preset_tetap_menyalakan_pemantau(self):
        # use_builtin_ids=false + app_ids kosong + app_id kosong: dulu
        # _discord_active() False, sehingga MPRIS tidak pernah dipantau dan
        # tidak ada activity yang terkirim sama sekali.
        self.assertTrue(_FakeApp(True)._discord_active())

    def test_pemetaan_pengguna_juga_menyalakan(self):
        self.assertTrue(
            _FakeApp(True, mapping={"spotify": "111111111111111111"})
            ._discord_active()
        )

class _SyncCfg:
    def get(self, key, default=None):
        data = {
            "discord.show_paused": False,
            "discord.show_album_art": True,
            "discord.fallback_asset": "",
        }
        return data.get(key, default)

    def module_enabled(self, _name):
        return True

class _Recorder:
    def __init__(self, app_id: str) -> None:
        self.app_id = app_id
        self.status = "Terhubung ke Discord"
        self.updates = []
        self.cleared = 0

    def set_app_id(self, app_id: str) -> None:
        self.app_id = app_id

    def update(self, activity) -> None:
        self.updates.append(activity)

    def clear(self) -> None:
        self.cleared += 1

class _FakeSync:
    """Bagian PowerToolsApp yang dipakai ``_discord_sync`` saja."""

    cfg = _SyncCfg()
    _discord = None
    _discord_track = None
    _discord_playing = False
    _discord_identity = None
    _discord_sent_at = 0.0
    _discord_sent_position = 0.0
    _discord_position = 0.0

    def __init__(self, app_id: str = "", selected: bool = True) -> None:
        self.app_id = app_id
        self._discord = _Recorder(app_id)
        self._discord_consent = SimpleNamespace(
            selected={"id": "x", "owner": "org.mpris.test", "source": "x"}
            if selected else None
        )

    def _discord_app_id_for(self, track):
        return self.app_id

    def _discord_resolve_art_url(self, track):
        return str(getattr(track, "art_url", "") or "")

    _discord_sync = PowerToolsApp._discord_sync

def _track(source: str, title: str = "Judul lagu", playing: bool = True):
    return SimpleNamespace(
        key=f"{source}:1",
        title=title,
        artist="Artis",
        album="",
        length_us=240_000_000,
        art_url="",
        source=source,
        playing=playing,
        owner=f"org.mpris.MediaPlayer2.{source}",
    )

@unittest.skipUnless(SERVICE_READY, "GTK 4 tidak tersedia")
class DiscordSyncTests(unittest.TestCase):
    """Activity yang benar-benar dikirim ke DiscordPresence."""

    def test_tanpa_opt_in_tidak_dikirim(self):
        app = _FakeSync("1574690633262567494", selected=False)
        app._discord_track = _track("spotify")
        app._discord_playing = True
        app._discord_sync(force=True)

        self.assertEqual(app._discord.updates, [])

    def test_youtube_dikirim_sebagai_watching(self):
        app = _FakeSync("1574695288088559706")
        app._discord_track = _track("youtube", "Video panjang")
        app._discord_playing = True
        app._discord_sync(force=True)

        self.assertEqual(len(app._discord.updates), 1)
        activity = app._discord.updates[0]
        self.assertEqual(activity["type"], 3)
        self.assertEqual(activity["details"], "Video panjang")

    def test_spotify_dikirim_sebagai_listening(self):
        app = _FakeSync("1574690633262567494")
        app._discord_track = _track("spotify")
        app._discord_playing = True
        app._discord_sync(force=True)

        self.assertEqual(app._discord.updates[0]["type"], 2)

    def test_sumber_tanpa_id_tidak_dikirim(self):
        app = _FakeSync("")
        app._discord_track = _track("pemutar-langka")
        app._discord_playing = True
        app._discord_sync(force=True)

        self.assertEqual(app._discord.updates, [])

    def test_dijeda_tanpa_show_paused_tidak_dikirim(self):
        app = _FakeSync("1574690633262567494")
        app._discord_track = _track("spotify", playing=False)
        app._discord_playing = False
        app._discord_sync(force=True)

        self.assertEqual(app._discord.updates, [])


class _FakeWatcher:
    def __init__(self, tracks=()):
        self._tracks = list(tracks)

    def tracks(self):
        return list(self._tracks)

    def position_for(self, _owner):
        return 12.0, True


class _ServiceFake:
    """PowerToolsApp tanpa GTK: alur consent + sync Discord."""

    cfg = _SyncCfg()
    _discord = None
    _discord_track = None
    _discord_playing = False
    _discord_identity = None
    _discord_sent_at = 0.0
    _discord_sent_position = 0.0
    _discord_position = 0.0
    _discord_online = True
    _discord_status = "Terhubung ke Discord"

    def __init__(self):
        self._discord = _Recorder(BUILTIN_APP_IDS["spotify"])
        self._mpris = _FakeWatcher()
        self._discord_consent = DiscordConsent(
            eligible=self._discord_candidate_eligible
        )

    def _discord_app_id_for(self, track):
        source = str(getattr(track, "source", "") or "")
        if source in ("spotify", "youtube"):
            return BUILTIN_APP_IDS[source]
        return BUILTIN_APP_IDS["default"]

    def _discord_candidate_eligible(self, track):
        return bool(self._discord_app_id_for(track))

    def _ensure_discord_presence(self, _track=None):
        return True

    def _discord_resolve_art_url(self, track):
        return str(getattr(track, "art_url", "") or "")

    _discord_handle_tracks = PowerToolsApp._discord_handle_tracks
    _discord_sync = PowerToolsApp._discord_sync
    disable_discord = PowerToolsApp.disable_discord
    _discord_is_connected = PowerToolsApp._discord_is_connected
    discord_state = PowerToolsApp.discord_state
    select_discord = PowerToolsApp.select_discord


@unittest.skipUnless(SERVICE_READY, "GTK 4 tidak tersedia")
class DiscordOptInFlowTests(unittest.TestCase):
    def test_media_putar_tidak_langsung_mengirim(self):
        app = _ServiceFake()
        tracks = [_track("spotify")]
        app._mpris._tracks = tracks
        app._discord_handle_tracks(tracks)
        state = app.discord_state()

        self.assertTrue(state["enabled"])
        self.assertTrue(state["connected"])
        self.assertEqual(len(state["candidates"]), 1)
        self.assertIsNone(state["selected"])
        self.assertEqual(app._discord.updates, [])

    def test_activity_membawa_tombol_putar_youtube_music(self):
        app = _ServiceFake()
        track = _track("youtube", "Video")
        track.source = "youtube-music"
        app._mpris._tracks = [track]
        app._discord_handle_tracks([track])
        self.assertTrue(app.select_discord(track.owner, track.key))
        buttons = app._discord.updates[-1].get("buttons")
        self.assertEqual(len(buttons), 1)
        self.assertEqual(buttons[0]["label"], "Putar di YouTube Music")
        self.assertTrue(
            buttons[0]["url"].startswith("https://music.youtube.com/search"))

    def test_pilih_kandidat_mengirim_activity(self):
        app = _ServiceFake()
        tracks = [_track("spotify")]
        app._mpris._tracks = tracks
        app._discord_handle_tracks(tracks)

        self.assertTrue(app.select_discord(
            "org.mpris.MediaPlayer2.spotify", "spotify:1"))
        state = app.discord_state()
        self.assertEqual(state["selected"]["source"], "spotify")
        self.assertEqual(state["candidates"], [])
        self.assertEqual(len(app._discord.updates), 1)
        self.assertEqual(app._discord.updates[-1]["type"], 2)

    def test_platform_baru_diabaikan_tetap_di_pemutar_lama(self):
        app = _ServiceFake()
        spotify = _track("spotify")
        youtube = _track("youtube", "Video")
        app._mpris._tracks = [spotify]
        app._discord_handle_tracks([spotify])
        self.assertTrue(app.select_discord(spotify.owner, spotify.key))

        app._mpris._tracks = [spotify, youtube]
        app._discord_handle_tracks([spotify, youtube])
        state = app.discord_state()
        self.assertEqual(state["selected"]["source"], "spotify")
        self.assertEqual(len(state["candidates"]), 1)
        self.assertEqual(state["candidates"][0]["source"], "youtube")
        self.assertEqual(app._discord.updates[-1]["details"], "Judul lagu")

    def test_next_lagu_browser_tidak_mematikan_pilihan(self):
        app = _ServiceFake()
        first = _track("youtube-music", "Lagu 1")
        first.owner = "org.mpris.MediaPlayer2.brave.instance1"
        app._mpris._tracks = [first]
        app._discord_handle_tracks(
            [first], present_owners={first.owner})
        self.assertTrue(app.select_discord(first.owner, first.key))
        self.assertIsNotNone(app._discord_consent.selected)

        second = _track("brave", "Lagu 2")
        second.owner = first.owner
        app._mpris._tracks = [second]
        app._discord_handle_tracks(
            [second], present_owners={second.owner})
        state = app.discord_state()
        self.assertIsNotNone(state["selected"])
        self.assertEqual(state["selected"]["source"], "youtube-music")
        self.assertEqual(len(state["candidates"]), 0)

    def test_next_lagu_browser_mengadopsi_sumber_spesifik(self):
        app = _ServiceFake()
        owner = "org.mpris.MediaPlayer2.brave.instance1"
        first = _track("brave", "Lagu 1")
        first.owner = owner
        app._mpris._tracks = [first]
        app._discord_handle_tracks([first], present_owners={owner})
        self.assertTrue(app.select_discord(owner, first.key))
        self.assertIsNotNone(app._discord_consent.selected)

        second = _track("youtube-music", "Lagu 2")
        second.owner = owner
        app._mpris._tracks = [second]
        app._discord_handle_tracks([second], present_owners={owner})
        state = app.discord_state()
        self.assertIsNotNone(state["selected"])
        self.assertEqual(state["selected"]["source"], "youtube-music")
        self.assertEqual(len(state["candidates"]), 0)
        self.assertEqual(app._discord.updates[-1]["details"], "Lagu 2")

    def test_metadata_kosong_sementara_tidak_mematikan_pilihan(self):
        app = _ServiceFake()
        owner = "org.mpris.MediaPlayer2.brave.instance1"
        first = _track("youtube-music", "Lagu 1")
        first.owner = owner
        app._mpris._tracks = [first]
        app._discord_handle_tracks([first], present_owners={owner})
        self.assertTrue(app.select_discord(owner, first.key))

        app._discord_handle_tracks([], present_owners={owner})
        state = app.discord_state()
        self.assertIsNotNone(state["selected"])
        self.assertEqual(state["selected"]["source"], "youtube-music")

        second = _track("youtube-music", "Lagu 2")
        second.owner = owner
        app._discord_handle_tracks([second], present_owners={owner})
        self.assertEqual(app._discord.updates[-1]["details"], "Lagu 2")

    def test_toggle_langsung_dan_matikan(self):
        app = _ServiceFake()
        track = _track("spotify")
        app._mpris._tracks = [track]
        self.assertTrue(app.select_discord(track.owner, track.key))
        self.assertIsNotNone(app._discord_consent.selected)
        self.assertEqual(len(app._discord.updates), 1)
        self.assertTrue(app.disable_discord())
        self.assertIsNone(app._discord_consent.selected)
        self.assertEqual(app._discord.cleared, 1)

    def test_pilih_platform_baru_mengoverride(self):
        app = _ServiceFake()
        spotify = _track("spotify")
        youtube = _track("youtube", "Video")
        app._mpris._tracks = [spotify]
        app._discord_handle_tracks([spotify])
        self.assertTrue(app.select_discord(spotify.owner, spotify.key))

        app._mpris._tracks = [spotify, youtube]
        app._discord_handle_tracks([spotify, youtube])
        self.assertTrue(app.select_discord(youtube.owner, youtube.key))
        state = app.discord_state()
        self.assertEqual(state["selected"]["source"], "youtube")
        self.assertEqual(app._discord.updates[-1]["type"], 3)
        self.assertEqual(app._discord.updates[-1]["details"], "Video")
        self.assertEqual(app._discord.app_id, BUILTIN_APP_IDS["youtube"])

    def test_modul_mati_state_tidak_connected(self):
        app = _ServiceFake()
        app.cfg = _Cfg(False)
        state = app.discord_state()
        self.assertFalse(state["enabled"])
        self.assertFalse(state["connected"])


if __name__ == "__main__":
    unittest.main()
