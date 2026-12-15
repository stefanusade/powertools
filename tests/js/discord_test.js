// SPDX-License-Identifier: MIT
//
// Uji logika opsi Listening to Discord tanpa GNOME Shell:
// `gjs -m tests/js/discord_test.js`.

import {
    discordActivityVerb,
    discordOptionFor,
    discordOptionLabel,
} from '../../gnome-extension/powertools@local/discord_option.js';

let failures = 0;

function check(name, condition, detail = '') {
    if (condition)
        return;
    failures++;
    printerr(`GAGAL ${name}${detail ? `: ${detail}` : ''}`);
}

function equal(name, actual, expected) {
    check(name, JSON.stringify(actual) === JSON.stringify(expected),
        `${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
}

const now = 1_700_000_000_000;
const base = {
    enabled: true,
    connected: true,
    selected: null,
    candidates: [{
        owner: 'org.mpris.MediaPlayer2.spotify',
        source: 'spotify',
        key: 'k1',
        expiresAt: now + 120_000,
    }],
};

const offered = discordOptionFor(base, 'org.mpris.MediaPlayer2.spotify', now);
equal('kandidat ditampilkan', offered.visible, true);
equal('kandidat belum aktif', offered.active, false);
check('kandidat dikembalikan', offered.candidate !== null);

equal('kandidat kedaluwarsa disembunyikan',
    discordOptionFor(base, 'org.mpris.MediaPlayer2.spotify',
        now + 120_001).visible, false);

const unseen = {
    ...base,
    candidates: [{
        owner: 'org.mpris.MediaPlayer2.spotify',
        source: 'spotify',
        key: 'k1',
        expiresAt: 0,
    }],
};
equal('kandidat belum terlihat tetap tersedia',
    discordOptionFor(unseen, 'org.mpris.MediaPlayer2.spotify',
        now + 999_999).visible, true);

equal('pemutar lain tidak melihat kandidat',
    discordOptionFor(base, 'org.mpris.MediaPlayer2.brave', now).visible, false);

equal('Discord tidak terhubung menyembunyikan opsi',
    discordOptionFor({...base, connected: false},
        'org.mpris.MediaPlayer2.spotify', now).visible, false);

equal('modul mati menyembunyikan opsi',
    discordOptionFor({...base, enabled: false},
        'org.mpris.MediaPlayer2.spotify', now).visible, false);

const selectedState = {
    enabled: true,
    connected: true,
    selected: {
        owner: 'org.mpris.MediaPlayer2.spotify',
        source: 'spotify',
        key: 'k1',
    },
    candidates: [],
};
const active = discordOptionFor(selectedState,
    'org.mpris.MediaPlayer2.spotify', now);
equal('target terpilih tetap ditampilkan', active.visible, true);
equal('target terpilih ditandai aktif', active.active, true);

equal('kandidat baru menang atas penanda aktif',
    discordOptionFor({...base, selected: selectedState.selected},
        'org.mpris.MediaPlayer2.spotify', now).active, false);

equal('sumber kandidat dikembalikan',
    offered.source, 'spotify');
equal('sumber target terpilih dikembalikan',
    active.source, 'spotify');

equal('Spotify memakai Listening', discordActivityVerb('spotify'), 'Listening');
equal('YouTube Music memakai Listening',
    discordActivityVerb('youtube-music'), 'Listening');
equal('YouTube memakai Watching',
    discordActivityVerb('youtube'), 'Watching');
equal('Netflix memakai Watching',
    discordActivityVerb('netflix'), 'Watching');
equal('sumber tak dikenal memakai Listening',
    discordActivityVerb('vlc'), 'Listening');
equal('label Spotify', discordOptionLabel('Listening', false),
    'Listening to Discord');
equal('label Netflix', discordOptionLabel('Watching', false),
    'Watching on Discord');
equal('label aktif', discordOptionLabel('Listening', true),
    'Listening to Discord ✓');
equal('label Netflix aktif', discordOptionLabel('Watching', true),
    'Watching on Discord ✓');

if (failures > 0) {
    printerr(`${failures} pemeriksaan gagal`);
    imports.system.exit(1);
}
print('discord_option.js: semua pemeriksaan lolos');
