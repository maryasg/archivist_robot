import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';

// Only this Node process receives browser shims. No browser storage or network
// is accessed. Small fixtures use real Blob/base64 conversion; size boundaries
// use declared byte lengths so tests need not allocate hundreds of megabytes.
const originalLocation = globalThis.location;
const originalFileReader = globalThis.FileReader;
globalThis.location = { pathname: '/walls-lab/index.html' };
globalThis.FileReader = class {
  readAsDataURL(blob) {
    blob.arrayBuffer().then(bytes => {
      this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString('base64')}`;
      this.onload?.();
    }, error => { this.error = error; this.onerror?.(); });
  }
};
after(() => {
  if (originalLocation === undefined) delete globalThis.location;
  else globalThis.location = originalLocation;
  if (originalFileReader === undefined) delete globalThis.FileReader;
  else globalThis.FileReader = originalFileReader;
});

const format = await import('../js/project-format.js');
const { blobToDataURL, dataURLToBlob } = await import('../js/storage.js');
const {
  PROJECT_VERSION, MAX_PROJECT_BYTES, MAX_ASSETS_BYTES, MAX_PUBLISHED_BYTES,
  LAYER_IDS, defaultEpisodes, episodesForSettings, isAudioAssetId, isKnownAssetId, decodeProject
} = format;
const clone = value => JSON.parse(JSON.stringify(value));
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9kAAAAASUVORK5CYII=';
const mp3 = 'data:audio/mpeg;base64,SUQzBAAAAA==';
const wav = 'data:audio/wav;base64,UklGRgAAAAA=';
const polygon = { points: [[0.12, 0.15], [0.78, 0.15], [0.86, 0.9], [0.12, 0.9]] };
const episodeA = { id: 'episode-a', title: 'Первый дом', layerId: LAYER_IDS[0], region: polygon };
const episodeB = { id: 'episode-b', title: 'Второй дом', layerId: LAYER_IDS[1], region: null };

function projectV2(overrides = {}) {
  return {
    format: 'walls-lab-project', version: 2, createdAt: '2026-12-06T10:20:30.000Z',
    settings: {
      version: 2, episodes: clone([episodeA, episodeB]),
      cues: [0, 4, 8, 12, 16], robotPlaying: true,
      layout: { widthCm: 125, gapCm: 25 }, camera: { position: [1, 2, 3] }
    },
    assets: [
      { id: LAYER_IDS[0], name: 'фасад.png', data: png },
      { id: 'episode:episode-a', name: 'первый.mp3', data: mp3 },
      { id: 'episode:episode-b', name: 'второй.wav', data: wav }
    ],
    ...overrides
  };
}

async function encodeDecoded(decoded, createdAt = '2026-12-06T10:20:30.000Z') {
  const assets = [];
  for (const asset of decoded.assets) assets.push({ id: asset.id, name: asset.name, data: await blobToDataURL(asset.blob) });
  return JSON.parse(JSON.stringify({ format: 'walls-lab-project', version: PROJECT_VERSION, createdAt, settings: decoded.settings, assets }));
}

test('v1 imports retain the common narration, cues and images while creating default episodes', async () => {
  const legacy = {
    format: 'walls-lab-project', version: 1,
    settings: { version: 1, cues: [0, 7, 15, 22, 31], customCues: true, robotPlaying: true },
    assets: [{ id: LAYER_IDS[0], name: 'old.png', data: png }, { id: 'narration', name: 'Рассказ.mp3', data: mp3 }]
  };
  const snapshot = clone(legacy);
  const inspected = [];
  const decoded = await decodeProject(legacy, { inspectImage: async blob => {
    inspected.push(blob.type);
    return { width: 1, height: 1 };
  } });
  assert.equal(decoded.settings.version, 2);
  assert.equal(decoded.settings.robotPlaying, false);
  assert.deepEqual(decoded.settings.cues, legacy.settings.cues);
  assert.equal(decoded.settings.customCues, true);
  assert.deepEqual(decoded.settings.episodes, defaultEpisodes());
  assert.equal(decoded.settings.episodes.length, 5);
  assert.ok(decoded.settings.episodes.every(episode => episode.region === null));
  assert.deepEqual(decoded.assets.map(asset => asset.id), [LAYER_IDS[0], 'narration']);
  assert.deepEqual(inspected, ['image/png']);
  assert.equal(decoded.assets[0].width, 1);
  assert.equal(decoded.assets[1].mime, 'audio/mpeg');
  assert.deepEqual(legacy, snapshot, 'migration must not mutate the imported value');
});

test('v2 audio, polygon coordinates and settings survive a Blob/base64/JSON roundtrip', async () => {
  const original = projectV2();
  const first = await decodeProject(original);
  const encoded = await encodeDecoded(first);
  const second = await decodeProject(encoded);
  assert.deepEqual(second.settings.episodes, [episodeA, episodeB]);
  assert.deepEqual(second.settings.layout, original.settings.layout);
  assert.deepEqual(second.settings.camera, original.settings.camera);
  assert.deepEqual(second.settings.cues, original.settings.cues);
  assert.equal(second.settings.robotPlaying, false);
  assert.equal(second.revision, original.createdAt);
  assert.deepEqual(second.assets.map(asset => [asset.id, asset.name, asset.mime]), [
    [LAYER_IDS[0], 'фасад.png', 'image/png'],
    ['episode:episode-a', 'первый.mp3', 'audio/mpeg'],
    ['episode:episode-b', 'второй.wav', 'audio/wav']
  ]);
  for (let i = 0; i < first.assets.length; i++) {
    assert.deepEqual(new Uint8Array(await second.assets[i].blob.arrayBuffer()), new Uint8Array(await first.assets[i].blob.arrayBuffer()));
  }
  second.settings.episodes[0].region.points[0][0] = 0.3;
  assert.equal(original.settings.episodes[0].region.points[0][0], 0.12);
});

test('an explicitly empty v2 episode list stays empty; missing v2 episode data is rejected', async () => {
  const decoded = await decodeProject(projectV2({ settings: { version: 2, episodes: [] }, assets: [] }));
  assert.deepEqual(decoded.settings.episodes, []);
  await assert.rejects(decodeProject(projectV2({ settings: { version: 2 }, assets: [] })), /отсутствует список эпизодов/);
  assert.deepEqual(episodesForSettings({ version: 1 }), defaultEpisodes());
  assert.deepEqual(episodesForSettings({ version: 2, episodes: [] }), []);
});

test('unsupported formats, versions and asset-list shapes fail before decoding', async () => {
  const invalid = [
    null, {}, projectV2({ format: 'another-format' }), projectV2({ version: 3 }),
    projectV2({ settings: { version: 3, episodes: [] } }), projectV2({ settings: null }),
    projectV2({ assets: null }), projectV2({ assets: {} }),
    projectV2({ assets: Array.from({ length: 31 }, () => ({ id: 'narration', data: mp3 })) })
  ];
  let inspected = 0;
  for (const value of invalid) await assert.rejects(decodeProject(value, { inspectImage: async () => { inspected++; } }));
  assert.equal(inspected, 0);
});

test('duplicate, unknown and orphan asset IDs reject the complete import', async () => {
  const initial = projectV2();
  const badLists = [
    [...initial.assets, clone(initial.assets[0])],
    [...initial.assets, clone(initial.assets[1])],
    [{ id: 'unknown-image', data: png }],
    [{ id: 'episode:orphan', data: mp3 }],
    [{ id: 'episode:', data: mp3 }],
    [null]
  ];
  for (const assets of badLists) {
    const project = projectV2({ assets });
    const before = clone(project);
    await assert.rejects(decodeProject(project), /повторяющийся файл|без соответствующего эпизода/);
    assert.deepEqual(project, before);
  }
  const badLayer = projectV2();
  badLayer.settings.episodes[0].layerId = 'nonexistent-layer';
  await assert.rejects(decodeProject(badLayer), /без соответствующего эпизода/);
});

test('MIME mismatches, SVG, external URLs and malformed base64 are rejected', async () => {
  const cases = [
    { id: LAYER_IDS[0], data: mp3 },
    { id: 'episode:episode-a', data: png },
    { id: LAYER_IDS[0], data: 'data:image/svg+xml;base64,PHN2Zy8+' },
    { id: 'narration', data: 'data:text/plain;base64,SUQz' },
    { id: LAYER_IDS[0], data: 'https://example.invalid/image.png' },
    { id: 'episode:episode-a', data: 'data:audio/mpeg;base64,***' },
    { id: 'episode:episode-a', data: 'data:audio/mpeg;base64,A' }
  ];
  for (const item of cases) await assert.rejects(decodeProject(projectV2({ assets: [item] })));
  assert.equal(dataURLToBlob('data:audio/mpeg;base64,SUQz\r\n', true).size, 3);
});

test('image inspection errors prevent a decoded project from being returned', async () => {
  const source = projectV2();
  const before = clone(source);
  await assert.rejects(decodeProject(source, { inspectImage: async () => { throw new Error('Image is not decodable'); } }), /Image is not decodable/);
  assert.deepEqual(source, before);
});

test('the maximum legal asset set is 24 episode recordings plus five images and narration', async () => {
  const episodes = Array.from({ length: 24 }, (_, i) => ({ id: 'e-' + i, title: 'Эпизод ' + i, layerId: LAYER_IDS[i % LAYER_IDS.length], region: null }));
  const assets = [
    ...LAYER_IDS.map(id => ({ id, data: png })),
    { id: 'narration', data: mp3 },
    ...episodes.map(episode => ({ id: 'episode:' + episode.id, data: mp3 }))
  ];
  const decoded = await decodeProject(projectV2({ settings: { version: 2, episodes }, assets }));
  assert.equal(decoded.assets.length, 30);
  assert.equal(decoded.settings.episodes.length, 24);
  const excessive = [...episodes, { id: 'e-overflow', layerId: LAYER_IDS[0] }];
  await assert.rejects(decodeProject(projectV2({
    settings: { version: 2, episodes: excessive }, assets: [{ id: 'episode:e-overflow', data: mp3 }]
  })), /без соответствующего эпизода/);
});

test('file names and revisions are bounded, and asset helper functions distinguish namespaces', async () => {
  const decoded = await decodeProject(projectV2({ createdAt: 'x'.repeat(100), assets: [{ id: 'narration', name: 'y'.repeat(200), data: mp3 }] }));
  assert.equal(decoded.revision.length, 80);
  assert.equal(decoded.assets[0].name.length, 160);
  assert.equal(isAudioAssetId('narration'), true);
  assert.equal(isAudioAssetId('episode:episode-a'), true);
  assert.equal(isAudioAssetId(LAYER_IDS[0]), false);
  assert.equal(isKnownAssetId(LAYER_IDS[0]), true);
  assert.equal(isKnownAssetId('unknown'), false);
  assert.equal(MAX_PROJECT_BYTES, 210 * 1024 * 1024);
  assert.equal(MAX_ASSETS_BYTES, 150 * 1024 * 1024);
  assert.equal(MAX_PUBLISHED_BYTES, 24 * 1024 * 1024);
});

test('per-file byte limits accept the exact boundary and reject one extra byte (mock lengths)', () => {
  const source = fs.readFileSync(new URL('../js/storage.js', import.meta.url), 'utf8');
  const start = source.indexOf('export function dataURLToBlob(');
  assert.ok(start >= 0);
  let length = 0;
  const convert = vm.runInNewContext(source.slice(start).replace('export function', 'function') + '\ndataURLToBlob;', {
    atob: () => ({ length }),
    Uint8Array: { from: bytes => ({ byteLength: bytes.length }) },
    Blob: class { constructor(parts, { type }) { this.size = parts.reduce((sum, part) => sum + part.byteLength, 0); this.type = type; } }
  });
  for (const [audio, limit, data] of [[false, 20 * 1024 * 1024, png], [true, 50 * 1024 * 1024, mp3]]) {
    length = limit;
    assert.equal(convert(data, audio).size, limit);
    length = limit + 1;
    assert.throws(() => convert(data, audio), /слишком большое/);
  }
});

test('aggregate asset bytes accept 150 MiB and reject one extra byte (mock Blob sizes)', async () => {
  const source = fs.readFileSync(new URL('../js/project-format.js', import.meta.url), 'utf8')
    .replace(/^import [^\n]+\n/gm, '').replace(/^export /gm, '');
  const model = await import('../js/episode-model.js');
  const { DEFAULT_LAYERS } = await import('../js/geometry.js');
  const decode = vm.runInNewContext(source + '\ndecodeProject;', {
    DEFAULT_LAYERS, ...model,
    dataURLToBlob: (value, audio) => ({ size: Number(value), type: audio ? 'audio/mpeg' : 'image/png' })
  });
  const episodes = Array.from({ length: 4 }, (_, i) => ({ id: 'large-' + i, layerId: LAYER_IDS[0], title: 'Большая запись' }));
  const assets = episodes.slice(0, 3).map(episode => ({ id: 'episode:' + episode.id, data: String(50 * 1024 * 1024) }));
  const project = projectV2({ settings: { version: 2, episodes }, assets });
  assert.equal((await decode(project)).assets.length, 3);
  project.assets.push({ id: 'episode:large-3', data: '1' });
  await assert.rejects(decode(project), /Общий размер материалов превышает 150 МБ/);
});

function responseFor(project, status = 200) {
  return new Response(JSON.stringify(project), { status, headers: { 'content-type': 'application/json' } });
}

function loaderHarness(options = {}) {
  let settings = clone(options.settings ?? null);
  let assets = options.assets || [];
  const calls = { reads: 0, replacements: [], writes: [], requests: [], timers: [], cleared: [] };
  const source = fs.readFileSync(new URL('../js/public-project.js', import.meta.url), 'utf8')
    .replace(/^import [^\n]+\n/gm, '')
    .replace('export async function loadPublishedProject', 'async function loadPublishedProject')
    .replaceAll('import.meta.url', JSON.stringify('https://example.invalid/walls/js/public-project.js'));
  const load = vm.runInNewContext(source + '\nloadPublishedProject;', {
    AbortController, Blob, TextDecoder, URL,
    MAX_PUBLISHED_BYTES,
    decodeProject: options.decode || decodeProject,
    readSettings: () => clone(settings),
    readAssets: async () => { calls.reads++; if (options.readError) throw options.readError; return [...assets]; },
    replaceAssets: async next => {
      calls.replacements.push(next);
      if (options.writeError) throw options.writeError;
      assets = [...next];
    },
    writeSettings: next => { calls.writes.push(next); settings = clone(next); },
    fetch: async (url, init) => {
      calls.requests.push({ url: String(url), init });
      return options.fetch ? await options.fetch(url, init) : responseFor(options.project || projectV2());
    },
    setTimeout: (callback, delay) => { const timer = { callback, delay }; calls.timers.push(timer); return timer; },
    clearTimeout: timer => calls.cleared.push(timer)
  });
  return { load, calls, setLocal(nextSettings, nextAssets = assets) { settings = clone(nextSettings); assets = [...nextAssets]; } };
}

test('a fresh visitor receives and caches a valid published project with saved animation stopped', async () => {
  const harness = loaderHarness();
  const result = await harness.load();
  assert.equal(result.loaded, true);
  assert.equal(result.available, true);
  assert.equal(result.settings.contentSource, 'published');
  assert.equal(result.settings.robotPlaying, false);
  assert.equal(result.settings.publishedRevision, '2026-12-06T10:20:30.000Z');
  assert.equal(result.assets.length, 3);
  assert.equal(harness.calls.replacements.length, 1);
  assert.equal(harness.calls.writes.length, 1);
  assert.equal(harness.calls.requests[0].url, 'https://example.invalid/walls/exhibit.json');
  assert.equal(harness.calls.requests[0].init.cache, 'no-cache');
  assert.equal(harness.calls.timers[0].delay, 20000);
  assert.equal(harness.calls.cleared.length, 1);
});

test('existing local work wins unless an explicit force reload is requested', async () => {
  const localSettings = { version: 2, episodes: [], contentSource: 'local', localMarker: 'keep' };
  const localAssets = [{ id: 'narration', name: 'local.mp3', blob: new Blob(['local']) }];
  const harness = loaderHarness({ settings: localSettings, assets: localAssets });
  const local = await harness.load();
  assert.equal(local.loaded, false);
  assert.equal(local.available, true);
  assert.equal(local.settings.localMarker, 'keep');
  assert.equal(local.assets[0].name, 'local.mp3');
  assert.equal(harness.calls.replacements.length, 0);
  const forced = await harness.load({ force: true });
  assert.equal(forced.loaded, true);
  assert.equal(forced.settings.contentSource, 'published');
  assert.equal(harness.calls.replacements.length, 1);
});

test('a local edit made during fetch is re-read and cannot be overwritten by published data', async () => {
  let release, entered;
  const fetched = new Promise(resolve => { entered = resolve; });
  const pendingResponse = new Promise(resolve => { release = resolve; });
  const harness = loaderHarness({ fetch: async () => { entered(); return await pendingResponse; } });
  const waiting = harness.load();
  await fetched;
  harness.setLocal({ version: 2, episodes: [], contentSource: 'local', localMarker: 'edited-during-fetch' }, [{ id: 'narration', name: 'new-local.mp3' }]);
  release(responseFor(projectV2()));
  const result = await waiting;
  assert.equal(result.loaded, false);
  assert.equal(result.settings.localMarker, 'edited-during-fetch');
  assert.equal(result.assets[0].name, 'new-local.mp3');
  assert.equal(harness.calls.replacements.length, 0);
  assert.equal(harness.calls.writes.length, 0);
});

test('a local edit made while decode is pending also prevents published replacement', async () => {
  let release, entered;
  const decoding = new Promise(resolve => { entered = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const harness = loaderHarness({ decode: async project => {
    const decoded = await decodeProject(project);
    entered(); await hold; return decoded;
  } });
  const waiting = harness.load();
  await decoding;
  harness.setLocal({ version: 2, episodes: [], contentSource: 'local', localMarker: 'edited-during-decode' });
  release();
  const result = await waiting;
  assert.equal(result.loaded, false);
  assert.equal(result.settings.localMarker, 'edited-during-decode');
  assert.equal(harness.calls.replacements.length, 0);
});

test('the same published revision retains published status without redundant writes', async () => {
  const decoded = await decodeProject(projectV2());
  const settings = { ...decoded.settings, contentSource: 'published', publishedRevision: decoded.revision };
  const harness = loaderHarness({ settings, assets: decoded.assets });
  const result = await harness.load();
  assert.equal(result.loaded, false);
  assert.equal(result.available, true);
  assert.equal(result.settings.contentSource, 'published');
  assert.equal(result.settings.publishedRevision, decoded.revision);
  assert.equal(harness.calls.replacements.length, 0);
  assert.equal(harness.calls.writes.length, 0);
});

test('invalid published assets fail before either persistent write', async () => {
  const invalid = projectV2();
  invalid.assets.push({ id: 'episode:orphan', data: mp3 });
  const harness = loaderHarness({ project: invalid });
  const result = await harness.load();
  assert.equal(result.loaded, false);
  assert.match(result.error.message, /без соответствующего эпизода/);
  assert.equal(harness.calls.replacements.length, 0);
  assert.equal(harness.calls.writes.length, 0);
});

test('404 and a placeholder exhibit preserve local data without indicating a published exhibit', async () => {
  for (const fetch of [async () => responseFor({}, 404), async () => responseFor({ settings: null, assets: [] })]) {
    const harness = loaderHarness({ settings: { contentSource: 'local', marker: 'keep' }, assets: [{ id: 'local' }], fetch });
    const result = await harness.load();
    assert.equal(result.available, false);
    assert.equal(result.loaded, false);
    assert.equal(result.settings.marker, 'keep');
    assert.equal(result.assets[0].id, 'local');
    assert.equal(harness.calls.replacements.length, 0);
  }
});

test('HTTP and abort failures preserve fallback data and produce readable errors', async () => {
  for (const [fetch, message] of [
    [async () => responseFor({}, 503), /HTTP 503/],
    [async () => { throw new DOMException('Timed out', 'AbortError'); }, /слишком долго/]
  ]) {
    const harness = loaderHarness({ settings: { marker: 'keep' }, fetch });
    const result = await harness.load();
    assert.equal(result.loaded, false);
    assert.equal(result.settings.marker, 'keep');
    assert.match(result.error.message, message);
    assert.equal(harness.calls.replacements.length, 0);
    assert.equal(harness.calls.cleared.length, 1);
  }
});

test('a cache write failure still returns decoded published materials with storageError', async () => {
  const failure = new Error('Storage quota exceeded');
  const harness = loaderHarness({ writeError: failure });
  const result = await harness.load();
  assert.equal(result.loaded, true);
  assert.equal(result.available, true);
  assert.equal(result.settings.contentSource, 'published');
  assert.equal(result.assets.length, 3);
  assert.equal(result.storageError, failure);
  assert.equal(harness.calls.writes.length, 0);
});

test('published Content-Length and streamed payload limits reject before storage changes', async () => {
  let cancelled = false, released = false, reads = 0;
  const oversizedHeader = loaderHarness({ fetch: async () => ({
    ok: true, status: 200, headers: { get: () => String(MAX_PUBLISHED_BYTES + 1) },
    text: async () => { throw new Error('Oversized body must not be read'); }
  }) });
  const first = await oversizedHeader.load();
  assert.match(first.error.message, /больше 24 МБ/);
  assert.equal(oversizedHeader.calls.replacements.length, 0);
  const oversizedStream = loaderHarness({ fetch: async () => ({
    ok: true, status: 200, headers: { get: () => null },
    body: { getReader: () => ({
      read: async () => { reads++; return { done: false, value: { byteLength: MAX_PUBLISHED_BYTES + 1 } }; },
      cancel: async () => { cancelled = true; },
      releaseLock: () => { released = true; }
    }) }
  }) });
  const second = await oversizedStream.load();
  assert.match(second.error.message, /больше 24 МБ/);
  assert.equal(reads, 1);
  assert.equal(cancelled, true);
  assert.equal(released, true);
  assert.equal(oversizedStream.calls.replacements.length, 0);
  assert.equal(oversizedStream.calls.writes.length, 0);
});
