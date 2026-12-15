// SPDX-License-Identifier: MIT
//
// Logika kecil untuk opsi "Listening to Discord"/"Watching on Discord" di
// dynamic island. Dipisah dan murni (tanpa gi://) supaya bisa diuji dengan
// `gjs -m`.

const WATCHING_SOURCES = new Set(['youtube', 'netflix']);

/**
 * Kata kerja activity Discord untuk sumber MPRIS.
 *
 * Sama dengan aturan service Python: Spotify/YouTube Music "Listening",
 * YouTube/Netflix "Watching"; sumber lain mengikuti jenis musik (Listening).
 *
 * @param {string} source kunci sumber, mis. "spotify", "youtube-music".
 * @returns {string} "Listening" atau "Watching".
 */
export function discordActivityVerb(source) {
    const key = String(source ?? '').trim().toLowerCase();
    return WATCHING_SOURCES.has(key) ? 'Watching' : 'Listening';
}

/**
 * Label tombol opt-in sesuai sumber dan statusnya.
 *
 * @param {string} verb hasil discordActivityVerb().
 * @param {boolean} active true bila pemutar ini sudah menjadi target aktif.
 * @returns {string}
 */
export function discordOptionLabel(verb, active = false) {
    const base = verb === 'Watching'
        ? 'Watching on Discord'
        : 'Listening to Discord';
    return active ? `${base} ✓` : base;
}

/**
 * Tentukan apakah opsi Listening to/Watching ditampilkan untuk pemutar ini.
 *
 * @param {object|null} state state dari GetDiscordState milik service.
 * @param {string} owner nama bus MPRIS pemutar tab aktif.
 * @param {number} [now] waktu sekarang dalam milidetik epoch.
 * @returns {{visible: boolean, active: boolean, candidate: object|null,
 *            source: string}}
 */
export function discordOptionFor(state, owner, now = Date.now()) {
    if (!state || !state.enabled || !state.connected || !owner) {
        return {visible: false, active: false, candidate: null, source: ''};
    }

    const candidates = Array.isArray(state.candidates)
        ? state.candidates
        : [];
    const candidate = candidates.find(item => {
        if (!item || item.owner !== owner)
            return false;
        const expiresAt = Number(item.expiresAt ?? 0);
        // expiresAt = 0 berarti opsi sudah tersedia tetapi belum pernah
        // ditampilkan; hitung mundur 2 menit baru dimulai setelah terlihat.
        return expiresAt <= 0 || expiresAt > now;
    }) ?? null;
    if (candidate) {
        return {
            visible: true,
            active: false,
            candidate,
            source: String(candidate.source ?? ''),
        };
    }

    const selected = state.selected && state.selected.owner === owner
        ? state.selected
        : null;
    if (selected) {
        return {
            visible: true,
            active: true,
            candidate: null,
            source: String(selected.source ?? ''),
        };
    }

    return {visible: false, active: false, candidate: null, source: ''};
}
