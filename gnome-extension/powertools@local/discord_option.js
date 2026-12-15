// SPDX-License-Identifier: MIT
//
// Logika kecil untuk opsi "Listening to Discord" di dynamic island.
// Dipisah dan murni (tanpa gi://) supaya bisa diuji dengan `gjs -m`.

/**
 * Tentukan apakah opsi Listening to ditampilkan untuk pemutar ini.
 *
 * @param {object|null} state state dari GetDiscordState milik service.
 * @param {string} owner nama bus MPRIS pemutar tab aktif.
 * @param {number} [now] waktu sekarang dalam milidetik epoch.
 * @returns {{visible: boolean, active: boolean, candidate: object|null}}
 */
export function discordOptionFor(state, owner, now = Date.now()) {
    if (!state || !state.enabled || !state.connected || !owner)
        return {visible: false, active: false, candidate: null};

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
    if (candidate)
        return {visible: true, active: false, candidate};

    const selected = state.selected && state.selected.owner === owner
        ? state.selected
        : null;
    if (selected)
        return {visible: true, active: true, candidate: null};

    return {visible: false, active: false, candidate: null};
}
