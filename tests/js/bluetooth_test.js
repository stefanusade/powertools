// SPDX-License-Identifier: MIT
import {
    bluetoothIconName,
    parseBluetoothDevices,
} from '../../gnome-extension/powertools@local/bluetooth.js';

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

const objects = {
    '/org/bluez/hci0/dev_AA': {
        'org.bluez.Device1': {
            Connected: true, Alias: 'Headphone', Name: 'WH-1000XM5',
        },
        'org.bluez.Battery1': {Percentage: 73},
    },
    '/org/bluez/hci0/dev_BB': {
        'org.bluez.Device1': {Connected: true, Name: 'Mouse'},
        'org.bluez.Battery1': {Percentage: 12},
    },
    '/org/bluez/hci0/dev_CC': {
        'org.bluez.Device1': {Connected: false, Name: 'Off'}, 
        'org.bluez.Battery1': {Percentage: 100},
    },
    '/org/bluez/hci0/dev_DD': {
        'org.bluez.Device1': {Connected: true, Name: 'Phone'},
    },
    '/org/bluez/hci0': {
        'org.bluez.Adapter1': {Powered: true},
    },
};
const devices = parseBluetoothDevices(objects);
equal('dua device dengan baterai', devices.map(d => d.name),
    ['Headphone', 'Mouse']);
equal('persentase angka', devices.map(d => d.percent), [73, 12]);
equal('tanpa baterai dilewati', devices.some(d => d.name === 'Phone'), false);
equal('putus dilewati', devices.some(d => d.name === 'Off'), false);
equal('objek kosong', parseBluetoothDevices(null), []);
equal('clamp persen', parseBluetoothDevices({
    '/x': {
        'org.bluez.Device1': {Connected: true, Name: 'X'},
        'org.bluez.Battery1': {Percentage: 150},
    },
})[0].percent, 100);
equal('icon dari BlueZ', bluetoothIconName('audio-headphones'),
    'audio-headphones-symbolic');
equal('alias headset', bluetoothIconName('audio-headset'),
    'audio-headphones-symbolic');
equal('icon fallback kosong', bluetoothIconName(''),
    'bluetooth-active-symbolic');
equal('icon tak dikenal tetap simbolik', bluetoothIconName('unknown-device'),
    'unknown-device-symbolic');

if (failures > 0) {
    printerr(`${failures} pemeriksaan gagal`);
    imports.system.exit(1);
}
print('bluetooth.js: semua pemeriksaan lolos');
