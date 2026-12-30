// SPDX-License-Identifier: MIT
//
// "Dynamic island" untuk semua pemutar MPRIS yang sedang aktif.
//
// Kenapa di ekstensi GNOME, bukan di aplikasi GTK?
//  - Di Wayland aplikasi biasa tidak bisa menaruh jendela di atas semua
//    jendela (butuh gtk4-layer-shell yang tidak selalu tersedia), dan
//  - mendeteksi pointer berhenti di tepi atas layar jauh lebih andal dari
//    dalam shell, termasuk saat ada jendela fullscreen.
//
// Semua data media diambil dari D-Bus standar org.mpris.MediaPlayer2, jadi
// Spotify, VLC, mpv, Firefox, Chromium/YouTube, dan YouTube Music langsung
// ikut tanpa integrasi khusus.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {buildTabs, pidFromBusName, resolveTab} from './tabs.js';
import {parseBluetoothDevices} from './bluetooth.js';

const BUS_PREFIX = 'org.mpris.MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const ROOT_IFACE = 'org.mpris.MediaPlayer2';
const OBJECT_PATH = '/org/mpris/MediaPlayer2';

const APP_ID = 'io.github.powertools.App';
const DISCORD_PATH = '/io/github/powertools/App/Discord';
const DISCORD_IFACE = 'io.github.powertools.App.Discord';
const DISCORD_POLL_MS = 1000;
const LYRICS_PATH = '/io/github/powertools/App/Lyrics';
const LYRICS_IFACE = 'io.github.powertools.App.Lyrics';
const LYRICS_POLL_MS = 450;
const ISLAND_LYRICS_WIDTH = 500;
const ISLAND_COMPACT_MAX = 760;
const MEDIA_COL_WIDTH = 240;
const COVER_SIZE = 90;
const BLUETOOTH_POLL_MS = 5000;

// playerctld adalah proksi yang meneruskan pemutar lain; kalau ikut dibaca
// setiap lagu akan muncul dua kali.
const EXCLUDED_PLAYERS = new Set(['org.mpris.MediaPlayer2.playerctld']);

const TICK_MS = 150;
const POSITION_POLL_MS = 500;
//: Seberapa sering daftar jendela dibaca ulang saat island tampil. Jendela
//: tidak punya sinyal seperti MPRIS, jadi aplikasi web yang baru dibuka hanya
//: ketahuan lewat pemeriksaan berkala.
const WINDOW_SCAN_MS = 2000;
const HIDE_GRACE_MS = 700;
const EQ_FRAME_MS = 16;
const EQ_FETCH_MS = 45;
const TRACK_SWAP_DELAY_MS = 400;
const TRACK_PENDING_TIMEOUT_MS = 6500;
const TRACK_LOADING_TICK_MS = 220;
const MAX_ART_BYTES = 6 * 1024 * 1024;
const ART_MAX_AGE_DAYS = 30;

const ISLAND_EXPANDED_PAD_X = 58;
const ISLAND_WIDTH = MEDIA_COL_WIDTH + ISLAND_EXPANDED_PAD_X;
const DETACHED_MEDIA_WIDTH = 320;
const ISLAND_DETACHED_WIDTH = ISLAND_EXPANDED_PAD_X +
    DETACHED_MEDIA_WIDTH;
const ISLAND_COMPACT_PAD_X = 46;
const ISLAND_COMPACT_MIN = 190;
const ISLAND_MIN_WIDTH = 260;
const ISLAND_MARGIN_TOP = 0;
const HOT_HALF_WIDTH = 170;
const HOT_MIN_HEIGHT = 6;
// Kalau panel GNOME tidak di atas (mis. Zorin memindahkannya ke bawah),
// island menempel langsung ke tepi atas layar. Zona hover diambil dari
// tinggi panel; kalau panel di bawah, pakai pita tetap di tepi atas.
const HOT_TOP_STRIP = 36;
const HOVER_POLL_MS = 100;
const HOVER_MOVE_TOLERANCE = 6;

const DEBUG = GLib.getenv('POWERTOOLS_MEDIA_DEBUG') === '1';

function debug(...args) {
    if (DEBUG)
        console.log('[powertools-media]', ...args);
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function nowMs() {
    return GLib.get_monotonic_time() / 1000;
}

function unpack(variant, fallback = null) {
    if (variant === null || variant === undefined)
        return fallback;
    try {
        if (typeof variant.recursiveUnpack === 'function')
            return variant.recursiveUnpack();
        if (typeof variant.deepUnpack === 'function')
            return variant.deepUnpack();
        return variant;
    } catch (e) {
        return fallback;
    }
}

function asNumber(value) {
    if (typeof value === 'number')
        return Number.isFinite(value) ? value : 0;
    if (typeof value === 'bigint')
        return Number(value);
    if (value && typeof value.deepUnpack === 'function')
        return asNumber(unpack(value, 0));
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
}

function formatTime(microseconds) {
    const total = Math.max(0, Math.floor(asNumber(microseconds) / 1_000_000));
    const seconds = total % 60;
    const minutes = Math.floor(total / 60) % 60;
    const hours = Math.floor(total / 3600);
    if (hours > 0) {
        return `${hours}:${String(minutes).padStart(2, '0')}:` +
            String(seconds).padStart(2, '0');
    }
    return `${Math.floor(total / 60)}:${String(seconds).padStart(2, '0')}`;
}

function prettyBusName(busName) {
    let name = busName.startsWith(`${BUS_PREFIX}.`)
        ? busName.slice(BUS_PREFIX.length + 1)
        : busName;
    name = name.replace(/\.instance\d+$/i, '');
    name = name.replace(/[._-]+/g, ' ').trim();
    if (!name)
        return 'Media';
    return name.charAt(0).toUpperCase() + name.slice(1);
}

function readMetadata(proxy) {
    if (!proxy)
        return null;

    let data = null;
    try {
        data = unpack(proxy.get_cached_property('Metadata'), null);
    } catch (e) {
        data = null;
    }
    if (!data || typeof data !== 'object')
        return null;

    const title = String(data['xesam:title'] ?? '').trim();
    let artist = data['xesam:artist'] ?? data['xesam:albumArtist'] ?? '';
    if (Array.isArray(artist))
        artist = artist.filter(Boolean).join(', ');
    artist = String(artist ?? '').trim();

    return {
        title,
        artist,
        album: String(data['xesam:album'] ?? '').trim(),
        artUrl: String(data['mpris:artUrl'] ?? '').trim(),
        length: Math.max(0, asNumber(data['mpris:length'])),
        trackId: String(data['mpris:trackid'] ?? ''),
    };
}

function trackKey(metadata) {
    if (!metadata)
        return '';
    const id = metadata.trackId &&
        metadata.trackId !== '/org/mpris/MediaPlayer2/TrackList/NoTrack'
        ? metadata.trackId
        : '';
    return [id, metadata.title, metadata.artist, metadata.length].join('|');
}

function makeBox(vertical, styleClass = null, params = {}) {
    const layout = new Clutter.BoxLayout({
        orientation: vertical
            ? Clutter.Orientation.VERTICAL
            : Clutter.Orientation.HORIZONTAL,
    });
    return new St.Widget({
        layout_manager: layout,
        style_class: styleClass,
        ...params,
    });
}

class Player {
    constructor(owner) {
        this.owner = owner;
        this.proxy = null;
        this.root = null;
        this.identity = '';
        this.desktopEntry = '';
        this.initialized = false;
        this.propsChangedId = 0;
        this.signalId = 0;
        this.lastStatus = 'Stopped';
        this.lastChangeAt = 0;
        this.trackKey = '';
        this.positionUs = 0;
        this.positionAt = GLib.get_monotonic_time();
        this.positionPending = false;
        this.positionToken = 0;
    }

    cached(name, fallback) {
        try {
            return unpack(this.proxy?.get_cached_property(name), fallback);
        } catch (e) {
            return fallback;
        }
    }

    metadata() {
        return readMetadata(this.proxy);
    }

    playbackStatus() {
        return this.cached('PlaybackStatus', 'Stopped');
    }

    isPlaying() {
        return this.playbackStatus() === 'Playing';
    }

    canSeek() {
        return this.cached('CanSeek', false) === true;
    }

    canGoNext() {
        return this.cached('CanGoNext', false) === true;
    }

    canGoPrevious() {
        return this.cached('CanGoPrevious', false) === true;
    }

    displayName() {
        const identity = this.identity.trim();
        return identity || prettyBusName(this.owner);
    }

    estimatedPosition() {
        let position = Math.max(0, asNumber(this.positionUs));
        if (this.isPlaying())
            position += GLib.get_monotonic_time() - this.positionAt;
        return position;
    }
}

export class MediaIsland {
    constructor(settings, dir) {
        this._settings = settings;
        this._dir = dir;
        this._destroyed = false;
        this._players = new Map();
        this._active = null;

        this._shown = false;
        this._expanded = false;
        this._autoHideAt = 0;
        this._leftAt = 0;
        this._lastPositionPoll = 0;
        this._widthAnimId = 0;
        this._transitioning = false;
        this._transitionGen = 0;
        this._suppressSync = false;
        this._compactCollapsed = false;
        this._compactResizing = false;
        this._compactTuck = 0;
        this._compactTuckAnimId = 0;
        this._hoverBlockUntilLeave = false;
        this._pinned = false;
        this._lyricSignature = '';
        this._timeCountdown = false;
        this._trackHoldUntil = 0;
        this._trackPending = null;
        this._trackDelayTimer = 0;
        this._trackLoadingTimer = 0;
        this._trackLoadingPhase = 0;
        this._eqTimer = 0;
        this._eqBands = null;
        this._eqDisplayBands = new Array(8).fill(0);
        this._eqLastFrame = 0;
        this._eqLastFetch = 0;
        this._eqRequestPending = false;
        this._btDevices = [];
        this._btSignature = '';
        this._btFetchPending = false;
        this._btLastFetch = 0;

        this._hoverWatch = 0;
        this._hoverStart = 0;
        this._hoverX = -1;
        this._hoverY = -1;
        this._uiTimer = 0;
        this._pruneId = 0;
        this._geoKey = '';

        this._dragging = false;
        this._seekHover = false;
        this._seekFraction = 0;

        this._artUrl = '';
        this._artTrackKey = '';
        this._artAppliedStat = '';
        this._artToken = 0;
        this._soup = null;

        //: Tab yang tampil sekarang (pemutar MPRIS + jendela browser).
        this._tabs = [];
        this._activeTab = null;
        //: Tab yang diklik pengguna. Selama tabnya masih ada, island tidak
        //: berpindah sendiri walau tab lain mulai berbunyi.
        this._selectedKey = '';
        this._lastTabsAt = 0;
        this._tabsSignature = '';
        //: Kelas jendela → nama aplikasi web, dibaca sekali per kelas.
        this._appNames = new Map();

        //: Status opt-in Listening to Discord dari service Python.
        this._discordState = null;
        this._discordCandidate = null;
        this._discordSeenId = '';
        this._discordFetchPending = false;
        this._discordFetchAgain = false;
        this._discordLastFetch = 0;

        //: Status lirik dari service Python untuk panel kanan + mode compact.
        this._lyricsState = null;
        this._lyricsFetchPending = false;
        this._lyricsFetchAgain = false;
        this._lyricsLastFetch = 0;
        this._romanizePending = null;

        this._signalIds = [];
        this._settingsIds = [];

        this._artDir = GLib.build_filenamev([
            GLib.get_user_cache_dir(), 'powertools', 'media-art',
        ]);

        this._loadStylesheet();
        this._buildUi();
        this._connectShell();
        this._connectBus();
        this._scheduleArtPrune();
        this._startHoverWatch();

        debug('siap');
    }

    // ------------------------------------------------------------- pengaturan
    get enabled() {
        try {
            return this._settings
                ? this._settings.get_boolean('media-island-enabled')
                : true;
        } catch (e) {
            return true;
        }
    }

    get hoverDelayMs() {
        try {
            return clamp(this._settings.get_int('media-island-hover-delay'),
                0, 10000);
        } catch (e) {
            return 1000;
        }
    }

    get popupMs() {
        try {
            return clamp(this._settings.get_int('media-island-popup-time'),
                0, 30000);
        } catch (e) {
            return 5000;
        }
    }

    _loadStylesheet() {
        try {
            this._stylesheet = this._dir.get_child('stylesheet.css');
            if (!this._stylesheet.query_exists(null))
                return;
            this._theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
            this._theme.load_stylesheet(this._stylesheet);
        } catch (e) {
            this._theme = null;
            this._stylesheet = null;
            logError(e, 'PowerTools: gagal memuat stylesheet media');
        }
    }

    // ------------------------------------------------------------------- UI
    _buildUi() {
        // Wadah transparan; bentuk notch digambar sendiri lewat Cairo agar
        // sudut atas kiri/kanan bisa cekung (concave) seperti MacBook notch.
        this._island = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'pt-media-island',
            reactive: true,
            track_hover: true,
            visible: false,
            opacity: 0,
        });
        this._island.set_pivot_point(0.5, 0);

        this._shapeArea = new St.DrawingArea({
            style_class: 'pt-media-shape',
            x_expand: true,
            y_expand: true,
        });
        this._shapeArea.connect('repaint', area => this._drawIslandShape(area));
        this._island.add_child(this._shapeArea);

        this._contentBox = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'pt-media-content',
            x_expand: true,
            y_expand: true,
        });
        this._island.add_child(this._contentBox);

        this._expandedRow = makeBox(false, 'pt-media-expanded', {
            x_expand: true,
            y_expand: true,
            visible: false,
        });
        this._expandedRow.layout_manager.spacing = 16;
        this._contentBox.add_child(this._expandedRow);

        this._mediaCol = makeBox(true, 'pt-media-col', {
            x_expand: true,
        });
        this._mediaCol.set_width(MEDIA_COL_WIDTH);
        this._mediaColWidthRequested = MEDIA_COL_WIDTH;
        this._expandedRow.add_child(this._mediaCol);

        this._compactBox = makeBox(true, 'pt-media-compact', {
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._compactBox.layout_manager.spacing = 0;
        this._compactLyric = new St.Label({
            style_class: 'pt-media-compact-lyric',
            text: '',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._compactLyric.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._compactLyric.clutter_text.line_wrap = false;
        try {
            this._compactLyric.clutter_text.set_alignment(Pango.Alignment.CENTER);
        } catch (e) {
            // Versi Pango lama.
        }
        this._compactBox.add_child(this._compactLyric);

        this._compactUpButton = new St.Button({
            style_class: 'pt-media-compact-toggle',
            can_focus: false,
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                gicon: new Gio.FileIcon({
                    file: this._dir.get_child('chevron-up.svg'),
                }),
                icon_size: 12,
            }),
        });
        this._compactUpButton.connect('clicked',
            () => this._collapseToHandle());
        this._compactBox.add_child(this._compactUpButton);

        this._compactDownButton = new St.Button({
            style_class: 'pt-media-compact-toggle',
            can_focus: false,
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                gicon: new Gio.FileIcon({
                    file: this._dir.get_child('chevron-down.svg'),
                }),
                icon_size: 12,
            }),
        });
        this._compactDownButton.connect('clicked',
            () => this._restoreCompactLyric());
        this._compactBox.add_child(this._compactDownButton);
        this._contentBox.add_child(this._compactBox);

        // Tab ada di atas: satu tab per pemutar MPRIS, ditambah tab jendela
        // browser (aplikasi web) yang tidak diekspos MPRIS.
        this._tabBar = makeBox(true, 'pt-media-tabs', {
            visible: false,
            x_expand: true,
        });
        this._tabBar.layout_manager.spacing = 6;
        this._mediaCol.add_child(this._tabBar);

        // Area pemutar: cover besar di kiri, info media 4 baris di kanan.
        const playerArea = makeBox(false, 'pt-media-player', {
            x_expand: true,
        });
        playerArea.layout_manager.spacing = 10;

        this._cover = new St.Bin({
            style_class: 'pt-media-cover',
            width: COVER_SIZE,
            height: COVER_SIZE,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.START,
        });
        this._coverIcon = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: 36,
            style_class: 'pt-media-cover-icon',
        });
        this._cover.set_child(this._coverIcon);
        playerArea.add_child(this._cover);

        const info = makeBox(true, 'pt-media-info', {
            x_expand: true,
            y_align: Clutter.ActorAlign.FILL,
        });
        info.layout_manager.spacing = 4;

        this._title = new St.Label({
            style_class: 'pt-media-title',
            text: '',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._title.clutter_text.line_wrap = false;
        info.add_child(this._title);

        this._artist = new St.Label({
            style_class: 'pt-media-sub',
            text: '',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._artist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._artist.clutter_text.line_wrap = false;
        info.add_child(this._artist);

        const controls = makeBox(false, 'pt-media-controls', {
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        controls.layout_manager.spacing = 4;

        this._prevIcon = new St.Icon({
            icon_name: 'media-skip-backward-symbolic',
            icon_size: 16,
        });
        this._prev = this._makeButton('pt-media-button', this._prevIcon,
            () => this._previous());
        controls.add_child(this._prev);

        this._playIcon = new St.Icon({
            icon_name: 'media-playback-start-symbolic',
            icon_size: 16,
        });
        this._play = this._makeButton('pt-media-play', this._playIcon,
            () => this._togglePlay());
        controls.add_child(this._play);

        this._nextIcon = new St.Icon({
            icon_name: 'media-skip-forward-symbolic',
            icon_size: 16,
        });
        this._next = this._makeButton('pt-media-button', this._nextIcon,
            () => this._nextTrack());
        controls.add_child(this._next);
        info.add_child(controls);

        const progressRow = makeBox(false, 'pt-media-progress', {
            x_expand: true,
        });
        progressRow.layout_manager.spacing = 5;

        this._seek = new St.DrawingArea({
            style_class: 'pt-media-seek',
            reactive: true,
            track_hover: true,
            x_expand: true,
            height: 16,
        });
        this._seek.connect('repaint', area => this._drawSeek(area));
        this._seek.connect('enter-event', () => {
            this._seekHover = true;
            this._seek.queue_repaint();
            return Clutter.EVENT_PROPAGATE;
        });
        this._seek.connect('leave-event', () => {
            this._seekHover = false;
            this._seek.queue_repaint();
            return Clutter.EVENT_PROPAGATE;
        });
        this._seek.connect('button-press-event', (_area, event) => {
            if (!this._canSeek())
                return Clutter.EVENT_STOP;
            this._dragging = true;
            this._seekFromEvent(event);
            return Clutter.EVENT_STOP;
        });
        this._seek.connect('motion-event', (_area, event) => {
            if (!this._dragging)
                return Clutter.EVENT_PROPAGATE;
            this._seekFromEvent(event);
            return Clutter.EVENT_STOP;
        });
        this._seek.connect('button-release-event', (_area, event) => {
            if (!this._dragging)
                return Clutter.EVENT_PROPAGATE;
            this._seekFromEvent(event);
            this._dragging = false;
            this._commitSeek(this._seekFraction);
            return Clutter.EVENT_STOP;
        });
        progressRow.add_child(this._seek);

        this._time = new St.Label({
            style_class: 'pt-media-time',
            text: '0:00',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._timeButton = new St.Button({
            style_class: 'pt-media-time-btn',
            can_focus: false,
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: this._time,
        });
        this._timeButton.connect('clicked', () => this._toggleTimeMode());
        progressRow.add_child(this._timeButton);
        info.add_child(progressRow);
        this._progressRow = progressRow;

        playerArea.add_child(info);
        this._mediaCol.add_child(playerArea);

        // Baris tombol/gauge di atas media player.
        this._discordRow = makeBox(false, 'pt-media-discord-row', {
            visible: false,
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
        });
        this._discordRow.layout_manager.spacing = 6;

        this._pinIcon = new St.Icon({
            icon_name: 'view-pin-symbolic',
            icon_size: 12,
        });
        this._pinButton = this._makeButton(
            'pt-media-pin', this._pinIcon, () => this._togglePinned());
        this._discordRow.add_child(this._pinButton);

        this._discordIconOff = new Gio.FileIcon({
            file: this._dir.get_child('discord-off.svg'),
        });
        this._discordIconOn = new Gio.FileIcon({
            file: this._dir.get_child('discord-on.svg'),
        });
        this._discordIcon = new St.Icon({
            gicon: this._discordIconOff,
            icon_size: 12,
            style_class: 'pt-media-discord-icon',
        });
        this._discordButton = new St.Button({
            style_class: 'pt-media-discord',
            can_focus: false,
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: this._discordIcon,
        });
        this._discordButton.connect('clicked', () => this._toggleDiscord());
        this._discordRow.add_child(this._discordButton);

        this._btRowsBox = makeBox(false, 'pt-media-bt-badges', {
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._btRowsBox.layout_manager.spacing = 6;
        this._discordRow.add_child(this._btRowsBox);
        this._mediaCol.insert_child_at_index(this._discordRow, 1);

        // Panel lirik di kanan pemutar: teks di atas, footer EQ + sumber di bawah.
        this._lyricsPanel = makeBox(true, 'pt-media-lyrics', {
            visible: false,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.FILL,
        });
        this._lyricsPanel.layout_manager.spacing = 0;
        this._lyricsPanel.set_width(ISLAND_LYRICS_WIDTH);

        const lyricsText = makeBox(true, 'pt-media-lyrics-text', {
            x_expand: true,
            y_align: Clutter.ActorAlign.START,
        });
        lyricsText.layout_manager.spacing = 3;
        this._lyricPrev = new St.Label({
            style_class: 'pt-media-lyric-prev',
            text: ' ',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._lyricPrev.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._lyricPrev.clutter_text.line_wrap = false;
        lyricsText.add_child(this._lyricPrev);
        this._lyricCurrent = new St.Label({
            style_class: 'pt-media-lyric-current',
            text: '',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._lyricCurrent.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._lyricCurrent.clutter_text.line_wrap = false;
        lyricsText.add_child(this._lyricCurrent);
        this._lyricNext = new St.Label({
            style_class: 'pt-media-lyric-next',
            text: ' ',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._lyricNext.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._lyricNext.clutter_text.line_wrap = false;
        lyricsText.add_child(this._lyricNext);
        this._lyricsPanel.add_child(lyricsText);
        this._lyricsPanel.add_child(new St.Widget({y_expand: true}));

        const lyricsFooter = makeBox(false, 'pt-media-lyrics-footer', {
            x_expand: true,
        });
        lyricsFooter.layout_manager.spacing = 8;
        this._eqArea = new St.DrawingArea({
            style_class: 'pt-media-eq',
            width: 46,
            height: 16,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._eqArea.connect('repaint', area => this._drawEq(area));

        this._romanizeLabel = new St.Label({
            style_class: 'pt-media-romanize-label',
            text: 'ㅈ -> J',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._romanizeButton = new St.Button({
            style_class: 'pt-media-romanize',
            can_focus: false,
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
            child: this._romanizeLabel,
        });
        this._romanizeButton.connect('clicked', () => this._toggleRomanize());

        this._lyricsOpenIcon = new St.Icon({
            icon_name: 'window-new-symbolic',
            icon_size: 14,
        });
        this._lyricsOpenButton = this._makeButton(
            'pt-media-lyric-open', this._lyricsOpenIcon,
            () => this._openLyricsWindow());

        this._lyricsSource = new St.Label({
            style_class: 'pt-media-lyric-source',
            text: '',
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._lyricsSource.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._lyricsSource.clutter_text.line_wrap = false;
        try {
            this._lyricsSource.clutter_text.set_alignment(
                Pango.Alignment.LEFT);
        } catch (e) {
            // Versi Pango lama.
        }
        this._lyricsSource.set_width(200);

        // Urutan footer: visualizer, sumber lirik, spacer, switch romaji,
        // lalu tombol detach/jendela lirik sebagai elemen paling akhir.
        lyricsFooter.add_child(this._eqArea);
        lyricsFooter.add_child(this._lyricsSource);
        lyricsFooter.add_child(new St.Widget({x_expand: true}));
        lyricsFooter.add_child(this._romanizeButton);
        lyricsFooter.add_child(this._lyricsOpenButton);
        this._lyricsPanel.add_child(lyricsFooter);
        this._expandedRow.add_child(this._lyricsPanel);

        try {
            this._island.connect('notify::height', () => {
                if (this._shapeArea)
                    this._shapeArea.queue_repaint();
            });
            this._island.connect('notify::width', () => {
                if (this._shapeArea)
                    this._shapeArea.queue_repaint();
            });
        } catch (e) {
            // Sinyal ukuran tidak tersedia di versi lama; repaint manual.
        }

        Main.layoutManager.addChrome(this._island, {
            affectsInputRegion: true,
            // Island harus tetap terlihat di atas video/fullscreen.
            trackFullscreen: false,
        });
        this._positionIsland();
    }

    _islandFillet(width, height) {
        return Math.max(0, Math.min(12, width / 8, height / 3));
    }

    _drawIslandShape(area) {
        const cr = area.get_context();
        const width = area.width;
        const height = area.height;
        if (width <= 0 || height <= 0)
            return;

        // Badan island lebih sempit dari tepi atas. Sudut bawah membulat
        // convex; sudut atas membentuk fillet cekung yang melengkung keluar
        // dari badan seperti telinga (inverted border-radius) sampai menyatu
        // dengan tepi atas.
        const fillet = this._islandFillet(width, height);
        const tuck = fillet * clamp(this._compactTuck || 0, 0, 1);
        if (tuck > 0.01) {
            // Saat handle ringkas tersembunyi, potong bagian telinga atas;
            // badan yang tersisa tampil seperti persegi panjang rounded bawah.
            cr.save();
            cr.rectangle(0, tuck, width, Math.max(0, height - tuck));
            cr.clip();
        }
        const bodyLeft = fillet;
        const bodyRight = width - fillet;
        const rBottom = Math.min(
            28, Math.max(0, bodyRight - bodyLeft) / 2, height / 2);
        const k = 0.5523; // aproksimasi kuartal lingkaran dengan cubic Bezier

        cr.newPath();
        cr.moveTo(0, 0);
        cr.lineTo(width, 0);
        // Telinga kanan: tepi atas -> sisi badan kanan.
        cr.curveTo(
            width - k * fillet, 0,
            width - fillet, fillet - k * fillet,
            width - fillet, fillet);
        cr.lineTo(width - fillet, height - rBottom);
        cr.arc(
            width - fillet - rBottom, height - rBottom,
            rBottom, 0, Math.PI / 2);
        cr.lineTo(fillet + rBottom, height);
        cr.arc(
            fillet + rBottom, height - rBottom,
            rBottom, Math.PI / 2, Math.PI);
        cr.lineTo(fillet, fillet);
        // Telinga kiri: sisi badan kiri -> tepi atas.
        cr.curveTo(
            fillet, fillet - k * fillet,
            k * fillet, 0,
            0, 0);
        cr.closePath();

        // Warna solid, tanpa gradasi.
        cr.setSourceRGBA(8 / 255, 8 / 255, 12 / 255, 0.97);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, 0.07);
        cr.setLineWidth(1);
        cr.stroke();
        if (tuck > 0.01)
            cr.restore();
    }

    _makeButton(styleClass, icon, handler) {
        const button = new St.Button({
            style_class: styleClass,
            can_focus: false,
            reactive: true,
            track_hover: true,
            child: icon,
        });
        button.connect('clicked', handler);
        return button;
    }

    // -------------------------------------------------------------- interaksi
    _connectShell() {
        this._signalIds.push([
            Main.layoutManager,
            Main.layoutManager.connect('monitors-changed',
                () => this._positionIsland()),
        ]);

        this._signalIds.push([
            Main.overview,
            Main.overview.connect('showing', () => this._hide()),
        ]);

        this._signalIds.push([
            Main.sessionMode,
            Main.sessionMode.connect('updated', () => {
                if (Main.sessionMode.isLocked)
                    this._hide();
            }),
        ]);

        if (this._settings) {
            this._settingsIds.push(this._settings.connect(
                'changed::media-island-enabled',
                () => this._onSettingsChanged()));
            this._settingsIds.push(this._settings.connect(
                'changed::media-island-hover-delay',
                () => this._cancelHover()));
        }
    }

    _onSettingsChanged() {
        if (!this.enabled) {
            this._cancelHover();
            this._hide();
        }
    }

    // Deteksi hover lewat polling, bukan hanya event motion: pointer yang
    // sudah berhenti di tepi atas (atau event yang tertelan panel) tetap
    // terdeteksi. Biaya 5 kali cek per detik sangat kecil.
    _startHoverWatch() {
        if (this._hoverWatch || this._destroyed)
            return;
        this._hoverWatch = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            HOVER_POLL_MS, () => this._onHoverTick());
    }

    _onHoverTick() {
        this._hoverWatch = 0;
        if (this._destroyed)
            return GLib.SOURCE_REMOVE;

        const now = nowMs();
        if (DEBUG) {
            const [px, py] = global.get_pointer();
            debug('pointer', px, py);
        }
        if (this.enabled) {
            this._fetchLyricsState();
            this._fetchBluetoothState();
        }

        if (this._hoverBlockUntilLeave) {
            const [hx, hy] = global.get_pointer();
            const stillThere = this._inHotZone(hx, hy) ||
                (this._shown && this._pointerInIsland());
            if (!stillThere)
                this._hoverBlockUntilLeave = false;
        }

        // Handle ringkas (chevron-down): telinga atas tersembunyi. Saat
        // dihover, turunkan perlahan sampai lengkungan atas terlihat.
        if (this.enabled && this._shown && !this._expanded &&
            this._compactCollapsed && !this._compactResizing &&
            !Main.sessionMode.isLocked && !Main.overview.visible &&
            !this._hoverBlockUntilLeave) {
            const [cx, cy] = global.get_pointer();
            const over = this._pointerInIsland() || this._inHotZone(cx, cy);
            if (over) {
                if (this._compactTuck > 0.001)
                    this._animateCompactTuck(0, 180);
            } else if (this._compactTuck < 0.999) {
                this._animateCompactTuck(1, 240);
            }
        }

        if (this.enabled && !this._expanded && !this._compactCollapsed &&
            !this._compactResizing && !this._hoverBlockUntilLeave &&
            !Main.sessionMode.isLocked && !Main.overview.visible) {
            const [x, y, mods] = global.get_pointer();
            const dragging = !!(mods & Clutter.ModifierType.BUTTON1_MASK);
            const eligible = this._shown
                ? this._hasVisiblePlayer()
                : this._hasPlaying();
            const overIsland = this._shown && this._pointerInIsland();
            if (!dragging && eligible &&
                (this._inHotZone(x, y) || overIsland)) {
                const moved = this._hoverStart > 0 &&
                    (Math.abs(x - this._hoverX) > HOVER_MOVE_TOLERANCE ||
                     Math.abs(y - this._hoverY) > HOVER_MOVE_TOLERANCE);
                if (this._hoverStart === 0 || moved) {
                    this._hoverStart = now;
                    this._hoverX = x;
                    this._hoverY = y;
                }
                if (now - this._hoverStart >= this.hoverDelayMs) {
                    this._hoverStart = 0;
                    this._hoverX = -1;
                    this._hoverY = -1;
                    console.log('[powertools-media] hover terpenuhi di',
                        Math.round(x), Math.round(y));
                    this._show('hover');
                }
            } else {
                this._hoverStart = 0;
            }
        } else {
            this._hoverStart = 0;
        }

        this._hoverWatch = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            HOVER_POLL_MS, () => this._onHoverTick());
        return GLib.SOURCE_REMOVE;
    }

    _cancelHover() {
        this._hoverStart = 0;
        this._hoverX = -1;
        this._hoverY = -1;
    }

    _panelAtTop() {
        const panel = Main.panel;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!panel || !monitor || !panel.visible || panel.height <= 0)
            return false;
        const [, py] = panel.get_transformed_position();
        if (isNaN(py))
            return true;
        return py <= monitor.y + 2;
    }

    _inHotZone(x, y) {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return false;
        const center = monitor.x + monitor.width / 2;
        const panelHeight = Main.panel?.height ?? 0;
        const height = this._panelAtTop()
            ? Math.max(panelHeight + 4, HOT_MIN_HEIGHT)
            : HOT_TOP_STRIP;
        return y <= monitor.y + height &&
            Math.abs(x - center) <= HOT_HALF_WIDTH;
    }

    _pointerInIsland() {
        if (!this._shown || !this._island)
            return false;
        const [x, y] = global.get_pointer();
        const [ix, iy] = this._island.get_transformed_position();
        return x >= ix && x <= ix + this._island.width &&
            y >= iy && y <= iy + this._island.height;
    }

    _lyricsPanelShouldShow() {
        const state = this._lyricsState;
        return Boolean(
            state?.enabled && !state?.detached &&
            this._activeTab?.kind === 'player'
        );
    }

    _lyricsDetached() {
        const state = this._lyricsState;
        return Boolean(state?.detached || state?.windowVisible);
    }

    _syncMediaColumnWidth() {
        if (!this._mediaCol || this._destroyed)
            return;
        const width = this._lyricsDetached()
            ? DETACHED_MEDIA_WIDTH
            : MEDIA_COL_WIDTH;
        if (this._mediaColWidthRequested === width)
            return;
        this._mediaColWidthRequested = width;
        this._mediaCol.set_width(width);
    }

    _compactLyricText() {
        const state = this._lyricsState;
        if (!state?.enabled || state.detached || !state.hasLyrics)
            return '';
        return String(state.current || '').trim();
    }

    _targetIslandWidth() {
        this._syncMediaColumnWidth();
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return ISLAND_WIDTH;
        const base = Math.round(Math.min(ISLAND_WIDTH,
            Math.max(ISLAND_MIN_WIDTH, monitor.width - 40)));
        if (this._expanded) {
            if (this._lyricsPanelShouldShow()) {
                const wide = ISLAND_EXPANDED_PAD_X + MEDIA_COL_WIDTH +
                    16 + ISLAND_LYRICS_WIDTH;
                return Math.round(Math.min(monitor.width - 64, wide));
            }
            if (this._lyricsDetached()) {
                return Math.round(Math.min(
                    ISLAND_DETACHED_WIDTH,
                    Math.max(ISLAND_MIN_WIDTH, monitor.width - 40)));
            }
            return base;
        }
        if (this._compactCollapsed)
            return Math.round(Math.min(92, monitor.width - 120));
        const text = this._compactLyricText();
        if (!text)
            return base;
        let textWidth = 0;
        try {
            // Ukur lebar teks asli agar pill melebar/menyempit mengikuti
            // panjang baris lirik, bukan sekadar perkiraan jumlah huruf.
            const [, natural] = this._compactLyric.get_preferred_width(-1);
            textWidth = Number(natural) || 0;
        } catch (e) {
            textWidth = 0;
        }
        if (textWidth <= 0)
            textWidth = text.length * 7;
        const desired = Math.max(
            ISLAND_COMPACT_MIN,
            Math.ceil(textWidth) + ISLAND_COMPACT_PAD_X + 20);
        return Math.round(Math.min(ISLAND_COMPACT_MAX,
            monitor.width - 120, desired));
    }

    _positionWithSize(width, height = null) {
        if (!this._island)
            return;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const clamped = Math.round(Math.max(180,
            Math.min(monitor.width - 24, width)));
        if (this._island.width !== clamped)
            this._island.set_width(clamped);
        if (height !== null && height > 0) {
            const fixedHeight = Math.round(height);
            if (this._island.height !== fixedHeight)
                this._island.set_height(fixedHeight);
        }

        const panelHeight = Main.panel?.height ?? 0;
        const panelAtTop = this._panelAtTop();
        const x = monitor.x + Math.round((monitor.width - clamped) / 2);
        // Dynamic island selalu menempel di tepi paling atas layar, termasuk
        // saat panel Zorin/GNOME berada di atas (island tampil di atas panel).
        const y = monitor.y + ISLAND_MARGIN_TOP;
        this._island.set_position(x, y);
        this._applyCompactTuck(false);
        if (this._shapeArea)
            this._shapeArea.queue_repaint();

        const geoKey = `${x},${y},${panelAtTop},${panelHeight}`;
        if (this._geoKey !== geoKey) {
            this._geoKey = geoKey;
            const [ppx, ppy] = Main.panel
                ? Main.panel.get_transformed_position() : [0, 0];
            console.log('[powertools-media] jangkar', x, y,
                'panel', panelAtTop ? 'atas' : 'bawah',
                `(${panelHeight}px @ ${Math.round(ppx)},${Math.round(ppy)})`,
                'layar', monitor.width, 'x', monitor.height);
        }
    }

    _positionWithWidth(width) {
        this._positionWithSize(width, null);
    }

    _applyCompactTuck(repaint = true) {
        if (!this._island || this._destroyed)
            return;
        const tuck = clamp(this._compactTuck || 0, 0, 1);
        const fillet = this._islandFillet(
            this._island.width || 0, this._island.height || 0);
        const offset = fillet * tuck;
        try {
            this._island.set_translation(0, -offset, 0);
            // Konten tetap di tengah bagian yang terlihat setelah telinga atas
            // terpotong, bukan ikut menempel ke atas.
            this._contentBox?.set_translation(0, offset / 2, 0);
        } catch (e) {
            // Abaikan.
        }
        if (repaint && this._shapeArea)
            this._shapeArea.queue_repaint();
    }

    _animateCompactTuck(target, duration = 220) {
        if (!this._island || this._destroyed)
            return;
        if (this._compactTuckAnimId) {
            GLib.source_remove(this._compactTuckAnimId);
            this._compactTuckAnimId = 0;
        }
        const from = clamp(this._compactTuck || 0, 0, 1);
        const to = clamp(target, 0, 1);
        if (Math.abs(from - to) < 0.001 || duration <= 0) {
            this._compactTuck = to;
            this._applyCompactTuck();
            return;
        }
        const start = nowMs();
        const step = () => {
            this._compactTuckAnimId = 0;
            if (this._destroyed || !this._island)
                return GLib.SOURCE_REMOVE;
            const t = clamp((nowMs() - start) / duration, 0, 1);
            const eased = 1 - Math.pow(1 - t, 3);
            this._compactTuck = from + (to - from) * eased;
            this._applyCompactTuck();
            if (t < 1) {
                this._compactTuckAnimId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT, 16, step);
            }
            return GLib.SOURCE_REMOVE;
        };
        this._compactTuckAnimId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, 16, step);
    }

    _preferredHeight(widget) {
        try {
            const [, natural] = widget.get_preferred_height(-1);
            return Math.max(32, Math.ceil(natural));
        } catch (e) {
            return 36;
        }
    }

    _positionIsland() {
        this._positionWithWidth(this._targetIslandWidth());
    }

    _animateIslandGeometry(targetWidth, targetHeight, duration = 380,
                           {overshoot = false, onDone = null} = {}) {
        if (!this._island)
            return;
        if (this._widthAnimId) {
            GLib.source_remove(this._widthAnimId);
            this._widthAnimId = 0;
        }
        const fromW = this._island.width || targetWidth;
        const fromH = targetHeight != null
            ? (this._island.height || targetHeight)
            : null;
        const finish = () => {
            if (this._destroyed || !this._island)
                return;
            if (targetHeight != null) {
                try {
                    this._island.set_height(-1);
                } catch (e) {
                    // Abaikan.
                }
            }
            this._positionWithWidth(targetWidth);
            if (onDone)
                onDone();
        };
        const sameWidth = Math.abs(fromW - targetWidth) < 1;
        const sameHeight = targetHeight == null || fromH == null ||
            Math.abs(fromH - targetHeight) < 1;
        if (!this._shown || duration <= 0 || (sameWidth && sameHeight)) {
            if (targetHeight != null) {
                try {
                    this._island.set_height(Math.round(targetHeight));
                } catch (e) {
                    // Abaikan.
                }
            }
            finish();
            return;
        }
        const start = nowMs();
        const ease = t => {
            if (!overshoot)
                return 1 - Math.pow(1 - t, 4);
            // Sedikit overshoot agar gerakan menyusut/memanjang terasa
            // kenyal seperti cairan, bukan linear kaku.
            const c1 = 1.05;
            const c3 = c1 + 1;
            return 1 + c3 * Math.pow(t - 1, 3) +
                c1 * Math.pow(t - 1, 2);
        };
        const step = () => {
            this._widthAnimId = 0;
            if (this._destroyed || !this._island)
                return GLib.SOURCE_REMOVE;
            const t = clamp((nowMs() - start) / duration, 0, 1);
            const e = ease(t);
            const width = fromW + (targetWidth - fromW) * e;
            if (fromH !== null && targetHeight != null) {
                const height = fromH + (targetHeight - fromH) * e;
                this._positionWithSize(width, height);
            } else {
                this._positionWithWidth(width);
            }
            if (t < 1) {
                this._widthAnimId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT, 16, step);
            } else {
                finish();
            }
            return GLib.SOURCE_REMOVE;
        };
        this._widthAnimId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, 16, step);
    }

    _animateIslandWidth(target, duration = 320) {
        this._animateIslandGeometry(target, null, duration);
    }

    _fetchBluetoothState(force = false) {
        if (this._destroyed || !Gio.DBus.system || this._btFetchPending)
            return;
        const now = nowMs();
        if (!force && now - this._btLastFetch < BLUETOOTH_POLL_MS)
            return;
        this._btFetchPending = true;
        this._btLastFetch = now;
        try {
            Gio.DBus.system.call(
                'org.bluez',
                '/',
                'org.freedesktop.DBus.ObjectManager',
                'GetManagedObjects',
                null,
                null,
                Gio.DBusCallFlags.NONE,
                1500,
                null,
                (bus, result) => {
                    this._btFetchPending = false;
                    if (this._destroyed)
                        return;
                    let devices = [];
                    try {
                        const [objects] = unpack(
                            bus.call_finish(result), [{}]);
                        devices = parseBluetoothDevices(objects);
                    } catch (e) {
                        devices = [];
                    }
                    this._applyBluetoothDevices(devices);
                });
        } catch (e) {
            this._btFetchPending = false;
        }
    }

    _applyBluetoothDevices(devices) {
        const signature = devices
            .map(device =>
                `${device.path}\u0001${device.name}\u0001${device.percent}` +
                `\u0001${device.icon}`)
            .join('\u0002');
        if (signature === this._btSignature)
            return;
        this._btSignature = signature;
        this._btDevices = devices;
        this._renderBluetoothRows();
        this._applyDiscordUi();
        if (this._shown && !this._transitioning)
            this._syncLayout(true);
        else
            this._updateLyricsUi();
    }

    _syncEqTimer() {
        const should = Boolean(
            !this._destroyed && this._shown && this._expanded &&
            this._lyricsPanel?.visible && this._eqArea);
        if (should && !this._eqTimer) {
            this._eqTimer = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, EQ_FRAME_MS, () => this._eqTick());
        } else if (!should && this._eqTimer) {
            GLib.source_remove(this._eqTimer);
            this._eqTimer = 0;
        }
        if (!should) {
            this._eqBands = null;
            this._eqDisplayBands.fill(0);
            this._eqLastFrame = 0;
            this._eqLastFetch = 0;
        }
    }

    _fetchEqBands() {
        if (this._destroyed || this._eqRequestPending || !Gio.DBus.session)
            return;
        this._eqRequestPending = true;
        try {
            Gio.DBus.session.call(
                APP_ID,
                LYRICS_PATH,
                LYRICS_IFACE,
                'GetEqBands',
                null,
                null,
                Gio.DBusCallFlags.NONE,
                350,
                null,
                (bus, result) => {
                    this._eqRequestPending = false;
                    if (this._destroyed)
                        return;
                    let bands = null;
                    try {
                        const [raw] = unpack(bus.call_finish(result), ['']);
                        const parsed = JSON.parse(String(raw || '[]'));
                        if (Array.isArray(parsed) && parsed.length === 8) {
                            bands = parsed.map(value => clamp(
                                Number(value) || 0, 0, 1));
                        }
                    } catch (e) {
                        bands = null;
                    }
                    this._eqBands = bands;
                    if (this._eqArea)
                        this._eqArea.queue_repaint();
                });
        } catch (e) {
            this._eqRequestPending = false;
            this._eqBands = null;
        }
    }

    _stepEqDisplay(now) {
        const dt = this._eqLastFrame
            ? clamp((now - this._eqLastFrame) / 16.6667, 0, 4)
            : 1;
        this._eqLastFrame = now;
        const target = Array.isArray(this._eqBands) &&
            this._eqBands.length === 8 ? this._eqBands : null;
        const playing = Boolean(this._active?.isPlaying());
        for (let index = 0; index < 8; index++) {
            const current = this._eqDisplayBands[index] || 0;
            if (target && playing) {
                const wanted = clamp(target[index], 0, 1);
                // Serang cepat agar tidak terasa telat, lepas lebih lembut
                // supaya gerakan bar tidak kaku/kaget.
                const speed = wanted > current ? 0.42 : 0.14;
                const alpha = 1 - Math.pow(1 - speed, dt);
                this._eqDisplayBands[index] =
                    current + (wanted - current) * alpha;
            } else {
                const alpha = 1 - Math.pow(0.78, dt);
                this._eqDisplayBands[index] = current * (1 - alpha);
            }
        }
    }

    _eqTick() {
        this._eqTimer = 0;
        if (this._destroyed || !this._shown || !this._expanded ||
            !this._lyricsPanel?.visible) {
            return GLib.SOURCE_REMOVE;
        }
        const now = nowMs();
        if (!this._eqLastFetch || now - this._eqLastFetch >= EQ_FETCH_MS) {
            this._eqLastFetch = now;
            this._fetchEqBands();
        }
        this._stepEqDisplay(now);
        if (this._eqArea)
            this._eqArea.queue_repaint();
        this._eqTimer = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, EQ_FRAME_MS, () => this._eqTick());
        return GLib.SOURCE_REMOVE;
    }

    _drawEq(area) {
        const cr = area.get_context();
        const width = area.width;
        const height = area.height;
        if (width <= 0 || height <= 0)
            return;
        const bars = 8;
        const gap = 2;
        const barWidth = Math.max(2, (width - gap * (bars - 1)) / bars);
        const t = nowMs() / 1000;
        const playing = Boolean(this._active?.isPlaying());
        const live = Array.isArray(this._eqBands) &&
            this._eqBands.length === bars;
        for (let index = 0; index < bars; index++) {
            let level = 0.16;
            if (live) {
                // Level hasil interpolasi halus 60fps dari spektrum nyata.
                level = 0.06 +
                    0.94 * clamp(this._eqDisplayBands[index] || 0, 0, 1);
            } else if (playing) {
                // Cadangan kalau penangkap audio tidak tersedia.
                const wave = Math.sin(t * (2.4 + index * 0.55) + index * 1.4);
                level = 0.32 + 0.68 * Math.abs(wave);
            }
            const barHeight = Math.max(2, (height - 1) * level);
            const x = index * (barWidth + gap);
            const y = height - barHeight;
            cr.newPath();
            this._roundedRect(cr, x, y, barWidth, barHeight,
                Math.min(barWidth / 2, 1.5));
            cr.setSourceRGBA(143 / 255, 177 / 255, 255 / 255, 0.88);
            cr.fill();
        }
    }

    _drawBatteryGauge(area, percent) {
        const cr = area.get_context();
        const width = area.width;
        const height = area.height;
        if (width <= 0 || height <= 0)
            return;
        const size = Math.min(width, height);
        const cx = width / 2;
        const cy = height / 2;
        const lineWidth = Math.max(2, size * 0.14);
        const radius = Math.max(2, size / 2 - lineWidth / 2 - 0.5);

        cr.newPath();
        cr.setLineWidth(lineWidth);
        cr.setSourceRGBA(1, 1, 1, 0.16);
        cr.arc(cx, cy, radius, 0, Math.PI * 2);
        cr.stroke();

        const fraction = clamp(Number(percent) / 100, 0, 1);
        if (fraction <= 0)
            return;
        cr.newPath();
        cr.setLineWidth(lineWidth);
        if (percent <= 15)
            cr.setSourceRGBA(1, 0.43, 0.40, 0.96);
        else if (percent <= 30)
            cr.setSourceRGBA(1, 0.70, 0.28, 0.96);
        else
            cr.setSourceRGBA(143 / 255, 177 / 255, 255 / 255, 0.96);
        cr.arc(cx, cy, radius, -Math.PI / 2,
            -Math.PI / 2 + Math.PI * 2 * fraction);
        cr.stroke();
    }

    _renderBluetoothRows() {
        if (!this._btRowsBox)
            return;
        this._btRowsBox.destroy_all_children();
        for (const device of this._btDevices) {
            const badge = makeBox(false, 'pt-media-bt-badge', {
                y_align: Clutter.ActorAlign.CENTER,
            });
            badge.layout_manager.spacing = 5;

            const gauge = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                style_class: 'pt-media-bt-gauge',
                width: 18,
                height: 18,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const area = new St.DrawingArea({
                x_expand: true,
                y_expand: true,
            });
            area.connect('repaint',
                widget => this._drawBatteryGauge(widget, device.percent));
            gauge.add_child(area);
            const icon = new St.Icon({
                icon_name: device.icon || 'bluetooth-active-symbolic',
                fallback_icon_name: 'bluetooth-active-symbolic',
                icon_size: 9,
                style_class: 'pt-media-bt-gauge-icon',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            gauge.add_child(icon);
            badge.add_child(gauge);

            const percent = new St.Label({
                style_class: 'pt-media-bt-pct',
                text: `${device.percent}%`,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.CENTER,
            });
            badge.add_child(percent);
            this._btRowsBox.add_child(badge);
        }
    }

    _applyCompactChildren() {
        if (!this._compactBox)
            return;
        const collapsed = Boolean(this._compactCollapsed);
        if (this._compactLyric)
            this._compactLyric.visible = !collapsed;
        if (this._compactUpButton)
            this._compactUpButton.visible = !collapsed;
        if (this._compactDownButton)
            this._compactDownButton.visible = collapsed;
        if (collapsed)
            this._compactBox.add_style_class_name('pt-media-compact-handle');
        else
            this._compactBox.remove_style_class_name('pt-media-compact-handle');
    }

    _resetLyricLineStyles() {
        for (const label of [
            this._lyricPrev, this._lyricCurrent, this._lyricNext,
        ]) {
            if (!label)
                continue;
            label.remove_all_transitions();
            label.opacity = 255;
            try {
                label.set_translation(0, 0, 0);
            } catch (e) {
                // Abaikan.
            }
        }
    }

    _animateLyricLines() {
        const specs = [
            [this._lyricPrev, 5, 320],
            [this._lyricCurrent, 7, 380],
            [this._lyricNext, 9, 440],
        ];
        for (const [label, dy, duration] of specs) {
            if (!label)
                continue;
            label.remove_all_transitions();
            label.opacity = 0;
            try {
                label.set_translation(0, dy, 0);
            } catch (e) {
                // Abaikan.
            }
            try {
                label.ease({
                    opacity: 255,
                    translation_y: 0,
                    duration,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            } catch (e) {
                label.opacity = 255;
                try {
                    label.set_translation(0, 0, 0);
                } catch (e2) {
                    // Abaikan.
                }
            }
        }
    }

    _syncRomanizeUi() {
        if (!this._romanizeButton || this._destroyed)
            return;
        const state = this._lyricsState;
        const available = Boolean(
            state?.enabled && !state?.detached && state?.hasRomaji);
        const active = this._romanizePending !== null
            ? this._romanizePending
            : Boolean(state?.romanize);
        this._romanizeButton.visible = available;
        this._romanizeButton.reactive = available;
        if (active) {
            this._romanizeButton.add_style_class_name(
                'pt-media-romanize-active');
            this._romanizeLabel?.add_style_class_name(
                'pt-media-romanize-label-active');
        } else {
            this._romanizeButton.remove_style_class_name(
                'pt-media-romanize-active');
            this._romanizeLabel?.remove_style_class_name(
                'pt-media-romanize-label-active');
        }
    }

    _toggleRomanize() {
        const state = this._lyricsState;
        if (!state?.enabled || state.detached || !state.hasRomaji ||
            !Gio.DBus.session)
            return;
        const current = this._romanizePending !== null
            ? this._romanizePending
            : Boolean(state.romanize);
        const enabled = !current;
        this._romanizePending = enabled;
        this._syncRomanizeUi();
        try {
            Gio.DBus.session.call(
                APP_ID,
                LYRICS_PATH,
                LYRICS_IFACE,
                'SetLyricsRomanize',
                new GLib.Variant('(b)', [enabled]),
                null,
                Gio.DBusCallFlags.NONE,
                1200,
                null,
                (bus, result) => {
                    if (this._destroyed)
                        return;
                    try {
                        bus.call_finish(result);
                    } catch (e) {
                        debug('SetLyricsRomanize gagal:', e.message);
                        this._romanizePending = null;
                        this._syncRomanizeUi();
                        return;
                    }
                    this._romanizePending = null;
                    if (this._lyricsState)
                        this._lyricsState = {
                            ...this._lyricsState,
                            romanize: enabled,
                        };
                    this._syncRomanizeUi();
                    this._fetchLyricsState(true);
                });
        } catch (e) {
            this._romanizePending = null;
            this._syncRomanizeUi();
            debug('SetLyricsRomanize gagal:', e.message);
        }
    }

    _updateLyricsText() {
        if (!this._expandedRow || this._destroyed)
            return;
        this._syncRomanizeUi();
        const state = this._lyricsState;
        if (this._lyricsPanelShouldShow()) {
            const previous = String(state?.previous || '').trim();
            const current = String(
                state?.current || state?.status || '').trim();
            const next = String(state?.next || '').trim();
            const source = String(state?.source || '').trim();
            if (this._lyricsSource.text !== source)
                this._lyricsSource.text = source;
            const signature = [previous, current, next].join('\u0001');
            if (signature !== this._lyricSignature) {
                this._lyricSignature = signature;
                this._lyricPrev.text = previous || ' ';
                this._lyricCurrent.text = current || 'Lirik tidak tersedia';
                this._lyricNext.text = next || ' ';
                this._lyricPrev.visible = true;
                this._lyricCurrent.visible = true;
                this._lyricNext.visible = true;
                if (this._lyricsPanel?.visible)
                    this._animateLyricLines();
                else
                    this._resetLyricLineStyles();
            }
        }
        const compactText = this._compactLyricText();
        if (this._compactLyric.text !== compactText)
            this._compactLyric.text = compactText;
    }

    _updateLyricsUi() {
        if (!this._expandedRow || this._destroyed)
            return;
        this._updateLyricsText();
        if (this._transitioning)
            return;
        const panelVisible = this._lyricsPanelShouldShow();
        const expanded = Boolean(this._shown && this._expanded);
        const compactText = this._compactLyricText();
        this._applyCompactChildren();
        this._expandedRow.visible = expanded;
        this._lyricsPanel.visible = Boolean(expanded && panelVisible);
        this._compactBox.visible = Boolean(
            this._shown && !expanded && compactText);
        if (!expanded) {
            this._expandedRow.opacity = 255;
            this._compactBox.opacity = 255;
        }
        this._syncEqTimer();
    }

    _prepareTransition(toExpanded) {
        this._transitionGen += 1;
        this._transitioning = true;
        this._expandedRow.remove_all_transitions();
        this._compactBox.remove_all_transitions();
        this._expandedRow.visible = true;
        this._compactBox.visible = true;
        this._applyCompactChildren();
        this._lyricsPanel.visible = this._lyricsPanelShouldShow();
        this._expandedRow.opacity = toExpanded ? 0 : 255;
        this._compactBox.opacity = toExpanded ? 255 : 0;
        this._lyricsPanel.opacity = 255;
        this._updateLyricsText();
    }

    _finishTransition(toExpanded) {
        this._transitioning = false;
        this._expandedRow.remove_all_transitions();
        this._compactBox.remove_all_transitions();
        this._expandedRow.opacity = 255;
        this._compactBox.opacity = 255;
        this._resetTrackSwapStyles();
        this._expandedRow.visible = Boolean(toExpanded);
        this._compactBox.visible = !toExpanded;
        this._applyCompactChildren();
        try {
            this._island.set_height(-1);
        } catch (e) {
            // Abaikan.
        }
        this._updateLyricsUi();
        if (!toExpanded && !this._compactLyricText()) {
            this._hide();
            return;
        }
        this._positionWithWidth(this._targetIslandWidth());
        this._queueShapeRepaint();
    }

    _queueShapeRepaint() {
        if (!this._shapeArea || this._destroyed)
            return;
        this._shapeArea.queue_repaint();
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._destroyed && this._shapeArea)
                this._shapeArea.queue_repaint();
            return GLib.SOURCE_REMOVE;
        });
    }

    _enterCompact() {
        if (this._destroyed || !this._island || !this.enabled)
            return;
        if (Main.sessionMode.isLocked || Main.overview.visible)
            return;
        if (!this._hasVisiblePlayer() || !this._compactLyricText())
            return;
        this._shown = true;
        this._expanded = false;
        this._autoHideAt = 0;
        this._leftAt = 0;
        this._transitioning = false;
        try {
            this._island.set_height(-1);
        } catch (e) {
            // Abaikan.
        }
        this._island.remove_all_transitions();
        this._island.visible = true;
        this._island.opacity = 255;
        this._applyCompactChildren();
        this._updateLyricsUi();
        this._positionWithWidth(this._targetIslandWidth());
        this._queueShapeRepaint();
        this._island.set_scale(0.94, 0.9);
        this._island.ease({
            scale_x: 1,
            scale_y: 1,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        console.log('[powertools-media] compact lirik');
    }

    _syncLayout(animate = true) {
        if (!this._island)
            return;
        if (this._transitioning || this._compactResizing) {
            this._updateLyricsText();
            return;
        }
        this._updateLyricsText();
        const state = this._lyricsState;
        const compactText = this._compactLyricText();
        const wantCompact = Boolean(
            compactText && state?.enabled && !state?.detached &&
            this._hasVisiblePlayer());
        if (!this._expanded) {
            if (wantCompact && !this._shown) {
                this._enterCompact();
                return;
            }
            if (this._shown && !wantCompact) {
                this._hide();
                return;
            }
            if (!this._shown)
                return;
        }
        const target = this._targetIslandWidth();
        const panelWas = this._lyricsPanel?.visible;
        this._updateLyricsUi();
        const panelNow = this._lyricsPanel?.visible;
        if (animate && this._shown) {
            this._animateIslandGeometry(
                target, null, panelWas !== panelNow ? 360 : 280);
        } else {
            this._positionWithWidth(target);
        }
        if (this._shapeArea)
            this._shapeArea.queue_repaint();
    }

    _syncPinUi() {
        if (!this._pinButton)
            return;
        if (this._pinned)
            this._pinButton.add_style_class_name('pt-media-pin-active');
        else
            this._pinButton.remove_style_class_name('pt-media-pin-active');
    }

    _togglePinned() {
        this._pinned = !this._pinned;
        this._autoHideAt = 0;
        this._leftAt = 0;
        this._syncPinUi();
        console.log('[powertools-media] pin', this._pinned);
    }

    _finishCompactResize() {
        this._compactResizing = false;
        if (this._destroyed || !this._island)
            return;
        this._applyCompactChildren();
        this._updateLyricsUi();
        this._positionWithWidth(this._targetIslandWidth());
        this._queueShapeRepaint();
    }

    _collapseToHandle() {
        if (!this._shown || this._expanded || this._compactCollapsed ||
            this._compactResizing || !this._compactLyricText()) {
            return;
        }
        this._compactCollapsed = true;
        this._compactResizing = true;
        this._hoverBlockUntilLeave = true;
        this._autoHideAt = 0;
        this._leftAt = 0;
        this._applyCompactChildren();
        this._animateCompactTuck(1, 320);
        const targetW = this._targetIslandWidth();
        const targetH = this._preferredHeight(this._compactBox);
        this._animateIslandGeometry(targetW, targetH, 320, {
            overshoot: true,
            onDone: () => this._finishCompactResize(),
        });
        console.log('[powertools-media] compact chevron');
    }

    _restoreCompactLyric() {
        if (!this._compactCollapsed || this._compactResizing ||
            this._expanded) {
            return;
        }
        this._compactCollapsed = false;
        this._compactResizing = true;
        this._hoverBlockUntilLeave = true;
        this._autoHideAt = 0;
        this._leftAt = 0;
        this._applyCompactChildren();
        this._animateCompactTuck(0, 260);
        const targetW = this._targetIslandWidth();
        const targetH = this._preferredHeight(this._compactBox);
        this._animateIslandGeometry(targetW, targetH, 340, {
            overshoot: true,
            onDone: () => this._finishCompactResize(),
        });
        console.log('[powertools-media] lirik satu baris');
    }

    _show(reason) {
        if (this._destroyed || !this.enabled)
            return;
        if (Main.sessionMode.isLocked || Main.overview.visible)
            return;
        if (reason === 'hover' && !this._hasPlaying() && !this._shown)
            return;
        if (!this._hasVisiblePlayer())
            return;

        const now = nowMs();
        const firstShow = !this._shown;
        const wasExpanded = this._expanded;

        if (firstShow) {
            this._refresh(true);
            if (!this._hasVisiblePlayer())
                return;
            this._shown = true;
            this._expanded = true;
            this._leftAt = 0;
            this._island.remove_all_transitions();
            this._island.opacity = 255;
            this._island.set_scale(0.88, 0.58);
            this._island.visible = true;
            this._updateLyricsUi();
            this._queueShapeRepaint();
            const target = this._targetIslandWidth();
            this._positionWithWidth(Math.min(
                target, Math.max(ISLAND_MIN_WIDTH, Math.round(target * 0.55))));
            this._island.ease({
                scale_x: 1,
                scale_y: 1,
                duration: 360,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
            this._animateIslandWidth(target, 440);
            this._startUiTimer();
            console.log('[powertools-media] tampil:', reason,
                this._activeTab?.label ?? '-');
        } else if (!wasExpanded) {
            this._expanded = true;
            this._shown = true;
            this._leftAt = 0;
            const previousSync = this._suppressSync;
            this._suppressSync = true;
            this._refresh(true);
            this._suppressSync = previousSync;
            const targetW = this._targetIslandWidth();
            this._prepareTransition(true);
            const targetH = this._preferredHeight(this._expandedRow);
            this._expandedRow.ease({
                opacity: 255,
                duration: 300,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            this._compactBox.ease({
                opacity: 0,
                duration: 170,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            const gen = this._transitionGen;
            this._animateIslandGeometry(targetW, targetH, 430, {
                overshoot: true,
                onDone: () => {
                    if (gen !== this._transitionGen)
                        return;
                    this._finishTransition(true);
                },
            });
            this._startUiTimer();
            console.log('[powertools-media] expand:', reason,
                this._activeTab?.label ?? '-');
        } else {
            this._expanded = true;
            this._shown = true;
            this._leftAt = 0;
            this._refresh(true);
            this._syncLayout(true);
        }

        this._autoHideAt = (!this._pinned && reason === 'change')
            ? now + this.popupMs : 0;
    }

    _collapse() {
        if (!this._shown || !this._expanded || this._pinned)
            return;
        if (!this._compactLyricText()) {
            this._hide();
            return;
        }
        this._expanded = false;
        this._autoHideAt = 0;
        this._leftAt = 0;
        this._dragging = false;
        this._stopUiTimer();
        this._cancelHover();
        this._syncEqTimer();

        this._prepareTransition(false);
        const targetW = this._targetIslandWidth();
        const targetH = this._preferredHeight(this._compactBox);
        this._expandedRow.ease({
            opacity: 0,
            duration: 190,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this._compactBox.ease({
            opacity: 255,
            duration: 300,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        const gen = this._transitionGen;
        this._animateIslandGeometry(targetW, targetH, 440, {
            overshoot: true,
            onDone: () => {
                if (gen !== this._transitionGen)
                    return;
                this._finishTransition(false);
            },
        });
        console.log('[powertools-media] minimize lirik');
    }

    _hide() {
        if (!this._shown || !this._island)
            return;
        this._shown = false;
        this._expanded = false;
        this._autoHideAt = 0;
        this._leftAt = 0;
        this._trackHoldUntil = 0;
        this._cancelTrackPending(true);
        this._dragging = false;
        this._transitionGen += 1;
        this._transitioning = false;
        this._stopUiTimer();
        this._cancelHover();
        if (this._widthAnimId) {
            GLib.source_remove(this._widthAnimId);
            this._widthAnimId = 0;
        }
        if (this._compactTuckAnimId) {
            GLib.source_remove(this._compactTuckAnimId);
            this._compactTuckAnimId = 0;
        }
        this._compactTuck = 0;
        this._applyCompactTuck(false);
        if (this._expandedRow)
            this._expandedRow.remove_all_transitions();
        if (this._compactBox)
            this._compactBox.remove_all_transitions();
        this._expandedRow.opacity = 255;
        this._compactBox.opacity = 255;
        this._resetTrackSwapStyles();
        try {
            this._island.set_height(-1);
        } catch (e) {
            // Abaikan.
        }
        this._updateLyricsUi();
        this._syncEqTimer();
        this._island.remove_all_transitions();
        this._island.ease({
            opacity: 0,
            scale_x: 0.88,
            scale_y: 0.62,
            duration: 220,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._shown || !this._island)
                    return;
                this._island.visible = false;
                this._island.set_scale(1, 1);
                this._island.set_translation(0, 0, 0);
            },
        });
        console.log('[powertools-media] sembunyi');
    }

    _startUiTimer() {
        if (this._uiTimer)
            return;
        this._uiTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TICK_MS,
            () => this._tick());
    }

    _stopUiTimer() {
        if (!this._uiTimer)
            return;
        GLib.source_remove(this._uiTimer);
        this._uiTimer = 0;
    }

    _tick() {
        this._uiTimer = 0;
        if (!this._shown || !this._expanded)
            return GLib.SOURCE_REMOVE;

        if (!this.enabled || Main.sessionMode.isLocked ||
            Main.overview.visible) {
            this._hide();
            return GLib.SOURCE_REMOVE;
        }

        this._updateProgress();
        this._pollPosition();
        this._fetchDiscordState();
        this._fetchLyricsState();
        this._fetchBluetoothState();

        const now = nowMs();
        if (now - this._lastTabsAt >= WINDOW_SCAN_MS)
            this._refresh();
        if (!this._shown || !this._expanded)
            return GLib.SOURCE_REMOVE;

        if (this._trackHoldUntil && now >= this._trackHoldUntil)
            this._trackHoldUntil = 0;
        if (this._pinned) {
            this._leftAt = 0;
            this._autoHideAt = 0;
        } else if (this._trackHoldUntil > now) {
            // Jangan sembunyikan/ciutkan island selama transisi lagu
            // (mis. setelah tombol next/prev ditekan).
            this._leftAt = 0;
        } else {
            const [x, y] = global.get_pointer();
            const keep = this._dragging || this._pointerInIsland() ||
                this._inHotZone(x, y);
            if (keep) {
                this._leftAt = 0;
                if (this._autoHideAt)
                    this._autoHideAt = Math.max(this._autoHideAt, now + 1200);
            } else {
                if (!this._leftAt)
                    this._leftAt = now;
                const deadlineReached = !this._autoHideAt ||
                    now >= this._autoHideAt;
                if (now - this._leftAt >= HIDE_GRACE_MS && deadlineReached) {
                    this._collapse();
                    return GLib.SOURCE_REMOVE;
                }
            }
        }

        this._uiTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TICK_MS,
            () => this._tick());
        return GLib.SOURCE_REMOVE;
    }

    // ---------------------------------------------------------------- render
    _visiblePlayers() {
        const players = [];
        for (const player of this._players.values()) {
            if (!player.proxy)
                continue;
            const metadata = player.metadata();
            if (metadata && metadata.title)
                players.push(player);
        }
        return players;
    }

    _hasVisiblePlayer() {
        return this._visiblePlayers().length > 0;
    }

    _hasPlaying() {
        return this._visiblePlayers().some(player => player.isPlaying());
    }

    // Jendela hanya bisa dibaca dari dalam shell. Dipanggil berkala saat island
    // tampil karena jendela tidak punya sinyal seperti MPRIS.
    _collectWindows() {
        const windows = [];
        let actors = [];
        try {
            actors = global.get_window_actors();
        } catch (e) {
            return windows;
        }
        for (const actor of actors) {
            const window = actor?.meta_window;
            if (!window)
                continue;
            let pid = 0;
            let wmClass = '';
            let title = '';
            try {
                pid = window.get_pid();
                wmClass = window.get_wm_class() ?? '';
                title = window.get_title() ?? '';
            } catch (e) {
                continue;
            }
            if (!pid || !title)
                continue;
            windows.push({pid, wmClass, title});
        }
        return windows;
    }

    // Nama aplikasi web dibaca dari berkas .desktop yang dibuat browser saat
    // aplikasi dipasang: namanya sama dengan kelas jendela PWA. Hasilnya
    // diingat per kelas supaya tidak membaca berkas berulang kali.
    _appNameFor(wmClass) {
        const key = String(wmClass ?? '').trim();
        if (!key)
            return '';
        if (this._appNames.has(key))
            return this._appNames.get(key);

        let name = '';
        const dirs = [
            GLib.build_filenamev([GLib.get_user_data_dir(), 'applications']),
            '/usr/local/share/applications',
            '/usr/share/applications',
            GLib.build_filenamev([GLib.get_home_dir(),
                '.local/share/flatpak/exports/share/applications']),
            '/var/lib/flatpak/exports/share/applications',
        ];
        for (const dir of dirs) {
            const path = GLib.build_filenamev([dir, `${key}.desktop`]);
            if (!GLib.file_test(path, GLib.FileTest.EXISTS))
                continue;
            try {
                const keyFile = new GLib.KeyFile();
                keyFile.load_from_file(path, GLib.KeyFileFlags.NONE);
                name = keyFile.get_string('Desktop Entry', 'Name').trim();
            } catch (e) {
                name = '';
            }
            if (name)
                break;
        }
        this._appNames.set(key, name);
        return name;
    }

    _buildTabs() {
        const players = this._visiblePlayers().map(player => {
            const metadata = player.metadata() ?? {};
            return {
                owner: player.owner,
                pid: pidFromBusName(player.owner),
                label: player.displayName(),
                title: metadata.title ?? '',
                artist: metadata.artist ?? '',
                playing: player.isPlaying(),
                lastChangeAt: player.lastChangeAt,
            };
        });
        // Hanya jendela milik proses pemutar yang dibaca: judul jendela lain
        // tidak ada urusannya dengan island.
        const pids = new Set(players.map(player => player.pid).filter(Boolean));
        const windows = this._collectWindows()
            .filter(window => pids.has(window.pid));
        return buildTabs({
            players,
            windows,
            appNameFor: wmClass => this._appNameFor(wmClass),
        });
    }

    _refresh(force = false) {
        const tabs = this._buildTabs();
        // buildTabs hanya bekerja dengan data biasa; kembalikan objek pemutar
        // aslinya supaya kontrol tetap bisa memanggil D-Bus.
        for (const tab of tabs) {
            if (tab.kind === 'player')
                tab.player = this._players.get(tab.key.slice(2)) ?? null;
        }
        this._tabs = tabs;
        this._lastTabsAt = nowMs();

        // Pemeriksaan jendela berkala tidak perlu membangun ulang tombol tab
        // kalau isinya sama; membangun ulang terus-menerus membuat tab
        // berkedip dan menghapus status hover.
        const signature = tabs
            .map(tab => {
                const metadata = tab.kind === 'player'
                    ? tab.player?.metadata()
                    : null;
                return [
                    tab.key,
                    tab.label,
                    tab.playing,
                    tab.title,
                    metadata?.artist ?? '',
                    metadata?.artUrl ?? '',
                    metadata?.trackId ?? '',
                    metadata?.length ?? 0,
                ].join('\u0001');
            })
            .join('\u0002');
        const changed = signature !== this._tabsSignature;
        this._tabsSignature = signature;

        if (this._selectedKey &&
            !tabs.some(tab => tab.key === this._selectedKey))
            this._selectedKey = '';

        const tab = resolveTab(tabs, this._selectedKey);
        if (!tab) {
            // Browser sering mengosongkan Metadata sesaat saat Next/Prev.
            // Selama transisi lagu, jangan sembunyikan island; pertahankan
            // tampilan lama sampai metadata lagu baru datang.
            if (this._shown && this._trackHoldUntil > nowMs())
                return;
            this._activeTab = null;
            this._active = null;
            if (this._shown)
                this._hide();
            return;
        }

        this._activeTab = tab;
        this._active = tab.kind === 'player' ? tab.player : null;
        if (force) {
            this._fetchDiscordState(true);
            this._fetchLyricsState(true);
        } else {
            this._fetchDiscordState();
            this._fetchLyricsState();
        }
        // Selama transisi lagu tertunda/loading, jangan render judul lama
        // sebagai lagu baru. Tampilan lama dipertahankan sampai metadata siap.
        if (this._trackPending)
            return;
        if (force || (this._shown && changed))
            this._render(tabs, tab);
        if (this._shown && !this._suppressSync)
            this._syncLayout(true);
    }

    _selectTab(key) {
        this._selectedKey = key;
        this._autoHideAt = nowMs() + this.popupMs;
        // Jangan hancurkan tombol yang sedang mengirim sinyal "clicked"; render
        // ulang setelah sinyal selesai.
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._destroyed && this._shown)
                this._refresh(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    // ------------------------------------------------------------- Lyrics
    _fetchLyricsState(force = false) {
        if (this._destroyed || !Gio.DBus.session)
            return;
        if (this._lyricsFetchPending) {
            if (force)
                this._lyricsFetchAgain = true;
            return;
        }
        const now = nowMs();
        if (!force && now - this._lyricsLastFetch < LYRICS_POLL_MS)
            return;
        this._lyricsFetchPending = true;
        this._lyricsLastFetch = now;
        try {
            Gio.DBus.session.call(
                APP_ID,
                LYRICS_PATH,
                LYRICS_IFACE,
                'GetLyricsState',
                null,
                null,
                Gio.DBusCallFlags.NONE,
                800,
                null,
                (bus, result) => {
                    this._lyricsFetchPending = false;
                    if (this._destroyed)
                        return;
                    try {
                        const [raw] = unpack(bus.call_finish(result), ['']);
                        const data = JSON.parse(String(raw || '{}'));
                        this._lyricsState = data && typeof data === 'object'
                            ? data
                            : null;
                    } catch (e) {
                        debug('status lirik gagal:', e.message);
                        this._lyricsState = null;
                    }
                    if (this._lyricsFetchAgain) {
                        this._lyricsFetchAgain = false;
                        this._fetchLyricsState(true);
                        return;
                    }
                    this._syncLayout(true);
                });
        } catch (e) {
            this._lyricsFetchPending = false;
            debug('status lirik gagal:', e.message);
        }
    }

    _openLyricsWindow() {
        if (!Gio.DBus.session)
            return;
        try {
            Gio.DBus.session.call(
                APP_ID,
                LYRICS_PATH,
                LYRICS_IFACE,
                'OpenLyricsWindow',
                null,
                null,
                Gio.DBusCallFlags.NONE,
                1200,
                null,
                (bus, result) => {
                    let ok = false;
                    try {
                        [ok] = unpack(bus.call_finish(result), [false]);
                    } catch (e) {
                        debug('OpenLyricsWindow gagal:', e.message);
                        return;
                    }
                    if (ok && this._lyricsState) {
                        // Langsung tampilkan mode media-only 320px tanpa
                        // menunggu polling status lirik berikutnya.
                        this._lyricsState = {
                            ...this._lyricsState,
                            detached: true,
                            windowVisible: true,
                        };
                        this._syncLayout(true);
                    }
                    this._fetchLyricsState(true);
                });
        } catch (e) {
            debug('OpenLyricsWindow gagal:', e.message);
        }
    }

    // ------------------------------------------------- Listening to Discord
    // Service Python adalah sumber kebenaran opt-in: ia memantau semua pemutar
    // MPRIS, memeriksa apakah Discord aktif, dan menyimpan pilihan pengguna.
    // Dynamic island hanya menampilkan kandidat/pilihan yang dikirim service.
    _fetchDiscordState(force = false) {
        if (this._destroyed || !Gio.DBus.session)
            return;
        if (this._discordFetchPending) {
            if (force)
                this._discordFetchAgain = true;
            return;
        }
        const now = nowMs();
        if (!force && now - this._discordLastFetch < DISCORD_POLL_MS)
            return;
        this._discordFetchPending = true;
        this._discordLastFetch = now;

        try {
            Gio.DBus.session.call(
                APP_ID,
                DISCORD_PATH,
                DISCORD_IFACE,
                'GetDiscordState',
                null,
                null,
                Gio.DBusCallFlags.NONE,
                800,
                null,
                (bus, result) => {
                    this._discordFetchPending = false;
                    if (this._destroyed)
                        return;
                    try {
                        const [raw] = unpack(bus.call_finish(result), ['']);
                        const data = JSON.parse(String(raw || '{}'));
                        this._discordState = data && typeof data === 'object'
                            ? data
                            : null;
                    } catch (e) {
                        this._discordState = null;
                    }
                    if (this._discordFetchAgain) {
                        this._discordFetchAgain = false;
                        this._fetchDiscordState(true);
                        return;
                    }
                    if (this._shown)
                        this._applyDiscordUi();
                });
        } catch (e) {
            this._discordFetchPending = false;
            debug('status Discord gagal:', e.message);
        }
    }

    _applyDiscordUi() {
        if (!this._discordRow || this._destroyed)
            return;

        const tab = this._activeTab;
        const player = tab?.kind === 'player' ? tab.player : null;
        const state = this._discordState;
        const canDiscord = Boolean(state?.enabled && player?.owner);
        const selected = state?.selected;
        const active = Boolean(
            canDiscord && selected && selected.owner === player.owner);
        const btVisible = Boolean(
            this._btDevices.length > 0 && player?.owner);

        this._pinButton.visible = Boolean(player?.owner);
        this._discordButton.visible = canDiscord;
        this._discordButton.reactive = true;
        if (active) {
            this._discordButton.add_style_class_name('pt-media-discord-active');
            this._discordIcon.gicon = this._discordIconOn;
        } else {
            this._discordButton.remove_style_class_name('pt-media-discord-active');
            this._discordIcon.gicon = this._discordIconOff;
        }
        if (this._btRowsBox)
            this._btRowsBox.visible = btVisible;
        this._discordRow.visible = Boolean(player?.owner);
    }

    _toggleDiscord() {
        const tab = this._activeTab;
        const player = tab?.kind === 'player' ? tab.player : null;
        if (!player?.owner || !Gio.DBus.session)
            return;
        const selected = this._discordState?.selected;
        const active = Boolean(selected && selected.owner === player.owner);
        const method = active ? 'DisableDiscord' : 'SelectDiscord';
        const params = active
            ? null
            : new GLib.Variant('(ss)', [
                player.owner,
                String(player.trackKey ?? ''),
            ]);
        try {
            Gio.DBus.session.call(
                APP_ID,
                DISCORD_PATH,
                DISCORD_IFACE,
                method,
                params,
                null,
                Gio.DBusCallFlags.NONE,
                1200,
                null,
                (bus, result) => {
                    try {
                        bus.call_finish(result);
                    } catch (e) {
                        debug(`${method} gagal:`, e.message);
                        return;
                    }
                    this._fetchDiscordState(true);
                });
        } catch (e) {
            debug(`${method} gagal:`, e.message);
        }
    }

    _render(tabs, tab) {
        this._renderTabs(tabs, tab);
        if (tab.kind === 'window') {
            this._renderWindow(tab);
            return;
        }

        const player = tab.player;
        const metadata = player?.metadata();
        if (!metadata) {
            this._applyDiscordUi();
            return;
        }

        this._title.text = metadata.title || 'Tanpa judul';
        const source = tab.label || player.displayName();
        this._artist.text = metadata.artist
            ? (tabs.length > 1 ? metadata.artist : `${metadata.artist} · ${source}`)
            : source;

        const playing = player.isPlaying();
        this._playIcon.icon_name = playing
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic';
        this._play.opacity = 255;
        this._prev.opacity = player.canGoPrevious() ? 255 : 90;
        this._next.opacity = player.canGoNext() ? 255 : 90;
        this._progressRow.visible = true;

        const artKey = [
            metadata.trackId ?? '',
            metadata.title ?? '',
            metadata.artist ?? '',
            metadata.length ?? 0,
        ].join('|');
        this._setCover(metadata.artUrl, artKey);
        this._updateProgress();
        this._applyDiscordUi();
        this._updateLyricsUi();
    }

    // Tab jendela: MPRIS tidak melaporkan posisi, durasi, atau kontrol untuk
    // sesi yang tidak dieksposnya, jadi hanya judul yang ditampilkan. Kontrol
    // diredupkan, bukan disembunyikan, supaya tata letak tab tidak melompat.
    _renderWindow(tab) {
        this._title.text = tab.title || tab.label || 'Jendela browser';
        this._artist.text = tab.detail ?? tab.label;
        this._playIcon.icon_name = 'media-playback-start-symbolic';
        this._play.opacity = 90;
        this._prev.opacity = 90;
        this._next.opacity = 90;
        this._progressRow.visible = false;
        this._time.text = '0:00';
        this._setCover('');
        this._applyDiscordUi();
        this._updateLyricsUi();
    }

    // Lebar tab diperkirakan dari panjang label, bukan diukur: label selalu
    // bisa dipotong dengan elipsis, dan lebar tetap membuat baris tab tidak
    // melompat saat judul lagu berganti.
    _tabWidth(text) {
        return clamp(26 + String(text).length * 7, 62, 150);
    }

    _renderTabs(tabs, active) {
        this._tabBar.destroy_all_children();
        if (tabs.length <= 1) {
            this._tabBar.visible = false;
            return;
        }

        const totals = {};
        for (const tab of tabs)
            totals[tab.label] = (totals[tab.label] ?? 0) + 1;
        const seen = {};

        const mediaWidth = this._mediaCol?.width || MEDIA_COL_WIDTH;
        const available = Math.max(120, mediaWidth);
        const spacing = 6;
        let row = makeBox(false, null, {x_expand: true});
        row.layout_manager.spacing = spacing;
        this._tabBar.add_child(row);
        let used = 0;

        for (const tab of tabs) {
            let text = tab.label;
            if (totals[tab.label] > 1) {
                seen[tab.label] = (seen[tab.label] ?? 0) + 1;
                text = `${text} ${seen[tab.label]}`;
            }

            const width = this._tabWidth(text);
            if (used > 0 && used + width > available) {
                row = makeBox(false, null, {x_expand: true});
                row.layout_manager.spacing = spacing;
                this._tabBar.add_child(row);
                used = 0;
            }
            used += width + spacing;

            const content = makeBox(false, null, {
                y_align: Clutter.ActorAlign.CENTER,
            });
            content.layout_manager.spacing = 5;

            if (tab.playing) {
                content.add_child(new St.Widget({
                    style_class: 'pt-media-tab-dot',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }

            const label = new St.Label({
                text,
                style_class: 'pt-media-tab-label',
            });
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            label.clutter_text.line_wrap = false;
            label.set_width(width - 20);
            content.add_child(label);

            const button = new St.Button({
                style_class: 'pt-media-tab',
                can_focus: false,
                reactive: true,
                track_hover: true,
                child: content,
            });
            if (tab.kind === 'window')
                button.add_style_class_name('pt-media-tab-window');
            if (tab.key === active.key)
                button.add_style_class_name('pt-media-tab-active');
            button.connect('clicked', () => this._selectTab(tab.key));
            row.add_child(button);
        }
        this._tabBar.visible = true;
    }

    _formatClock(positionUs, lengthUs) {
        const position = Math.max(0, Number(positionUs) || 0);
        const length = Math.max(0, Number(lengthUs) || 0);
        if (this._timeCountdown && length > 0)
            return `-${formatTime(Math.max(0, length - position))}`;
        return formatTime(position);
    }

    _toggleTimeMode() {
        this._timeCountdown = !this._timeCountdown;
        this._updateProgress();
    }

    _updateProgress() {
        const player = this._active;
        if (!player) {
            this._time.text = '0:00';
            return;
        }
        const metadata = player.metadata();
        if (!metadata)
            return;

        const length = metadata.length;
        const position = clamp(player.estimatedPosition(), 0, length || Infinity);
        if (!this._dragging) {
            this._seekFraction = length > 0 ? position / length : 0;
            this._seek.queue_repaint();
            this._time.text = this._formatClock(position, length);
        }
    }

    _drawSeek(area) {
        const cr = area.get_context();
        const width = area.width;
        const height = area.height;
        if (width <= 0 || height <= 0)
            return;

        const barHeight = 4;
        const y = Math.round((height - barHeight) / 2);
        const radius = barHeight / 2;
        const fraction = clamp(this._seekFraction, 0, 1);

        cr.newPath();
        cr.setSourceRGBA(1, 1, 1, 0.18);
        this._roundedRect(cr, 0, y, width, barHeight, radius);
        cr.fill();

        if (fraction > 0) {
            const fillWidth = Math.max(barHeight, Math.round(width * fraction));
            cr.newPath();
            cr.setSourceRGBA(1, 1, 1, 0.92);
            this._roundedRect(cr, 0, y, fillWidth, barHeight, radius);
            cr.fill();
        }

        if (this._seekHover || this._dragging) {
            const x = clamp(Math.round(width * fraction), 5, width - 5);
            cr.newPath();
            cr.setSourceRGBA(1, 1, 1, 1);
            cr.arc(x, height / 2, 5, 0, Math.PI * 2);
            cr.fill();
        }
    }

    _roundedRect(cr, x, y, width, height, radius) {
        const r = Math.min(radius, width / 2, height / 2);
        cr.moveTo(x + r, y);
        cr.lineTo(x + width - r, y);
        cr.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
        cr.lineTo(x + width, y + height - r);
        cr.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
        cr.lineTo(x + r, y + height);
        cr.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
        cr.lineTo(x, y + r);
        cr.arc(x + r, y + r, r, Math.PI, Math.PI * 1.5);
        cr.closePath();
    }

    _canSeek() {
        const metadata = this._active?.metadata();
        return Boolean(metadata && metadata.length > 0 && this._active.canSeek());
    }

    _seekFromEvent(event) {
        const [stageX] = event.get_coords();
        const [areaX] = this._seek.get_transformed_position();
        const width = Math.max(1, this._seek.width);
        this._seekFraction = clamp((stageX - areaX) / width, 0, 1);

        const length = this._active?.metadata()?.length ?? 0;
        this._time.text = this._formatClock(this._seekFraction * length, length);
        this._seek.queue_repaint();
    }

    _commitSeek(fraction) {
        const player = this._active;
        const metadata = player?.metadata();
        if (!player || !metadata || metadata.length <= 0 || !player.canSeek())
            return;

        const target = Math.round(clamp(fraction, 0, 1) * metadata.length);
        const current = player.estimatedPosition();
        player.positionUs = target;
        player.positionAt = GLib.get_monotonic_time();
        player.positionToken++;
        this._updateProgress();

        const fallback = () => {
            this._call(player, 'Seek',
                new GLib.Variant('(x)', Math.round(target - current)));
        };
        if (metadata.trackId.startsWith('/')) {
            try {
                this._call(player, 'SetPosition',
                    new GLib.Variant('(ox)', [metadata.trackId, target]), fallback);
                return;
            } catch (e) {
                debug('SetPosition tidak valid:', e.message);
            }
        }
        fallback();
    }

    // --------------------------------------------------------------- MPRIS
    _connectBus() {
        if (!Gio.DBus.session) {
            debug('tanpa session bus');
            return;
        }

        this._nameOwnerId = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus',
            'org.freedesktop.DBus',
            'NameOwnerChanged',
            '/org/freedesktop/DBus',
            null,
            Gio.DBusSignalFlags.NONE,
            (_connection, _sender, _path, _iface, _signal, params) => {
                const [name, oldOwner, newOwner] = unpack(params, []);
                if (!name || !name.startsWith(`${BUS_PREFIX}.`))
                    return;
                if (name.includes('playerctld'))
                    return;
                if (newOwner && newOwner !== '')
                    this._addPlayer(name, true);
                else
                    this._removePlayer(name);
            });

        Gio.DBus.session.call(
            'org.freedesktop.DBus',
            '/org/freedesktop/DBus',
            'org.freedesktop.DBus',
            'ListNames',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            1500,
            null,
            (bus, result) => {
                let names = [];
                try {
                    names = unpack(bus.call_finish(result), [[]])[0] ?? [];
                } catch (e) {
                    debug('ListNames gagal:', e.message);
                    return;
                }
                for (const name of names) {
                    if (!name.startsWith(`${BUS_PREFIX}.`))
                        continue;
                    if (name.includes('playerctld'))
                        continue;
                    this._addPlayer(name, false);
                }
            });
    }

    _addPlayer(owner, announce) {
        if (this._destroyed || EXCLUDED_PLAYERS.has(owner) ||
            this._players.has(owner))
            return;

        const player = new Player(owner);
        this._players.set(owner, player);
        debug('pemutar baru:', owner, announce ? '(baru)' : '(awal)');

        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.NONE,
            null,
            owner,
            OBJECT_PATH,
            PLAYER_IFACE,
            null,
            (_source, result) => {
                if (this._destroyed || !this._players.has(owner))
                    return;

                let proxy = null;
                try {
                    proxy = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    debug('proxy gagal:', owner, e.message);
                    this._players.delete(owner);
                    return;
                }

                player.proxy = proxy;
                player.initialized = true;
                player.lastStatus = player.playbackStatus();
                player.trackKey = trackKey(player.metadata());

                player.propsChangedId = proxy.connect('g-properties-changed',
                    (_proxy, changed, invalidated) =>
                        this._onPropertiesChanged(player, changed, invalidated));
                player.signalId = proxy.connect('g-signal',
                    (_proxy, _sender, signal, params) =>
                        this._onPlayerSignal(player, signal, params));

                this._loadIdentity(player);
                this._refresh();

                if (announce && player.isPlaying() &&
                    player.metadata()?.title) {
                    player.lastChangeAt = nowMs();
                    this._refresh();
                    this._show('change');
                }
            });
    }

    _loadIdentity(player) {
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.NONE,
            null,
            player.owner,
            OBJECT_PATH,
            ROOT_IFACE,
            null,
            (_source, result) => {
                if (this._destroyed || !this._players.has(player.owner))
                    return;
                let root = null;
                try {
                    root = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    return;
                }
                player.root = root;
                player.identity = String(
                    unpack(root.get_cached_property('Identity'), '') ?? '');
                player.desktopEntry = String(
                    unpack(root.get_cached_property('DesktopEntry'), '') ?? '');
                this._refresh();
            });
    }

    _removePlayer(owner) {
        const player = this._players.get(owner);
        if (!player)
            return;
        this._players.delete(owner);
        if (player.proxy) {
            if (player.propsChangedId)
                player.proxy.disconnect(player.propsChangedId);
            if (player.signalId)
                player.proxy.disconnect(player.signalId);
        }
        debug('pemutar hilang:', owner);

        if (this._active?.owner === owner)
            this._active = null;
        if (this._selectedKey === `p:${owner}`)
            this._selectedKey = '';
        this._refresh();
        if (!this._hasVisiblePlayer())
            this._hide();
    }

    _onPropertiesChanged(player, changed, invalidated) {
        if (this._destroyed)
            return;

        let keys = [];
        try {
            keys = Object.keys(unpack(changed, {}) ?? {});
        } catch (e) {
            keys = [];
        }
        if (Array.isArray(invalidated))
            keys.push(...invalidated);

        if (keys.includes('Metadata')) {
            const metadata = player.metadata();
            const key = trackKey(metadata);
            const trackChanged = key && key !== player.trackKey;
            player.trackKey = key;

            if (this._trackPending) {
                // Transisi next/prev sedang menunggu metadata lengkap.
                if (trackChanged) {
                    player.lastChangeAt = nowMs();
                    player.positionUs = 0;
                    player.positionAt = GLib.get_monotonic_time();
                    player.positionToken++;
                }
                this._refresh();
                this._checkTrackPending();
            } else if (trackChanged) {
                const animateSwap = this._shown && this._active === player;
                player.lastChangeAt = nowMs();
                player.positionUs = 0;
                player.positionAt = GLib.get_monotonic_time();
                player.positionToken++;
                if (animateSwap) {
                    this._trackHoldUntil = Math.max(
                        this._trackHoldUntil, nowMs() + 1600);
                }
                this._refresh();
                if (metadata?.title)
                    this._show('change');
                if (animateSwap)
                    this._animateTrackSwap(0);
            } else {
                this._refresh();
            }
        }

        if (keys.includes('PlaybackStatus')) {
            const status = player.playbackStatus();
            const wasPlaying = player.lastStatus === 'Playing';
            const nowUs = GLib.get_monotonic_time();
            if (wasPlaying && status !== 'Playing') {
                // Bekukan posisi tepat saat jeda, bukan saat polling terakhir.
                player.positionUs = Math.max(0, player.positionUs) +
                    (nowUs - player.positionAt);
            }
            player.positionAt = nowUs;
            player.positionToken++;
            player.lastStatus = status;
            if (status === 'Playing' && !wasPlaying && !this._trackPending) {
                player.lastChangeAt = nowMs();
                this._refresh();
                this._show('change');
            } else {
                this._refresh();
            }
        }

        if (keys.includes('CanSeek') || keys.includes('CanGoNext') ||
            keys.includes('CanGoPrevious'))
            this._refresh();
    }

    _onPlayerSignal(player, signal, params) {
        if (signal !== 'Seeked')
            return;
        const [position] = unpack(params, [0]);
        player.positionUs = asNumber(position);
        player.positionAt = GLib.get_monotonic_time();
        player.positionToken++;
        if (this._shown)
            this._updateProgress();
    }

    _togglePlay() {
        const player = this._active;
        if (!player)
            return;
        this._call(player, 'PlayPause', null);
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _resetTrackSwapStyles() {
        for (const widget of [this._cover, this._title, this._artist]) {
            if (!widget)
                continue;
            widget.remove_all_transitions();
            widget.opacity = 255;
            try {
                widget.set_translation(0, 0, 0);
            } catch (e) {
                // Abaikan.
            }
        }
        if (this._cover) {
            try {
                this._cover.set_scale(1, 1);
            } catch (e) {
                // Abaikan.
            }
        }
    }

    _animateTrackSwap(direction = 0) {
        if (this._destroyed || !this._shown || !this._expanded ||
            this._transitioning)
            return;
        this._resetTrackSwapStyles();
        const dx = direction ? direction * 20 : 0;
        const dy = direction ? 0 : 8;
        const mode = Clutter.AnimationMode.EASE_OUT_CUBIC;

        if (this._cover) {
            try {
                this._cover.set_pivot_point(0.5, 0.5);
            } catch (e) {
                // Abaikan.
            }
            this._cover.opacity = 0;
            this._cover.set_translation(dx * 0.7, dy, 0);
            this._cover.set_scale(0.9, 0.9);
            this._cover.ease({
                opacity: 255,
                translation_x: 0,
                translation_y: 0,
                scale_x: 1,
                scale_y: 1,
                duration: 360,
                mode,
            });
        }
        if (this._title) {
            this._title.opacity = 0;
            this._title.set_translation(dx, dy, 0);
            this._title.ease({
                opacity: 255,
                translation_x: 0,
                translation_y: 0,
                duration: 330,
                mode,
            });
        }
        if (this._artist) {
            this._artist.opacity = 0;
            this._artist.set_translation(dx * 0.8, dy, 0);
            this._artist.ease({
                opacity: 255,
                translation_x: 0,
                translation_y: 0,
                duration: 380,
                mode,
            });
        }
    }

    _isYouTubeMusicTab() {
        const label =
            `${this._activeTab?.label || ''} ${this._active?.identity || ''}`
                .toLowerCase();
        return label.includes('youtube music') ||
            label.includes('music.youtube');
    }

    _clearTrackTimers() {
        if (this._trackDelayTimer) {
            GLib.source_remove(this._trackDelayTimer);
            this._trackDelayTimer = 0;
        }
        if (this._trackLoadingTimer) {
            GLib.source_remove(this._trackLoadingTimer);
            this._trackLoadingTimer = 0;
        }
    }

    _startTrackLoading() {
        const pending = this._trackPending;
        if (!pending || pending.loadingShown)
            return;
        pending.loadingShown = true;
        this._trackLoadingPhase = 0;
        this._resetTrackSwapStyles();
        if (this._title)
            this._title.text = 'Memuat lagu…';
        if (this._artist) {
            this._artist.text = pending.isYtMusic
                ? 'YouTube Music'
                : 'Menunggu lagu baru…';
        }
        if (this._cover) {
            try {
                this._cover.set_pivot_point(0.5, 0.5);
                this._cover.opacity = 150;
                this._cover.set_scale(0.96, 0.96);
            } catch (e) {
                // Abaikan.
            }
        }
        const tick = () => {
            this._trackLoadingTimer = 0;
            const current = this._trackPending;
            if (this._destroyed || !current || !current.loadingShown)
                return GLib.SOURCE_REMOVE;
            if (nowMs() - current.at >= TRACK_PENDING_TIMEOUT_MS) {
                this._cancelTrackPending(false);
                return GLib.SOURCE_REMOVE;
            }
            this._trackLoadingPhase += 1;
            const dots = '.'.repeat(1 + (this._trackLoadingPhase % 3));
            if (this._title)
                this._title.text = `Memuat lagu${dots}`;
            const bright = this._trackLoadingPhase % 2 === 0;
            if (this._cover) {
                this._cover.opacity = bright ? 245 : 150;
                try {
                    this._cover.set_scale(
                        bright ? 1 : 0.96, bright ? 1 : 0.96);
                } catch (e) {
                    // Abaikan.
                }
            }
            if (this._title)
                this._title.opacity = bright ? 255 : 170;
            if (this._artist)
                this._artist.opacity = bright ? 210 : 130;
            this._trackLoadingTimer = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, TRACK_LOADING_TICK_MS, tick);
            return GLib.SOURCE_REMOVE;
        };
        this._trackLoadingTimer = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, TRACK_LOADING_TICK_MS, tick);
    }

    _stopTrackLoading() {
        if (this._trackLoadingTimer) {
            GLib.source_remove(this._trackLoadingTimer);
            this._trackLoadingTimer = 0;
        }
        if (this._trackPending)
            this._trackPending.loadingShown = false;
        this._trackLoadingPhase = 0;
        this._resetTrackSwapStyles();
    }

    _cancelTrackPending(keepDisplay = false) {
        this._clearTrackTimers();
        if (this._trackPending) {
            this._stopTrackLoading();
            this._trackPending = null;
        }
        if (!keepDisplay && this._shown && this._expanded)
            this._refresh(true);
    }

    _beginTrackPending(direction, player) {
        const wasLoading = Boolean(this._trackPending?.loadingShown);
        this._clearTrackTimers();
        if (this._trackPending) {
            this._stopTrackLoading();
            this._trackPending = null;
        }
        this._resetTrackSwapStyles();
        const metadata = player.metadata();
        const now = nowMs();
        const pending = {
            direction,
            prevKey: player.trackKey || trackKey(metadata),
            prevTitle: String(metadata?.title || '').trim(),
            prevArtist: String(metadata?.artist || '').trim(),
            isYtMusic: this._isYouTubeMusicTab(),
            at: now,
            loadingShown: false,
        };
        this._trackPending = pending;
        this._trackHoldUntil = now + TRACK_PENDING_TIMEOUT_MS + 1500;
        if (wasLoading)
            this._startTrackLoading();
        this._trackDelayTimer = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, TRACK_SWAP_DELAY_MS, () => {
                this._trackDelayTimer = 0;
                if (!this._destroyed && this._trackPending)
                    this._checkTrackPending();
                return GLib.SOURCE_REMOVE;
            });
    }

    _checkTrackPending() {
        const pending = this._trackPending;
        if (!pending || this._destroyed)
            return;
        const now = nowMs();
        if (now - pending.at < TRACK_SWAP_DELAY_MS)
            return;
        const metadata = this._active?.metadata();
        const title = String(metadata?.title || '').trim();
        const key = trackKey(metadata);
        const titleChanged = Boolean(title && title !== pending.prevTitle);
        const keyChanged = Boolean(key && key !== pending.prevKey);
        const ready = pending.isYtMusic
            ? titleChanged
            : (titleChanged || keyChanged);
        if (ready) {
            this._completeTrackPending();
            return;
        }
        if (!pending.loadingShown)
            this._startTrackLoading();
        else if (now - pending.at >= TRACK_PENDING_TIMEOUT_MS)
            this._cancelTrackPending(false);
    }

    _completeTrackPending() {
        const pending = this._trackPending;
        if (!pending)
            return;
        this._clearTrackTimers();
        this._stopTrackLoading();
        this._trackPending = null;
        const wasShown = this._shown;
        this._trackHoldUntil = Math.max(
            this._trackHoldUntil, nowMs() + 1800);
        this._refresh(true);
        this._show('change');
        if (wasShown)
            this._animateTrackSwap(pending.direction);
    }

    _previous() {
        const player = this._active;
        if (!player || !player.canGoPrevious())
            return;
        this._beginTrackPending(-1, player);
        this._call(player, 'Previous', null,
            () => this._cancelTrackPending(false));
    }

    _nextTrack() {
        const player = this._active;
        if (!player || !player.canGoNext())
            return;
        this._beginTrackPending(1, player);
        this._call(player, 'Next', null,
            () => this._cancelTrackPending(false));
    }

    _call(player, method, params, onError = null) {
        if (!player?.proxy)
            return;
        try {
            player.proxy.call(method, params, Gio.DBusCallFlags.NONE, 1200,
                null, (proxy, result) => {
                    try {
                        proxy.call_finish(result);
                    } catch (e) {
                        debug(`${method} gagal:`, e.message);
                        if (onError)
                            onError(e);
                    }
                });
        } catch (e) {
            debug(`${method} gagal:`, e.message);
            if (onError)
                onError(e);
        }
    }

    _pollPosition() {
        const player = this._active;
        if (!player?.proxy || player.positionPending)
            return;
        const now = nowMs();
        if (now - this._lastPositionPoll < POSITION_POLL_MS)
            return;
        this._lastPositionPoll = now;
        player.positionPending = true;
        const token = player.positionToken;

        try {
            player.proxy.call(
                'org.freedesktop.DBus.Properties.Get',
                new GLib.Variant('(ss)', [PLAYER_IFACE, 'Position']),
                Gio.DBusCallFlags.NONE,
                800,
                null,
                (proxy, result) => {
                    player.positionPending = false;
                    try {
                        const value = unpack(proxy.call_finish(result), [0]);
                        if (player.positionToken === token) {
                            player.positionUs = asNumber(value[0]);
                            player.positionAt = GLib.get_monotonic_time();
                        }
                    } catch (e) {
                        // Beberapa pemutar tidak mengimplementasikan Position.
                    }
                });
        } catch (e) {
            player.positionPending = false;
        }
    }

    // ----------------------------------------------------------- album art
    _setCover(url, artKey = '') {
        const urlChanged = url !== this._artUrl;
        if (!urlChanged && artKey === this._artTrackKey)
            return;
        // Chromium/Brave sering memakai SATU berkas temp yang sama untuk
        // beberapa lagu lalu menimpanya. Jika URL-nya sama tetapi lagu
        // berganti, jangan pakai stat lama; tunggu isi berkas berubah dulu.
        const baseline = urlChanged ? '' : this._artAppliedStat;
        this._artUrl = url;
        this._artTrackKey = artKey;
        this._artToken++;
        const token = this._artToken;
        if (urlChanged)
            this._artAppliedStat = '';

        try {
            this._cover.set_style('');
        } catch (e) {
            // Abaikan.
        }
        this._coverIcon.visible = true;
        this._coverIcon.gicon = null;
        this._coverIcon.icon_name = 'audio-x-generic-symbolic';
        this._coverIcon.icon_size = 36;

        if (!url)
            return;

        if (url.startsWith('data:')) {
            this._artFromData(url, token);
            return;
        }
        if (url.startsWith('file:')) {
            this._artFromFile(url, token, 0, baseline || null);
            return;
        }
        if (url.startsWith('http://') || url.startsWith('https://'))
            this._artFromNetwork(url, token);
    }

    _artFileStat(file) {
        try {
            const info = file.query_info(
                'standard::size,time::modified,time::modified-usec',
                Gio.FileQueryInfoFlags.NONE, null);
            const size = info.get_size();
            if (size <= 0)
                return '';
            return [
                size,
                info.get_attribute_uint64('time::modified'),
                info.get_attribute_uint32('time::modified-usec'),
            ].join(':');
        } catch (e) {
            return '';
        }
    }

    _artFromFile(url, token, attempt, baseline) {
        if (token !== this._artToken || !this._coverIcon)
            return;
        const file = Gio.File.new_for_uri(url);
        const stat = this._artFileStat(file);
        if (stat && (baseline === null || stat !== baseline)) {
            this._applyArt(file, token, stat);
            return;
        }
        if (stat && baseline !== null && attempt >= 12) {
            // Berkas tidak berubah (mis. album yang sama); tampilkan yang ada.
            this._applyArt(file, token, stat);
            return;
        }
        if (!stat && attempt >= 20)
            return;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            if (token !== this._artToken || this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._artFromFile(url, token, attempt + 1, baseline);
            return GLib.SOURCE_REMOVE;
        });
    }

    _applyArt(file, token, stat = '') {
        if (token !== this._artToken || !this._coverIcon)
            return;
        this._artAppliedStat = stat || this._artFileStat(file);
        let contents = null;
        try {
            const [, data] = file.load_contents(null);
            if (data && data.length > 0)
                contents = data;
        } catch (e) {
            contents = null;
        }
        if (contents) {
            // Simpan salinan ber-hash agar URL CSS selalu unik untuk cover
            // baru (termasuk saat Chromium menimpa berkas temp yang sama).
            const key = `${this._artUrl}|${this._artAppliedStat}|${contents.length}`;
            const cached = this._cacheFileFor(key);
            if (!cached.query_exists(null)) {
                try {
                    this._writeCache(cached, contents);
                } catch (e) {
                    // Tetap coba berkas asli di bawah.
                }
            }
            const target = cached.query_exists(null) ? cached : file;
            try {
                const uri = target.get_uri();
                this._cover.set_style(
                    `background-image: url("${uri}"); ` +
                    'background-size: cover; background-position: center;');
                this._coverIcon.visible = false;
                if (typeof this._cover.queue_redraw === 'function')
                    this._cover.queue_redraw();
                return;
            } catch (e) {
                // Jatuh ke ikon biasa kalau style gagal dipasang.
            }
        }
        try {
            this._cover.set_style('');
        } catch (e) {
            // Abaikan.
        }
        this._coverIcon.visible = true;
        this._coverIcon.icon_name = null;
        this._coverIcon.icon_size = 52;
        this._coverIcon.gicon = new Gio.FileIcon({file});
    }

    _artFromData(url, token) {
        const cached = this._cacheFileFor(url);
        if (cached.query_exists(null)) {
            this._applyArt(cached, token);
            return;
        }

        const comma = url.indexOf(',');
        if (comma < 0)
            return;
        const header = url.slice(5, comma);
        if (!header.includes(';base64'))
            return;

        try {
            const data = GLib.base64_decode(url.slice(comma + 1));
            if (!data || data.length === 0 || data.length > MAX_ART_BYTES)
                return;
            this._writeCache(cached, data);
            this._applyArt(cached, token);
        } catch (e) {
            debug('art data gagal:', e.message);
        }
    }

    _artFromNetwork(url, token) {
        const cached = this._cacheFileFor(url);
        if (cached.query_exists(null)) {
            this._applyArt(cached, token);
            return;
        }

        let session = this._soup;
        if (!session) {
            try {
                session = new Soup.Session({
                    timeout: 10,
                    user_agent: 'PowerTools/1.0 (GNOME Shell)',
                });
            } catch (e) {
                debug('Soup tidak tersedia:', e.message);
                return;
            }
            this._soup = session;
        }

        let message = null;
        try {
            message = Soup.Message.new('GET', url);
        } catch (e) {
            return;
        }
        if (!message)
            return;

        session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, null,
            (soup, result) => {
                if (token !== this._artToken)
                    return;
                let bytes = null;
                try {
                    bytes = soup.send_and_read_finish(result);
                } catch (e) {
                    debug('unduh art gagal:', e.message);
                    return;
                }
                const status = message.get_status();
                if (status < 200 || status >= 300)
                    return;
                if (!bytes || bytes.get_size() === 0 ||
                    bytes.get_size() > MAX_ART_BYTES)
                    return;
                try {
                    this._writeCache(cached, bytes.get_data());
                } catch (e) {
                    debug('simpan art gagal:', e.message);
                }
                this._applyArt(cached, token);
            });
    }

    _cacheFileFor(url) {
        let hash = '';
        try {
            hash = GLib.compute_checksum_for_string(
                GLib.ChecksumType.SHA1, url, -1) ?? '';
        } catch (e) {
            hash = '';
        }
        if (!hash)
            hash = String(Date.now());
        return Gio.File.new_for_path(
            GLib.build_filenamev([this._artDir, hash]));
    }

    _writeCache(file, data) {
        try {
            GLib.mkdir_with_parents(this._artDir, 0o700);
        } catch (e) {
            // Direktori sudah ada atau tidak bisa dibuat; biarkan gagal di bawah.
        }
        file.replace_contents(
            data,
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION |
                Gio.FileCreateFlags.PRIVATE,
            null);
    }

    _scheduleArtPrune() {
        this._pruneId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._pruneId = 0;
            this._pruneArtCache();
            return GLib.SOURCE_REMOVE;
        });
    }

    _pruneArtCache() {
        const dir = Gio.File.new_for_path(this._artDir);
        let enumerator = null;
        try {
            enumerator = dir.enumerate_children(
                'standard::name,time::modified',
                Gio.FileQueryInfoFlags.NONE,
                null);
        } catch (e) {
            return;
        }

        const cutoff = Date.now() / 1000 - ART_MAX_AGE_DAYS * 86400;
        try {
            let info;
            while ((info = enumerator.next_file(null)) !== null) {
                if (info.get_attribute_uint64('time::modified') > cutoff)
                    continue;
                try {
                    dir.get_child(info.get_name()).delete(null);
                } catch (e) {
                    // Berkas mungkin sedang dipakai; coba lagi lain waktu.
                }
            }
        } catch (e) {
            // Enumerasi gagal di tengah jalan: tidak fatal.
        }
        try {
            enumerator.close(null);
        } catch (e) {
            // Abaikan.
        }
    }

    // --------------------------------------------------------------- bersihkan
    destroy() {
        this._destroyed = true;

        this._cancelHover();
        if (this._hoverWatch) {
            GLib.source_remove(this._hoverWatch);
            this._hoverWatch = 0;
        }
        this._stopUiTimer();
        if (this._eqTimer) {
            GLib.source_remove(this._eqTimer);
            this._eqTimer = 0;
        }
        if (this._trackDelayTimer) {
            GLib.source_remove(this._trackDelayTimer);
            this._trackDelayTimer = 0;
        }
        if (this._trackLoadingTimer) {
            GLib.source_remove(this._trackLoadingTimer);
            this._trackLoadingTimer = 0;
        }
        if (this._widthAnimId) {
            GLib.source_remove(this._widthAnimId);
            this._widthAnimId = 0;
        }
        if (this._compactTuckAnimId) {
            GLib.source_remove(this._compactTuckAnimId);
            this._compactTuckAnimId = 0;
        }
        if (this._pruneId) {
            GLib.source_remove(this._pruneId);
            this._pruneId = 0;
        }

        for (const [object, id] of this._signalIds) {
            try {
                object.disconnect(id);
            } catch (e) {
                // Objek sudah hilang.
            }
        }
        this._signalIds = [];

        for (const id of this._settingsIds) {
            try {
                this._settings.disconnect(id);
            } catch (e) {
                // Abaikan.
            }
        }
        this._settingsIds = [];

        if (this._nameOwnerId && Gio.DBus.session) {
            try {
                Gio.DBus.session.signal_unsubscribe(this._nameOwnerId);
            } catch (e) {
                // Abaikan.
            }
            this._nameOwnerId = 0;
        }

        for (const player of this._players.values()) {
            if (player.proxy) {
                if (player.propsChangedId)
                    player.proxy.disconnect(player.propsChangedId);
                if (player.signalId)
                    player.proxy.disconnect(player.signalId);
            }
        }
        this._players.clear();
        this._active = null;

        if (this._soup) {
            try {
                this._soup.abort();
            } catch (e) {
                // Abaikan.
            }
            this._soup = null;
        }

        if (this._island) {
            try {
                Main.layoutManager.removeChrome(this._island);
            } catch (e) {
                // Abaikan.
            }
            this._island.destroy();
            this._island = null;
        }

        if (this._theme && this._stylesheet) {
            try {
                this._theme.unload_stylesheet(this._stylesheet);
            } catch (e) {
                // Abaikan.
            }
        }
        this._theme = null;
        this._stylesheet = null;

        debug('dibersihkan');
    }
}