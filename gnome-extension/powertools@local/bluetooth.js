// SPDX-License-Identifier: MIT
//
// Parser murni untuk objek BlueZ (org.bluez) dari GetManagedObjects.
// Tanpa gi:// supaya bisa diuji dengan `gjs -m`.

/**
 * Ambil perangkat Bluetooth yang terhubung dan punya persentase baterai.
 *
 * @param {object} objects hasil unpack GetManagedObjects BlueZ.
 * @returns {Array<{path: string, name: string, percent: number}>}
 */
export function parseBluetoothDevices(objects) {
    const devices = [];
    if (!objects || typeof objects !== 'object')
        return devices;

    for (const [path, interfaces] of Object.entries(objects)) {
        if (!interfaces || typeof interfaces !== 'object')
            continue;
        const device = interfaces['org.bluez.Device1'];
        if (!device || device.Connected !== true)
            continue;
        const battery = interfaces['org.bluez.Battery1'];
        if (!battery || battery.Percentage === undefined ||
            battery.Percentage === null) {
            continue;
        }
        const percent = Number(battery.Percentage);
        if (!Number.isFinite(percent))
            continue;
        const name = String(
            device.Alias || device.Name || device.Address || path).trim();
        if (!name)
            continue;
        devices.push({
            path: String(path),
            name,
            percent: Math.max(0, Math.min(100, Math.round(percent))),
        });
    }
    devices.sort((a, b) => a.name.localeCompare(b.name));
    return devices;
}
