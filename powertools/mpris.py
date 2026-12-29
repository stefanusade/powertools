"""Pemantau MPRIS ringan untuk jendela lirik.

Tidak ada dependensi tambahan: semua lewat D-Bus sesi standar
``org.mpris.MediaPlayer2``. Pemutar yang sedang aktif dipilih dengan aturan
yang sama seperti dynamic island (yang sedang memutar, lalu yang terakhir
berubah).
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Callable

from gi.repository import Gio, GLib

from .dbusutil import session_bus
from .sources import detect_source

BUS_PREFIX = "org.mpris.MediaPlayer2"
PLAYER_IFACE = "org.mpris.MediaPlayer2.Player"
OBJECT_PATH = "/org/mpris/MediaPlayer2"

# playerctld meneruskan pemutar lain; kalau ikut dibaca lagu bisa dobel.
EXCLUDED_PLAYERS = {"org.mpris.MediaPlayer2.playerctld"}

# Batas waktu panggilan Seek/SetPosition. Pemutar normal menjawab dalam
# hitungan milidetik; angka ini hanya supaya klik tidak pernah menggantung.
SEEK_TIMEOUT_MS = 700


@dataclass(slots=True)
class Track:
    key: str
    title: str
    artist: str
    album: str
    length_us: int
    playing: bool
    owner: str
    track_id: str = ""
    art_url: str = ""
    # Kunci sumber yang sudah dinormalkan, mis. "spotify", "vlc", "brave".
    source: str = ""
    # PlaybackStatus MPRIS mentah: Playing/Paused/Stopped.
    status: str = ""
    # URL media mentah dari xesam:url, kalau pemutar menyediakannya.
    url: str = ""


@dataclass(slots=True)
class SourceInfo:
    """Pemutar MPRIS yang sedang terbuka, untuk dropdown Pengaturan."""

    source: str
    title: str
    artist: str
    playing: bool
    owner: str


def list_sources() -> list[SourceInfo]:
    """Daftar sumber MPRIS yang sedang terbuka.

    Dipakai hanya oleh jendela Pengaturan saat tab Discord dibuka atau tombol
    muat ulang ditekan. Query-nya sinkron dengan timeout pendek supaya tidak
    menahan UI lama; kalau D-Bus tidak tersedia hasilnya kosong.
    """
    bus = session_bus()
    if bus is None:
        return []

    try:
        reply = bus.call_sync(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "ListNames",
            None,
            None,
            Gio.DBusCallFlags.NONE,
            1200,
            None,
        )
        names = _unpack(reply)[0]
    except Exception:
        return []

    found: dict[str, SourceInfo] = {}
    for name in names or []:
        if not isinstance(name, str) or not name.startswith(f"{BUS_PREFIX}."):
            continue
        if name in EXCLUDED_PLAYERS or "playerctld" in name:
            continue
        try:
            reply = bus.call_sync(
                name,
                OBJECT_PATH,
                "org.freedesktop.DBus.Properties",
                "GetAll",
                GLib.Variant("(s)", (PLAYER_IFACE,)),
                GLib.VariantType.new("(a{sv})"),
                Gio.DBusCallFlags.NONE,
                800,
                None,
            )
            props = _unpack(reply)[0]
        except Exception:
            continue
        if not isinstance(props, dict):
            continue

        metadata = _parse_metadata(props.get("Metadata"))
        if metadata is None:
            continue
        source = detect_source(
            name,
            metadata["title"],
            metadata["album"],
            url=metadata.get("url", ""),
        )
        info = SourceInfo(
            source=source,
            title=metadata["title"],
            artist=metadata["artist"],
            playing=str(props.get("PlaybackStatus") or "") == "Playing",
            owner=name,
        )
        # Satu sumber bisa muncul dari beberapa instance (mis. dua tab Brave).
        # Yang sedang memutar lebih menarik untuk ditampilkan.
        current = found.get(source)
        if current is None or (info.playing and not current.playing):
            found[source] = info

    return sorted(
        found.values(),
        key=lambda item: (not item.playing, item.source),
    )


def _unpack(value: object, fallback: object = None) -> object:
    if value is None:
        return fallback
    for name in ("recursiveUnpack", "deepUnpack", "unpack"):
        method = getattr(value, name, None)
        if callable(method):
            try:
                return method()
            except Exception:
                pass
    return value


def _as_number(value: object) -> float:
    if isinstance(value, bool):
        return 0.0
    if isinstance(value, (int, float)):
        return float(value) if value == value else 0.0
    if isinstance(value, (tuple, list)) and value:
        return _as_number(value[0])
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0.0


def _metadata(proxy: Gio.DBusProxy | None) -> dict | None:
    if proxy is None:
        return None
    try:
        data = _unpack(proxy.get_cached_property("Metadata"))
    except Exception:
        return None
    return data if isinstance(data, dict) else None


def _read_metadata(proxy: Gio.DBusProxy | None) -> dict | None:
    return _parse_metadata(_metadata(proxy))


def _parse_metadata(data: dict | None) -> dict | None:
    """Ubah dict Metadata MPRIS menjadi bentuk yang dipakai UI."""
    if not isinstance(data, dict):
        return None

    title = str(data.get("xesam:title") or "").strip()
    artist = data.get("xesam:artist") or data.get("xesam:albumArtist") or ""
    if isinstance(artist, (list, tuple)):
        artist = ", ".join(str(item) for item in artist if item)
    artist = str(artist or "").strip()
    album = str(data.get("xesam:album") or "").strip()
    url = str(data.get("xesam:url") or "").strip()
    art_url = str(data.get("mpris:artUrl") or "").strip()
    track_id = str(data.get("mpris:trackid") or "")
    try:
        length_us = max(0, int(_as_number(data.get("mpris:length"))))
    except (TypeError, ValueError):
        length_us = 0

    if not title:
        return None
    return {
        "title": title,
        "artist": artist,
        "album": album,
        "length_us": length_us,
        "track_id": track_id,
        "art_url": art_url,
        "url": url,
    }


def _track_key(metadata: dict | None) -> str:
    if not metadata:
        return ""
    track_id = metadata.get("track_id") or ""
    if track_id.endswith("/NoTrack"):
        track_id = ""
    return "|".join(
        (
            str(track_id),
            str(metadata.get("title") or ""),
            str(metadata.get("artist") or ""),
            str(metadata.get("length_us") or 0),
        )
    )


def _make_track(
    owner: str, metadata: dict, playing: bool, status: str = ""
) -> Track:
    title = str(metadata.get("title") or "")
    album = str(metadata.get("album") or "")
    return Track(
        key=_track_key(metadata),
        title=title,
        artist=str(metadata.get("artist") or ""),
        album=album,
        length_us=int(metadata.get("length_us") or 0),
        playing=playing,
        owner=owner,
        track_id=str(metadata.get("track_id") or ""),
        art_url=str(metadata.get("art_url") or ""),
        source=detect_source(
            owner,
            title,
            album,
            url=str(metadata.get("url") or ""),
        ),
        status=status,
        url=str(metadata.get("url") or "").strip(),
    )


class _Player:
    __slots__ = (
        "owner",
        "proxy",
        "props_id",
        "signal_id",
        "position_us",
        "position_at",
        "position_pending",
        "position_token",
        "last_poll",
        "last_change",
        "track_key",
        "status",
    )

    def __init__(self, owner: str) -> None:
        self.owner = owner
        self.proxy: Gio.DBusProxy | None = None
        self.props_id = 0
        self.signal_id = 0
        self.position_us = 0
        self.position_at = GLib.get_monotonic_time()
        self.position_pending = False
        self.position_token = 0
        self.last_poll = 0.0
        self.last_change = 0.0
        self.track_key = ""
        self.status = "Stopped"

    def cached(self, name: str, fallback: object = None) -> object:
        if self.proxy is None:
            return fallback
        try:
            return _unpack(self.proxy.get_cached_property(name), fallback)
        except Exception:
            return fallback

    def metadata(self) -> dict | None:
        return _read_metadata(self.proxy)

    def playback_status(self) -> str:
        return str(self.cached("PlaybackStatus", "Stopped") or "Stopped")

    def is_playing(self) -> bool:
        return self.playback_status() == "Playing"

    def estimated_position(self) -> float:
        position = max(0.0, float(self.position_us))
        if self.is_playing():
            position += GLib.get_monotonic_time() - self.position_at
        return position


class MprisWatcher:
    """Pantau semua pemutar MPRIS dan laporkan lagu/posisi yang aktif."""

    def __init__(
        self,
        on_track: Callable[[Track | None], None],
        on_position: Callable[[float, bool], None],
        *,
        on_players: Callable[[list[Track]], None] | None = None,
        on_player_position: Callable[[str, float, bool], None] | None = None,
    ) -> None:
        self._on_track = on_track
        self._on_position = on_position
        self._on_players = on_players
        self._on_player_position = on_player_position
        self._bus: Gio.DBusConnection | None = None
        self._players: dict[str, _Player] = {}
        self._active: _Player | None = None
        self._name_id = 0
        self._timer = 0
        self._started = False
        self._destroyed = False
        self._current_key = ""
        self._current_track: Track | None = None
        self._tracks_by_owner: dict[str, Track] = {}
        self._tracks_sig = ""

    @property
    def current_track(self) -> Track | None:
        return self._current_track

    def tracks(self) -> list[Track]:
        """Snapshot semua pemutar yang punya metadata (termasuk yang dijeda)."""
        return list(self._tracks_by_owner.values())

    def track_for(self, owner: str) -> Track | None:
        return self._tracks_by_owner.get(str(owner or ""))

    def present_owners(self) -> set[str]:
        """Semua pemutar yang masih terhubung (walau metadata sementara kosong)."""
        return {
            owner
            for owner, player in self._players.items()
            if player.proxy is not None
        }

    def position_for(self, owner: str) -> tuple[float, bool]:
        """Posisi (detik) dan status putar satu pemutar, untuk Discord."""
        player = self._players.get(str(owner or ""))
        if player is None or player.proxy is None:
            return 0.0, False
        return (
            max(0.0, player.estimated_position() / 1_000_000.0),
            player.is_playing(),
        )

    # ------------------------------------------------------------- lifecycle
    def start(self) -> None:
        if self._started or self._destroyed:
            return
        self._started = True
        self._bus = session_bus()
        if self._bus is None:
            return

        try:
            self._name_id = self._bus.signal_subscribe(
                "org.freedesktop.DBus",
                "org.freedesktop.DBus",
                "NameOwnerChanged",
                "/org/freedesktop/DBus",
                None,
                Gio.DBusSignalFlags.NONE,
                self._on_name_owner_changed,
            )
        except Exception:
            self._name_id = 0

        self._list_names()
        self._timer = GLib.timeout_add(250, self._tick)

    def stop(self) -> None:
        self._destroyed = True
        self._started = False

        if self._timer:
            GLib.source_remove(self._timer)
            self._timer = 0
        if self._name_id and self._bus is not None:
            try:
                self._bus.signal_unsubscribe(self._name_id)
            except Exception:
                pass
            self._name_id = 0

        for player in self._players.values():
            self._disconnect(player)
        self._players.clear()
        self._active = None
        self._current_key = ""
        self._current_track = None
        self._tracks_by_owner = {}
        self._tracks_sig = ""
        self._bus = None

    def _disconnect(self, player: _Player) -> None:
        if player.proxy is None:
            return
        for signal_id in (player.props_id, player.signal_id):
            if signal_id:
                try:
                    player.proxy.disconnect(signal_id)
                except Exception:
                    pass
        player.props_id = 0
        player.signal_id = 0

    # ---------------------------------------------------------------- players
    def _list_names(self) -> None:
        if self._bus is None:
            return
        try:
            self._bus.call(
                "org.freedesktop.DBus",
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus",
                "ListNames",
                None,
                None,
                Gio.DBusCallFlags.NONE,
                1500,
                None,
                self._on_names,
            )
        except Exception:
            pass

    def _on_names(self, bus: Gio.DBusConnection, result: Gio.AsyncResult) -> None:
        if self._destroyed:
            return
        try:
            value = _unpack(bus.call_finish(result))
            names = value[0] if isinstance(value, (tuple, list)) and value else []
        except Exception:
            return
        for name in names or []:
            if not isinstance(name, str) or not name.startswith(f"{BUS_PREFIX}."):
                continue
            if name in EXCLUDED_PLAYERS or "playerctld" in name:
                continue
            self._add_player(name)

    def _on_name_owner_changed(
        self,
        _connection: Gio.DBusConnection,
        _sender: str,
        _path: str,
        _interface: str,
        _signal: str,
        params: GLib.Variant,
    ) -> None:
        if self._destroyed:
            return
        value = _unpack(params, ("", "", ""))
        if not isinstance(value, (tuple, list)) or len(value) < 3:
            return
        name, _old_owner, new_owner = value[0], value[1], value[2]
        if not isinstance(name, str) or not name.startswith(f"{BUS_PREFIX}."):
            return
        if name in EXCLUDED_PLAYERS or "playerctld" in name:
            return
        if new_owner:
            self._add_player(name)
        else:
            self._remove_player(name)

    def _add_player(self, owner: str) -> None:
        if self._destroyed or self._bus is None or owner in self._players:
            return
        if owner in EXCLUDED_PLAYERS or "playerctld" in owner:
            return

        player = _Player(owner)
        self._players[owner] = player
        try:
            Gio.DBusProxy.new(
                self._bus,
                Gio.DBusProxyFlags.NONE,
                None,
                owner,
                OBJECT_PATH,
                PLAYER_IFACE,
                None,
                self._on_proxy_ready,
                owner,
            )
        except Exception:
            self._players.pop(owner, None)

    def _on_proxy_ready(
        self,
        _source: Gio.DBusProxy,
        result: Gio.AsyncResult,
        owner: str,
    ) -> None:
        if self._destroyed or owner not in self._players:
            return
        player = self._players[owner]
        try:
            proxy = Gio.DBusProxy.new_finish(result)
        except Exception:
            self._players.pop(owner, None)
            return

        player.proxy = proxy
        player.status = player.playback_status()
        player.track_key = _track_key(player.metadata())
        player.last_change = time.monotonic()

        try:
            player.props_id = proxy.connect(
                "g-properties-changed", self._on_properties_changed, player
            )
            player.signal_id = proxy.connect(
                "g-signal", self._on_player_signal, player
            )
        except Exception:
            pass

        self._refresh(force=True)

    def _remove_player(self, owner: str) -> None:
        player = self._players.pop(owner, None)
        if player is None:
            return
        self._disconnect(player)
        if self._active is player:
            self._active = None
        self._refresh(force=True)

    # ---------------------------------------------------------------- refresh
    def _visible_players(self) -> list[_Player]:
        return [
            player
            for player in self._players.values()
            if player.proxy is not None and player.metadata() is not None
        ]

    def _choose_active(self, players: list[_Player]) -> _Player | None:
        if not players:
            return None

        current = self._active
        any_playing = any(player.is_playing() for player in players)
        if current in players and (current.is_playing() or not any_playing):
            return current

        pool = (
            [player for player in players if player.is_playing()]
            if any_playing
            else players
        )
        return max(pool, key=lambda player: player.last_change) if pool else None

    def _update_tracks(self, players: list[_Player]) -> None:
        """Bangun snapshot semua pemutar dan kabari kalau isinya berubah."""
        tracks: dict[str, Track] = {}
        for player in players:
            metadata = player.metadata()
            if metadata is None:
                continue
            status = player.playback_status()
            tracks[player.owner] = _make_track(
                player.owner, metadata, status == "Playing", status
            )
        self._tracks_by_owner = tracks
        signature = "\n".join(
            f"{owner}\x1f{track.key}\x1f{int(track.playing)}"
            f"\x1f{track.status}\x1f{track.source}"
            for owner, track in sorted(tracks.items())
        )
        if signature == self._tracks_sig:
            return
        self._tracks_sig = signature
        if self._on_players is not None:
            try:
                self._on_players(list(tracks.values()))
            except Exception:
                pass

    def _refresh(self, force: bool = False) -> None:
        if self._destroyed:
            return
        players = self._visible_players()
        active = self._choose_active(players)
        self._active = active
        self._update_tracks(players)

        if active is None:
            if force or self._current_track is not None:
                self._current_key = ""
                self._current_track = None
                self._on_track(None)
            return

        metadata = active.metadata()
        key = _track_key(metadata)
        playing = active.is_playing()
        identity = f"{key}|{int(playing)}"
        if force or identity != self._current_key:
            self._current_key = identity
            if metadata is not None:
                self._current_track = _make_track(
                    active.owner, metadata, playing, active.playback_status()
                )
                self._on_track(self._current_track)
            else:
                self._current_track = None
                self._on_track(None)

    # ------------------------------------------------------------- properties
    def _on_properties_changed(
        self,
        _proxy: Gio.DBusProxy,
        changed: GLib.Variant,
        invalidated: list[str],
        player: _Player,
    ) -> None:
        if self._destroyed:
            return

        keys: set[str] = set()
        props = _unpack(changed, {})
        if isinstance(props, dict):
            keys.update(str(key) for key in props.keys())
        if invalidated:
            keys.update(str(key) for key in invalidated)

        if "Metadata" in keys:
            metadata = player.metadata()
            key = _track_key(metadata)
            if key != player.track_key:
                player.track_key = key
                player.last_change = time.monotonic()
                player.position_us = 0
                player.position_at = GLib.get_monotonic_time()
                player.position_token += 1
            self._refresh(force=True)

        if "PlaybackStatus" in keys:
            status = player.playback_status()
            was_playing = player.status == "Playing"
            now = GLib.get_monotonic_time()
            if was_playing and status != "Playing":
                player.position_us = max(
                    0.0, player.position_us + (now - player.position_at)
                )
            player.position_at = now
            player.position_token += 1
            player.status = status
            if status == "Playing" and not was_playing:
                player.last_change = time.monotonic()
            self._refresh(force=True)

        if {"CanSeek", "CanGoNext", "CanGoPrevious"} & keys:
            self._refresh()

    def _on_player_signal(
        self,
        _proxy: Gio.DBusProxy,
        _sender: str,
        signal: str,
        params: GLib.Variant,
        player: _Player,
    ) -> None:
        if self._destroyed or signal != "Seeked":
            return
        value = _unpack(params, (0,))
        position = _as_number(value)
        player.position_us = max(0.0, position)
        player.position_at = GLib.get_monotonic_time()
        player.position_token += 1

    # ------------------------------------------------------------------- seek
    def seek(self, seconds: float, key: str = "") -> bool:
        """Lompat ke detik tertentu pada pemutar yang sedang aktif.

        ``SetPosition`` dipakai kalau pemutar memberi ``mpris:trackid`` yang
        sah; kalau tidak, ``Seek`` relatif dihitung dari posisi perkiraan.
        Setelah berhasil, posisi perkiraan langsung digeser dan token poll
        dinaikkan, supaya jawaban ``Position`` yang masih di jalan tidak
        mengembalikan lirik/island ke posisi lama.

        ``key`` (opsional) adalah kunci lagu yang dimaksud. Kalau pemutar aktif
        sudah berganti ke media lain — biasa terjadi di browser, satu proses
        untuk semua tab — seek ditolak supaya lirik lagu lama tidak melompat di
        video yang sedang diputar.
        """
        if self._destroyed:
            return False
        player = self._active
        if player is None or player.proxy is None:
            return False

        if key and _track_key(player.metadata()) != key:
            return False

        can_seek = player.cached("CanSeek", True)
        if can_seek is not None and not bool(can_seek):
            return False

        try:
            target_us = int(max(0.0, float(seconds)) * 1_000_000)
        except (TypeError, ValueError):
            return False

        metadata = player.metadata() or {}
        length_us = int(metadata.get("length_us") or 0)
        if length_us > 0:
            # Sebagian pemutar menolak posisi tepat di ujung lagu.
            target_us = min(target_us, max(0, length_us - 1_000_000))

        track_id = str(metadata.get("track_id") or "")
        done = False
        if track_id and not track_id.endswith("/NoTrack"):
            done = self._call_player(
                player,
                "SetPosition",
                GLib.Variant("(ox)", (track_id, target_us)),
            )
        if not done:
            offset_us = target_us - int(player.estimated_position())
            done = self._call_player(
                player, "Seek", GLib.Variant("(x)", (offset_us,))
            )
        if not done:
            return False

        player.position_us = float(target_us)
        player.position_at = GLib.get_monotonic_time()
        player.position_token += 1
        return True

    def _call_player(
        self, player: _Player, method: str, params: GLib.Variant
    ) -> bool:
        """Panggil metode pemutar tanpa pernah melempar ke pemanggil.

        ``Gio.DBusProxy`` sudah terikat ke ``org.mpris.MediaPlayer2.Player``,
        jadi argumen pertama adalah nama metode — bukan nama interface.
        """
        try:
            player.proxy.call_sync(
                method,
                params,
                Gio.DBusCallFlags.NONE,
                SEEK_TIMEOUT_MS,
                None,
            )
            return True
        except (GLib.Error, TypeError, ValueError):
            return False

    # --------------------------------------------------------------- position
    def _tick(self) -> bool:
        self._timer = 0
        if self._destroyed or not self._started:
            return GLib.SOURCE_REMOVE

        for player in list(self._players.values()):
            if player.proxy is None:
                continue
            playing = player.is_playing()
            if playing:
                self._poll_position(player)
            if self._on_player_position is not None:
                try:
                    self._on_player_position(
                        player.owner,
                        max(0.0, player.estimated_position() / 1_000_000.0),
                        playing,
                    )
                except Exception:
                    pass

        active = self._active
        if active is not None and active.proxy is not None:
            if active.is_playing():
                self._poll_position(active)
            self._on_position(active.estimated_position() / 1_000_000.0,
                              active.is_playing())

        self._timer = GLib.timeout_add(250, self._tick)
        return GLib.SOURCE_REMOVE

    def _poll_position(self, player: _Player) -> None:
        if player.position_pending or player.proxy is None:
            return
        now = time.monotonic()
        if now - player.last_poll < 1.0:
            return
        player.last_poll = now
        player.position_pending = True
        token = player.position_token
        try:
            player.proxy.call(
                "org.freedesktop.DBus.Properties.Get",
                GLib.Variant("(ss)", (PLAYER_IFACE, "Position")),
                Gio.DBusCallFlags.NONE,
                800,
                None,
                self._on_position_reply,
                (player, token),
            )
        except Exception:
            player.position_pending = False

    def _on_position_reply(
        self,
        proxy: Gio.DBusProxy,
        result: Gio.AsyncResult,
        data: tuple[_Player, int],
    ) -> None:
        player, token = data
        player.position_pending = False
        if self._destroyed:
            return
        try:
            value = _unpack(proxy.call_finish(result))
            position = _as_number(value)
        except Exception:
            return
        if player.position_token == token:
            player.position_us = max(0.0, position)
            player.position_at = GLib.get_monotonic_time()
