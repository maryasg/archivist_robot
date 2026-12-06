"""Small browser regression suite for the actual local application.

Install: pip install -r tests/requirements.txt
         python -m playwright install chromium
Run:     python tests/browser_smoke.py

Optional: PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/chromium
          WALLS_LAB_BASE_URL=https://OWNER.github.io/REPOSITORY/
No camera stream is fabricated. The AR test checks pending/denied permission
handling only; recognition of a physical target must be checked on a phone.
"""

from __future__ import annotations

import base64
import functools
import http.server
import io
import json
import os
import struct
import threading
import unittest
import urllib.parse
import wave
import zlib

from playwright.sync_api import expect, sync_playwright

from test_static_site import QuietHandler, ROOT


ARTIFACTS = ROOT / "tests" / "artifacts"


def transparent_png() -> bytes:
    """A tiny transparent image fixture, made without third-party packages."""
    width, height = 64, 32
    rows = bytearray()
    for y in range(height):
        rows.append(0)
        for x in range(width):
            rows.extend((43, 109, 83, 255 if 8 < x < 55 and 4 < y < 30 else 0))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">2I5B", width, height, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(bytes(rows))) + chunk(b"IEND", b"")


def silent_wav(seconds: int = 8) -> bytes:
    """A real PCM WAV fixture; playback is never replaced with a media mock."""
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(8000)
        audio.writeframes(b"\0\0" * 8000 * seconds)
    return buffer.getvalue()


class BrowserSmoke(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        cls.server = None
        if os.environ.get("WALLS_LAB_BASE_URL"):
            cls.base = os.environ["WALLS_LAB_BASE_URL"].rstrip("/") + "/"
        else:
            # The parent directory intentionally serves a project subpath.
            # This catches links that would break on USER.github.io/REPOSITORY/.
            handler = functools.partial(QuietHandler, directory=str(ROOT.parent))
            cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
            cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
            cls.thread.start()
            cls.base = f"http://127.0.0.1:{cls.server.server_port}/{ROOT.name}/"
        cls.playwright = sync_playwright().start()
        options = {
            "headless": True,
            "args": ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
        }
        if os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"):
            options["executable_path"] = os.environ["PLAYWRIGHT_CHROMIUM_EXECUTABLE"]
        try:
            cls.browser = cls.playwright.chromium.launch(**options)
        except Exception as error:
            cls.playwright.stop()
            if cls.server:
                cls.server.shutdown()
                cls.server.server_close()
            raise RuntimeError(
                "BLOCKED: Chromium could not start. These browser checks have NOT passed. "
                "Install a browser with `python -m playwright install chromium` or set "
                "PLAYWRIGHT_CHROMIUM_EXECUTABLE to a working executable."
            ) from error

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()
        if cls.server:
            cls.server.shutdown()
            cls.server.server_close()

    def setUp(self):
        self.contexts = []

    def tearDown(self):
        for context in self.contexts:
            context.close()

    def page(self, **context_options):
        context = self.browser.new_context(**context_options)
        self.contexts.append(context)
        external = []
        errors = []
        local_origin = urllib.parse.urlsplit(self.base).netloc

        def observe_request(request):
            url = urllib.parse.urlsplit(request.url)
            if url.scheme in {"http", "https"} and url.netloc != local_origin:
                external.append(request.url)

        def restrict_network(route):
            url = urllib.parse.urlsplit(route.request.url)
            if url.scheme in {"http", "https"} and url.netloc != local_origin:
                route.abort("blockedbyclient")
            else:
                route.continue_()

        context.on("request", observe_request)
        context.route("**/*", restrict_network)
        page = context.new_page()
        page.set_default_timeout(15000)
        page.on("pageerror", lambda error: errors.append(str(error)))

        def observe_console(message):
            if message.type == "error" and not message.location.get("url", "").endswith("/favicon.ico"):
                errors.append(message.text)

        page.on("console", observe_console)
        return page, errors, external

    def open_lab(self, page):
        page.goto(self.base + "index.html", wait_until="networkidle")
        page.wait_for_function("Boolean(window.wallsLab)", timeout=30000)
        expect(page.locator("#scene-loading")).to_be_hidden()
        expect(page.locator("#scene-error")).to_be_hidden()
        expect(page.locator("#scene canvas")).to_be_visible()

    def test_layout_upload_persistence_and_project_roundtrip(self):
        page, errors, external = self.page(viewport={"width": 1440, "height": 1000}, accept_downloads=True)
        self.open_lab(page)
        # v02 selects the first episode and therefore its layer on startup.
        self.assertEqual(page.evaluate("wallsLab.getState().selected"), 0)
        expect(page.locator("#episodes-editor .ep-row-select").first).to_have_attribute("aria-pressed", "true")
        canvas = page.locator("#scene canvas")
        box = canvas.bounding_box()
        self.assertGreater(box["width"], 350)
        self.assertGreater(box["height"], 450)

        # Sample the real WebGL framebuffer. A merely present/blank canvas is not
        # a successful 3D load, even when all controls happen to work.
        colors = canvas.evaluate("""canvas => {
            const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
            if (!gl) return [];
            const colors = new Set();
            const pixel = new Uint8Array(4);
            for (let iy = 1; iy < 10; iy++) for (let ix = 1; ix < 10; ix++) {
                gl.readPixels(Math.floor(canvas.width * ix / 10), Math.floor(canvas.height * iy / 10), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
                colors.add(Array.from(pixel).join(','));
            }
            return [...colors];
        }""")
        self.assertGreater(len(colors), 4, "The rendered frame is blank or almost uniform")

        page.locator('[data-gap="30"]').click()
        expect(page.locator("#base-depth")).to_have_text("135 см")
        expect(page.locator("#base-area")).to_have_text("1,69 м²")
        self.assertEqual(page.evaluate("wallsLab.getSnapshot().layout.depthCm"), 135)
        page.get_by_role("button", name="Слева", exact=True).click()
        self.assertLess(page.evaluate("wallsLab.getSnapshot().camera.position[0]"), 0)
        page.get_by_role("button", name="Скрыть все", exact=True).click()
        expect(page.locator("#visible-count")).to_have_text("0")
        self.assertEqual(page.evaluate("wallsLab.getSnapshot().layers.filter(x => x.visible).length"), 0)
        page.get_by_role("button", name="Показать все", exact=True).click()
        expect(page.locator("#visible-count")).to_have_text("5")

        page.locator("#episodes-editor .ep-row-select").nth(4).click()
        page.get_by_role("button", name="Настроить слой Современность", exact=True).click()
        page.locator("#upload-selected").set_input_files({"name": "qa-cutout.png", "mimeType": "image/png", "buffer": transparent_png()})
        expect(page.locator("#selected-file")).to_have_text("qa-cutout.png")
        for selector, value in [("#layer-height", "24"), ("#layer-y", "-2")]:
            page.locator(selector).fill(value)
            page.locator(selector).press("Tab")
        self.assertEqual(page.evaluate("wallsLab.getSnapshot().layers[4].elevationCm"), -2)
        self.assertEqual(page.evaluate("wallsLab.getSnapshot().layers[4].heightCm"), 24)
        # Autostorage intentionally debounces rapid field edits by 220 ms.
        page.wait_for_timeout(500)
        page.reload(wait_until="networkidle")
        page.wait_for_function("Boolean(window.wallsLab)")
        self.assertEqual(page.evaluate("wallsLab.getState().selected"), 0)
        # Select the saved image explicitly; the episode player does not restore
        # the inspector's previous layer as its initial episode selection.
        page.locator("#episodes-editor .ep-row-select").nth(4).click()
        expect(page.locator("#selected-file")).to_have_text("qa-cutout.png")
        expect(page.locator("#gap-number")).to_have_value("30")
        expect(page.locator("#layer-y")).to_have_value("-2")
        self.assertEqual(page.evaluate("wallsLab.getSnapshot().layers[4].elevationCm"), -2)

        with page.expect_download() as transfer:
            page.get_by_role("button", name="Сохранить проект", exact=True).click()
        project_path = ARTIFACTS / "roundtrip.json"
        transfer.value.save_as(project_path)
        project = json.loads(project_path.read_text(encoding="utf-8"))
        self.assertEqual(project["format"], "walls-lab-project")
        self.assertEqual(project["version"], 2)
        self.assertEqual(len(project["assets"]), 1)
        self.assertTrue(project["assets"][0]["data"].startswith("data:image/png;base64,"))
        page.locator('[data-gap="9"]').click()
        page.get_by_role("button", name="Скрыть все", exact=True).click()
        page.locator("#import-project").set_input_files(project_path)
        expect(page.locator("#status")).to_have_text("Проект открыт")
        expect(page.locator("#gap-number")).to_have_value("30")
        expect(page.locator("#visible-count")).to_have_text("5")
        expect(page.locator("#selected-file")).to_have_text("qa-cutout.png")
        page.locator("#import-project").set_input_files({"name": "bad.json", "mimeType": "application/json", "buffer": b'{"wrong":true}'})
        expect(page.locator("#status")).to_contain_text("Не удалось открыть проект")
        expect(page.locator("#gap-number")).to_have_value("30")
        page.screenshot(path=str(ARTIFACTS / "desktop.png"), full_page=True)
        self.assertEqual(external, [], f"Unexpected runtime network requests: {external}")
        self.assertEqual(errors, [], f"Browser errors: {errors}")

    def test_episode_audio_regions_roundtrip_and_visitor(self):
        page, errors, external = self.page(viewport={"width": 1440, "height": 1000}, accept_downloads=True)
        self.open_lab(page)
        panel = page.locator("#episodes-editor")
        expect(panel.locator(".ep-row")).to_have_count(5)
        episodes = page.evaluate("wallsLab.getState().episodes")
        first, second = episodes[:2]
        page.locator("#upload-selected").set_input_files({"name": "episode-houses.png", "mimeType": "image/png", "buffer": transparent_png()})
        expect(page.locator("#selected-file")).to_have_text("episode-houses.png")

        def mark_house(points):
            photo = panel.locator(".ep-photo")
            expect(photo).to_be_visible()
            panel.get_by_role("button", name="Отметить дом", exact=True).click()
            done = panel.get_by_role("button", name="Готово", exact=True)
            expect(done).to_be_disabled()
            box = photo.bounding_box()
            for u, v in points:
                photo.click(position={"x": box["width"] * u, "y": box["height"] * v})
            expect(done).to_be_enabled()
            done.click()
            expect(panel.locator(".ep-region-badge")).to_have_text("Дом отмечен")
            expect(panel.locator(".ep-overlay polygon")).to_have_count(1)
            actual = page.evaluate("wallsLab.getState().episodes.find(ep => ep.id === wallsLab.getPlayback().episodeId).region.points")
            self.assertEqual(len(actual), len(points))
            for saved, expected in zip(actual, points):
                for coordinate, wanted in zip(saved, expected):
                    self.assertAlmostEqual(coordinate, wanted, delta=0.01)
            return actual

        first_region = mark_house([(0.15, 0.2), (0.45, 0.2), (0.45, 0.85), (0.15, 0.85)])
        first_wav, second_wav = silent_wav(8), silent_wav(9)
        panel.locator(".ep-file-input").set_input_files({"name": "episode-one.wav", "mimeType": "audio/wav", "buffer": first_wav})
        expect(panel.locator(".ep-file-name")).to_have_text("episode-one.wav")
        panel.locator(".ep-row-play").first.click()
        page.wait_for_function("wallsLab.getPlayback().status === 'playing'")
        self.assertEqual(page.evaluate("wallsLab.getPlayback().episodeId"), first["id"])

        # Two episodes can describe different houses in the same image. Selecting
        # the second must stop the first recording before changing its contour.
        panel.locator(".ep-row-select").nth(1).click()
        self.assertEqual(page.evaluate("wallsLab.getPlayback().episodeId"), second["id"])
        self.assertEqual(page.evaluate("wallsLab.getPlayback().mode"), "single")
        self.assertTrue(panel.locator("audio").evaluate("audio => audio.paused"))
        panel.locator(".ep-select").select_option(first["layerId"])
        second_region = mark_house([(0.55, 0.2), (0.85, 0.2), (0.85, 0.85), (0.55, 0.85)])
        panel.locator(".ep-file-input").set_input_files({"name": "episode-two.wav", "mimeType": "audio/wav", "buffer": second_wav})
        expect(panel.locator(".ep-file-name")).to_have_text("episode-two.wav")
        panel.locator(".ep-row-play").nth(1).click()
        page.wait_for_function("wallsLab.getPlayback().status === 'playing'")
        self.assertEqual(page.evaluate("wallsLab.getPlayback().episodeId"), second["id"])
        self.assertEqual(page.evaluate("wallsLab.getSnapshot().activeRegion.points"), second_region)
        self.assertEqual(page.evaluate("[...document.querySelectorAll('audio')].filter(audio => !audio.paused).length"), 1)
        panel.get_by_role("button", name="Пауза", exact=True).click()
        page.wait_for_function("wallsLab.getPlayback().status === 'paused'")
        self.assertTrue(panel.locator("audio").evaluate("audio => audio.paused"))

        with page.expect_download() as transfer:
            page.get_by_role("button", name="Сохранить проект", exact=True).click()
        project_path = ARTIFACTS / "episodes-v02-roundtrip.json"
        transfer.value.save_as(project_path)
        project = json.loads(project_path.read_text(encoding="utf-8"))
        self.assertEqual(project["version"], 2)
        expected_regions = {first["id"]: first_region, second["id"]: second_region}
        for episode in project["settings"]["episodes"][:2]:
            self.assertEqual(episode["region"]["points"], expected_regions[episode["id"]])
            self.assertEqual(episode["layerId"], first["layerId"])
        assets = {asset["id"]: asset for asset in project["assets"]}
        self.assertIn(first["layerId"], assets)
        for episode_id, expected_audio in [(first["id"], first_wav), (second["id"], second_wav)]:
            encoded_audio = assets["episode:" + episode_id]["data"]
            self.assertTrue(encoded_audio.startswith("data:audio/wav;base64,"))
            self.assertEqual(base64.b64decode(encoded_audio.split(",", 1)[1]), expected_audio)

        # Mutate both kinds of data before importing, so retaining the current
        # in-memory project cannot make the round-trip checks pass accidentally.
        panel.get_by_role("button", name="Убрать аудио", exact=True).click()
        expect(panel.locator(".ep-file-name")).to_have_text("У этого эпизода пока нет аудио.")
        panel.get_by_role("button", name="Изменить контур дома", exact=True).click()
        panel.get_by_role("button", name="Сбросить контур", exact=True).click()
        expect(panel.get_by_role("button", name="Готово", exact=True)).to_be_disabled()
        panel.get_by_role("button", name="Отмена", exact=True).click()
        self.assertIsNone(page.evaluate("id => wallsLab.getState().episodes.find(ep => ep.id === id).region", second["id"]))
        page.wait_for_function("""id => {
            const key = 'walls-lab:v1:' + location.pathname.replace(/[^/]*$/, '');
            const saved = JSON.parse(localStorage.getItem(key) || 'null');
            return saved?.episodes?.find(ep => ep.id === id)?.region === null;
        }""", arg=second["id"])
        page.locator("#import-project").set_input_files(project_path)
        expect(page.locator("#status")).to_have_text("Проект открыт")
        expect(panel.locator(".ep-file-name")).to_have_text("episode-two.wav")
        expect(panel.locator(".ep-overlay polygon")).to_have_count(1)
        restored = page.evaluate("wallsLab.getState()")
        for episode in restored["episodes"][:2]:
            self.assertEqual(episode["region"]["points"], expected_regions[episode["id"]])
            self.assertIn("episode:" + episode["id"], restored["assets"])
        page.wait_for_function("""id => {
            const key = 'walls-lab:v1:' + location.pathname.replace(/[^/]*$/, '');
            const saved = JSON.parse(localStorage.getItem(key) || 'null');
            return saved?.episodes?.find(ep => ep.id === id)?.region?.points?.length === 4;
        }""", arg=second["id"])

        page.goto(self.base + "ar.html", wait_until="networkidle")
        visitor = page.locator("#ar-episodes .ep-panel--visitor")
        expect(visitor).to_be_visible()
        expect(visitor.locator(".ep-row")).to_have_count(5)
        expect(visitor.get_by_role("button", name="Слушать всё", exact=True)).to_be_enabled()
        expect(visitor.locator(".ep-fields, .ep-file-input, .ep-order-actions")).to_have_count(0)
        visitor.locator(".ep-row-select").nth(1).click()
        expect(visitor.locator(".ep-now-title")).to_have_text(second["title"])
        expect(visitor.locator(".ep-overlay polygon")).to_be_visible()
        expect(visitor.get_by_role("button", name="Слушать с этого эпизода", exact=True)).to_be_enabled()
        expect(visitor.get_by_role("button", name="Воспроизвести эпизод", exact=True)).to_be_enabled()
        self.assertEqual(page.evaluate("wallsARDiagnostics().activeVideoTracks"), 0)
        self.assertEqual(external, [], f"Unexpected runtime network requests: {external}")
        self.assertEqual(errors, [], f"Browser errors: {errors}")

    def test_mobile_layout_and_collapsible_controls(self):
        page, errors, external = self.page(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, device_scale_factor=1)
        self.open_lab(page)
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"), 1)
        canvas_box = page.locator("#scene canvas").bounding_box()
        settings_box = page.locator(".settings-panel").bounding_box()
        self.assertGreater(canvas_box["width"], 300)
        self.assertGreater(canvas_box["height"], 300)
        self.assertLess(canvas_box["y"], settings_box["y"])
        page.locator(".settings-panel > summary").click()
        expect(page.locator("#gap")).to_be_hidden()
        page.locator(".settings-panel > summary").click()
        expect(page.locator("#gap")).to_be_visible()
        page.get_by_role("button", name="Инструкция", exact=True).click()
        expect(page.get_by_role("dialog")).to_be_visible()
        page.get_by_role("button", name="Закрыть инструкцию", exact=True).click()
        expect(page.get_by_role("dialog")).to_be_hidden()
        page.screenshot(path=str(ARTIFACTS / "mobile.png"), full_page=True)
        self.assertEqual(external, [])
        self.assertEqual(errors, [])

    def test_ar_stop_during_permission_and_retry_denied(self):
        page, errors, external = self.page(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
        # Only permission promises are controlled. No synthetic camera stream,
        # recognised marker, or robot overlay can make this test falsely pass.
        page.add_init_script("""
          window.__permissionRequests = [];
          navigator.mediaDevices.getUserMedia = () => new Promise((resolve, reject) => {
            window.__permissionRequests.push({ resolve, reject });
          });
        """)
        page.goto(self.base + "ar.html", wait_until="networkidle")
        self.assertEqual(page.evaluate("wallsARDiagnostics().activeVideoTracks"), 0)
        self.assertFalse(page.evaluate("wallsARDiagnostics().targetFound"))
        expect(page.locator("#cameraPlaceholder")).to_be_visible()
        page.get_by_role("button", name="Открыть камеру", exact=True).click()
        page.wait_for_function("window.__permissionRequests.length === 1", timeout=30000)
        page.get_by_role("button", name="Выключить камеру", exact=True).click()
        expect(page.locator("body")).to_have_attribute("data-ar-state", "stopped")
        self.assertEqual(page.locator("#arViewport video").count(), 0)
        self.assertEqual(page.locator("#arViewport canvas").count(), 0)
        page.evaluate("__permissionRequests[0].reject(new DOMException('Permission denied by test', 'NotAllowedError'))")
        page.get_by_role("button", name="Открыть камеру", exact=True).click()
        page.wait_for_function("window.__permissionRequests.length === 2", timeout=30000)
        page.evaluate("__permissionRequests[1].reject(new DOMException('Permission denied by test', 'NotAllowedError'))")
        expect(page.locator("body")).to_have_attribute("data-ar-state", "error")
        expect(page.locator("#statusText")).to_contain_text("Доступ к камере не разрешён")
        expect(page.get_by_role("button", name="Попробовать ещё раз", exact=True)).to_be_enabled()
        self.assertEqual(page.evaluate("wallsARDiagnostics().activeVideoTracks"), 0)
        self.assertFalse(page.evaluate("wallsARDiagnostics().targetFound"))
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"), 1)
        page.screenshot(path=str(ARTIFACTS / "ar-denied.png"), full_page=True)
        self.assertEqual(external, [])
        self.assertEqual(errors, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
