"""Uji state launcher: draft bertahan saat hide, reset setelah aksi/batal."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

try:
    import gi

    gi.require_version("Gtk", "4.0")
    gi.require_version("Gdk", "4.0")
    from gi.repository import Gdk

    from powertools import config
    from powertools.apps import UsageStore
    from powertools.store import ClipStore
    from powertools.ui_launcher import LauncherWindow, Result

    GTK_READY = True
except Exception:  # pragma: no cover - lingkungan tanpa GTK/display
    GTK_READY = False


class _FakeApp:
    def __init__(self) -> None:
        self.hidden = 0
        self.actions: list[str] = []

    def window_hidden(self, _window) -> None:
        self.hidden += 1

    def action_clipboard(self) -> None:
        self.actions.append("clipboard")


def _make_window(testcase):
    tmp = tempfile.TemporaryDirectory(prefix="powertools-launcher-")
    testcase.addCleanup(tmp.cleanup)
    root = Path(tmp.name)
    cfg = config.Config(root / "config.json")
    usage = UsageStore(root / "usage.json")
    store = ClipStore(root / "clipboard.jsonl", root / "state.json")
    app = _FakeApp()
    window = LauncherWindow(None, usage, cfg, store)
    window._app = app
    testcase.addCleanup(window.destroy)
    return window, app


@unittest.skipUnless(GTK_READY, "GTK 4 tidak tersedia")
class LauncherDraftTests(unittest.TestCase):
    def test_draft_bertahan_setelah_hide_dan_dibuka_lagi(self):
        window, app = _make_window(self)
        window.show_window()
        window._entry.set_text("123+231")
        self.assertEqual(window._results[0].title, "354")

        # Fokus hilang / klik di luar area aplikasi.
        window.hide_window()
        self.assertGreaterEqual(app.hidden, 1)

        window.show_window()
        self.assertEqual(window._entry.get_text(), "123+231")
        self.assertEqual(window._results[0].kind, "calc")
        self.assertEqual(window._results[0].title, "354")

    def test_teks_lama_terseleksi_saat_fokus_kembali(self):
        window, _app = _make_window(self)
        window.show_window()
        window._entry.set_text("123+231")
        window.hide_window()
        window.show_window()
        window._focus_entry()
        bounds = window._entry.get_selection_bounds()
        self.assertEqual(tuple(bounds), (0, len("123+231")))

    def test_escape_membatalkan_dan_mengosongkan_draft(self):
        window, _app = _make_window(self)
        window.show_window()
        window._entry.set_text("123+231")
        handled = window._on_key_pressed(None, Gdk.KEY_Escape, 0, 0)
        self.assertTrue(handled)
        self.assertFalse(window.get_visible())
        self.assertEqual(window._entry.get_text(), "")

        window.show_window()
        self.assertEqual(window._entry.get_text(), "")

    def test_ctrl_u_menghapus_query_tanpa_menutup(self):
        window, _app = _make_window(self)
        window.show_window()
        window._entry.set_text("123+231")
        handled = window._on_key_pressed(
            None, Gdk.KEY_u, 0, Gdk.ModifierType.CONTROL_MASK
        )
        self.assertTrue(handled)
        self.assertEqual(window._entry.get_text(), "")
        self.assertTrue(window.get_visible())

    def test_aksi_berhasil_mengosongkan_draft_saat_dibuka_lagi(self):
        window, app = _make_window(self)
        window.show_window()
        window._entry.set_text("clipboard")
        window._execute(
            Result(
                kind="action",
                title="Riwayat Clipboard",
                subtitle="",
                icon="",
                value="clipboard",
            )
        )
        self.assertEqual(app.actions, ["clipboard"])
        self.assertFalse(window.get_visible())

        window.show_window()
        self.assertEqual(window._entry.get_text(), "")


if __name__ == "__main__":
    unittest.main()
