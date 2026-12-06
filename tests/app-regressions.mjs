import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { DEFAULT_LAYOUT, DEFAULT_LAYERS } from '../js/geometry.js';
import { normalizeEpisodes, episodeAudioId, isEpisodeAudioId } from '../js/episode-model.js';

// storage.js only needs a pathname when its module is first evaluated.
globalThis.location = { pathname: '/walls-lab/index.html' };
const projectFormat = await import('../js/project-format.js');
delete globalThis.location;

const appSource = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
assert.match(appSource, /\nboot\(\);\s*$/);
const runnable = appSource.replace(/^import .*;\r?\n/gm, '').replace(/\nboot\(\);\s*$/, '\n');
const clone = value => JSON.parse(JSON.stringify(value));
const episode = { id: 'sample', title: 'Дом', layerId: 'estate', region: { points: [[0.1, 0.2], [0.8, 0.2], [0.8, 0.9]] } };

class Element {
  constructor(id = '') {
    Object.assign(this, { id, children: [], dataset: {}, style: {}, handlers: new Map(), paused: true,
      classList: { add() {}, remove() {}, toggle() {} } });
  }
  addEventListener(type, handler) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(handler);
  }
  async fire(type, event = {}) {
    for (const handler of this.handlers.get(type) || []) await handler({ target: this, ...event });
  }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  setAttribute(name, value) { this[name] = value; }
  getAttribute(name) { return this[name] || null; }
  removeAttribute(name) { delete this[name]; }
  pause() { this.paused = true; }
  load() {}
}

function harness() {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, new Element(id));
    return elements.get(id);
  };
  const document = new Element();
  Object.assign(document, { hidden: false, getElementById: element, createElement: () => new Element(),
    querySelectorAll: () => [], querySelector: selector => element(selector), body: new Element() });
  const window = new Element();
  const timers = new Map();
  let timerId = 0;
  const runtime = { downloads: [], writes: [], reloads: 0, calls: [], selectedRegion: null,
    camera: { position: [1, 2, 3], target: [0, 1, 0] }, published: { loaded: false },
    readBlob: async () => 'data:audio/mpeg;base64,dGVzdA==', panelState: { episodeId: 'sample', status: 'paused' } };
  const engine = {
    getSnapshot: () => ({ camera: clone(runtime.camera) }),
    setActiveLayer(index) { runtime.calls.push(['layer', index]); runtime.selectedRegion = null; },
    setActiveRegion(index, points) { runtime.calls.push(['region', index]); runtime.selectedRegion = { index, points }; },
    clearActiveRegion() { runtime.selectedRegion = null; },
    setRobotPlaying(value) { runtime.calls.push(['robot', value]); },
  };
  const context = {
    Blob, URL, DEFAULT_LAYOUT, DEFAULT_LAYERS, normalizeEpisodes, episodeAudioId, isEpisodeAudioId,
    ...projectFormat, document, window,
    readSettings: () => null,
    writeSettings(value) { runtime.writes.push(clone(value)); },
    createEpisodePanel(options) {
      runtime.panelOptions = options;
      return { getState: () => runtime.panelState, pause() {}, stop() {}, refresh() {} };
    },
    loadPublishedProject: async options => {
      assert.equal(options.force, true);
      if (runtime.published.loaded) runtime.writes.push(clone(runtime.published.settings));
      return runtime.published;
    },
    blobToDataURL: blob => runtime.readBlob(blob),
    setTimeout(callback) { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
    cancelAnimationFrame() {},
    location: { reload() { runtime.reloads++; void window.fire('pagehide'); } },
  };
  vm.createContext(context);
  // Evaluate production code, including its real event handlers. Only automatic
  // boot is omitted; exposing lexical state below does not replace any logic.
  vm.runInContext(runnable + `
globalThis.appTest = {
  exportProject, stopDemo, initEpisodes, saveSoon,
  get state() { return state; },
  get assets() { return assetMap; },
  setEngine(value) { engine = value; },
  setCurrentEpisode(value) { currentEpisode = value; },
  setReady(value) { projectReady = value; },
  get replacing() { return replacingProject; },
  setDownload(value) { download = value; },
};`, context);
  const api = context.appTest;
  api.setReady(true);
  api.setEngine(engine);
  api.setDownload((blob, name) => runtime.downloads.push({ blob, name }));
  return { api, runtime, element, window, document, timers,
    flushTimers() { for (const [id, callback] of [...timers]) { timers.delete(id); callback(); } } };
}

test('export freezes episodes, assets and camera before asynchronous file reads', async () => {
  const h = harness();
  h.api.state.episodes = [clone(episode)];
  h.api.assets.set('episode:sample', { id: 'episode:sample', name: 'sample.mp3', blob: new Blob(['test']) });
  let finishRead;
  h.runtime.readBlob = () => new Promise(resolve => { finishRead = resolve; });
  const saving = h.api.exportProject(false);
  h.api.state.episodes = [];
  h.api.assets.delete('episode:sample');
  h.api.assets.set('episode:later', { id: 'episode:later', name: 'later.mp3', blob: new Blob(['later']) });
  h.runtime.camera.position = [99, 99, 99];
  finishRead('data:audio/mpeg;base64,dGVzdA==');
  await saving;
  assert.equal(h.runtime.downloads.length, 1);
  const exported = JSON.parse(await h.runtime.downloads[0].blob.text());
  assert.deepEqual(exported.settings.episodes, [episode]);
  assert.deepEqual(exported.settings.camera.position, [1, 2, 3]);
  assert.deepEqual(exported.assets.map(asset => asset.id), ['episode:sample']);
  const decoded = await projectFormat.decodeProject(exported);
  assert.equal(decoded.assets.length, 1, 'the application must be able to import its own exported snapshot');
  assert.equal(h.element('export-project').disabled, false);
});

test('forced publication reload cannot overwrite new settings in pagehide', async () => {
  const h = harness();
  h.api.state.episodes = [clone(episode)];
  h.api.saveSoon();
  assert.equal(h.timers.size, 1);
  const published = { ...clone(h.api.state), contentSource: 'published', publishedRevision: 'new',
    episodes: [{ ...clone(episode), id: 'published', title: 'Опубликованный дом' }] };
  h.runtime.published = { loaded: true, settings: published, assets: [], storageError: null };
  await h.element('load-published').fire('click');
  h.flushTimers();
  assert.equal(h.runtime.reloads, 1);
  assert.equal(h.timers.size, 0);
  assert.equal(h.runtime.writes.length, 1, 'only the publication loader should persist settings before reload');
  assert.equal(h.runtime.writes[0].episodes[0].id, 'published');
  assert.equal(h.api.state.episodes[0].id, 'published');
  assert.equal(h.api.replacing, true);
});

test('unsuccessful forced publication restores editing and local saving', async () => {
  const h = harness();
  h.api.state.episodes = [clone(episode)];
  await h.element('load-published').fire('click');
  assert.equal(h.api.replacing, false);
  assert.equal(h.element('.lab-shell').inert, false);
  assert.equal(h.element('load-published').disabled, false);
  assert.equal(h.runtime.reloads, 0);
  assert.equal(h.api.state.episodes[0].id, episode.id);
  h.api.saveSoon(); h.flushTimers();
  assert.equal(h.runtime.writes.length, 1);
});

test('stopDemo and episode resume preserve the selected building contour', () => {
  const h = harness();
  h.api.state.episodes = [clone(episode)];
  h.api.setCurrentEpisode(h.api.state.episodes[0]);
  h.api.stopDemo();
  assert.deepEqual(clone(h.runtime.selectedRegion), { index: 0, points: episode.region.points });
  assert.equal(h.runtime.calls.some(([kind]) => kind === 'layer'), false);
  h.runtime.selectedRegion = null;
  h.api.initEpisodes();
  h.runtime.panelOptions.onBeforePlay();
  assert.deepEqual(clone(h.runtime.selectedRegion), { index: 0, points: episode.region.points });
  assert.equal(h.runtime.calls.some(([kind]) => kind === 'layer'), false);
  h.api.setCurrentEpisode(null);
  h.api.stopDemo();
  assert.equal(h.runtime.calls.at(-2)[0], 'layer', 'ordinary whole-layer mode remains available');
});

test('hidden document preserves the episode contour while stopping playback', async () => {
  const h = harness();
  h.api.state.episodes = [clone(episode)];
  h.api.setCurrentEpisode(h.api.state.episodes[0]);
  h.api.initEpisodes();
  h.document.hidden = true;
  await h.document.fire('visibilitychange');
  assert.deepEqual(clone(h.runtime.selectedRegion), { index: 0, points: episode.region.points });
  assert.equal(h.api.state.robotPlaying, false);
});

test('narration metadata saves automatic cues without marking published content local', async () => {
  const h = harness();
  h.api.state.contentSource = 'published';
  h.api.state.customCues = false;
  h.element('audio-player').duration = 100;
  await h.element('audio-player').fire('loadedmetadata');
  assert.equal(h.api.state.contentSource, 'published');
  assert.deepEqual(clone(h.api.state.cues), [0, 20, 40, 60, 80]);
  h.flushTimers();
  assert.equal(h.runtime.writes[0].contentSource, 'published');
  h.api.saveSoon();
  assert.equal(h.api.state.contentSource, 'local', 'a genuine edit must still mark the project local');
});

test('pagehide never saves placeholder state before initial project loading finishes', async () => {
  const h = harness();
  h.api.setReady(false);
  h.api.saveSoon();
  await h.window.fire('pagehide');
  h.flushTimers();
  assert.equal(h.runtime.writes.length, 0);
});

// These are production app callback regressions with DOM/media/storage mocks.
// They do not claim visual, browser audio decoding, camera or WebGL coverage.
