import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_EPISODES, MAX_REGION_POINTS, createEpisode, normalizeEpisodes,
  normalizeRegion, episodeAudioId, isEpisodeAudioId
} from '../js/episode-model.js';
import { createPlaylistPlayer } from '../js/playlist-player.js';

// This test double exercises application state and Promise ordering. It does not
// decode audio or establish compatibility with a browser, device or codec.
class MockAudio extends EventTarget {
  constructor() {
    super();
    this._src = '';
    this.currentSrc = '';
    this._time = 0;
    this.duration = NaN;
    this.readyState = 0;
    this.paused = true;
    this.ended = false;
    this.error = null;
    this.autoplay = true;
    this.loop = true;
    this.playCalls = [];
    this.pauseCalls = 0;
    this.loadCalls = 0;
    this.rejectSeekUntilMetadata = false;
    this.nextPlayThrow = null;
  }
  get src() { return this._src; }
  set src(value) { this._src = String(value); }
  get currentTime() { return this._time; }
  set currentTime(value) {
    if (this.rejectSeekUntilMetadata && this.readyState < 1) throw new DOMException('No metadata', 'InvalidStateError');
    this._time = value;
    if (value < this.duration) this.ended = false;
  }
  getAttribute(name) { return name === 'src' ? this._src || null : null; }
  removeAttribute(name) { if (name === 'src') this._src = ''; }
  load() {
    this.loadCalls += 1;
    this.currentSrc = this._src;
    this._time = 0;
    this.duration = NaN;
    this.readyState = 0;
    this.paused = true;
    this.ended = false;
    this.error = null;
    this.dispatchEvent(new Event('emptied'));
  }
  play() {
    if (this.nextPlayThrow) {
      const cause = this.nextPlayThrow;
      this.nextPlayThrow = null;
      throw cause;
    }
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    this.playCalls.push({ src: this.src, promise, resolve, reject });
    this.paused = false;
    this.ended = false;
    this.dispatchEvent(new Event('play'));
    return promise;
  }
  pause() {
    this.pauseCalls += 1;
    const wasPlaying = !this.paused;
    this.paused = true;
    if (wasPlaying) this.dispatchEvent(new Event('pause'));
  }
  metadata(duration) {
    this.duration = duration;
    this.readyState = 1;
    this.currentSrc = this.src;
    this.dispatchEvent(new Event('loadedmetadata'));
  }
  tick(seconds) {
    this._time = seconds;
    this.dispatchEvent(new Event('timeupdate'));
  }
  end() {
    this._time = this.duration;
    this.ended = true;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
    this.dispatchEvent(new Event('ended'));
  }
}

const a = { id: 'a', title: 'Дом А', src: 'blob:audio-a' };
const b = { id: 'b', title: 'Дом Б', src: 'blob:audio-b' };
const c = { id: 'c', title: 'Дом В', src: 'blob:audio-c' };
const missing = { id: 'missing', title: 'Без записи', src: '' };
const triangle = { points: [[0, 0], [1, 0], [0, 1]] };
function fixture(episodes = [a, b, c]) {
  const audio = new MockAudio();
  const states = [], errors = [];
  const player = createPlaylistPlayer({
    audio,
    onState: value => states.push(value),
    onError: (error, state) => errors.push({ error, state })
  });
  player.setEpisodes(episodes);
  return { audio, player, states, errors };
}
async function resolveLatest(audio, promise) {
  audio.playCalls.at(-1).resolve();
  await Promise.resolve();
  return promise ? await promise : undefined;
}

test('episode IDs are unique and audio asset IDs are strictly recognised', () => {
  const one = createEpisode('layer-a', '  Первый дом  ');
  const two = createEpisode('layer-a', 'Второй дом');
  assert.notEqual(one.id, two.id);
  assert.equal(one.title, 'Первый дом');
  assert.equal(one.layerId, 'layer-a');
  assert.equal(one.region, null);
  assert.equal(episodeAudioId(one.id), 'episode:' + one.id);
  assert.equal(isEpisodeAudioId(episodeAudioId(one.id)), true);
  for (const id of ['narration', 'episode:', 'episode:../x', 'episode:a:b', null, 42]) assert.equal(isEpisodeAudioId(id), false);
  assert.throws(() => episodeAudioId('../x'), TypeError);
  assert.throws(() => createEpisode(null), TypeError);
});

test('episode normalisation limits the list, repairs IDs and rejects unknown layers', () => {
  const raw = [
    { id: 'keep', title: ' Первое\nздание ', layerId: 'layer-a', region: triangle, unexpected: true },
    { id: 'keep', title: 'x'.repeat(200), layerId: 'layer-b', region: null },
    { id: 'bad:id', title: {}, layerId: 'layer-a', region: { points: [[NaN, 0], [1, 0], [0, 1]] } },
    { id: 'unknown', title: 'Неизвестный слой', layerId: 'elsewhere' }
  ];
  const normalized = normalizeEpisodes(raw, ['layer-a', 'layer-b']);
  assert.equal(normalized.length, 3);
  assert.equal(normalized[0].id, 'keep');
  assert.equal(new Set(normalized.map(item => item.id)).size, 3);
  assert.equal(normalized[0].title, 'Первое здание');
  assert.equal(normalized[1].title.length, 120);
  assert.equal(normalized[2].title, 'Эпизод 3');
  assert.equal(normalized[2].region, null);
  assert.deepEqual(Object.keys(normalized[0]), ['id', 'title', 'layerId', 'region']);
  normalized[0].region.points[0][0] = 0.5;
  assert.equal(raw[0].region.points[0][0], 0, 'normalisation must not mutate source geometry');
  assert.equal(normalizeEpisodes(Array.from({ length: 50 }, (_, i) => ({ id: 'e' + i, layerId: 'layer-a' })), ['layer-a']).length, MAX_EPISODES);
  assert.deepEqual(normalizeEpisodes(undefined, ['layer-a']), []);
  assert.deepEqual(normalizeEpisodes(raw, []), []);
  assert.equal(normalizeEpisodes(raw, new Set(['layer-a'])).length, 2);
});

test('regions accept either winding and remove duplicate closing/consecutive vertices', () => {
  assert.deepEqual(normalizeRegion(triangle), triangle);
  assert.deepEqual(normalizeRegion({ points: [...triangle.points].reverse() }), { points: [...triangle.points].reverse() });
  assert.deepEqual(normalizeRegion({ points: [[0, 0], [0, 0], [1, 0], [1, 1], [0, 1], [0, 0]] }), {
    points: [[0, 0], [1, 0], [1, 1], [0, 1]]
  });
  const circle = Array.from({ length: MAX_REGION_POINTS }, (_, i) => {
    const angle = Math.PI * 2 * i / MAX_REGION_POINTS;
    return [0.5 + 0.4 * Math.cos(angle), 0.5 + 0.4 * Math.sin(angle)];
  });
  assert.equal(normalizeRegion({ points: [...circle, circle[0]] }).points.length, MAX_REGION_POINTS);
});

test('regions reject nonnumeric, out-of-range, degenerate, intersecting or excessive geometry', () => {
  const invalid = [
    null, {}, { points: [] }, { points: [[0, 0], [1, 1]] },
    { points: [[0, 0], [0.5, 0.5], [1, 1]] },
    { points: [[0, 0], [0, 0], [1, 1]] },
    { points: [['0', 0], [1, 0], [0, 1]] },
    { points: [[NaN, 0], [1, 0], [0, 1]] },
    { points: [[Infinity, 0], [1, 0], [0, 1]] },
    { points: [[-0.01, 0], [1, 0], [0, 1]] },
    { points: [[0, 0], [1.01, 0], [0, 1]] },
    { points: [[0, 0], [1, 1], [0.9, 0.1], [0, 1]] },
    { points: [[0, 0], [1, 0], [0.5, 0], [1, 1], [0, 1]] },
    { points: [[0, 0], [1, 0], [1, 1], [0, 0], [0, 1]] },
    { points: Array.from({ length: MAX_REGION_POINTS + 1 }, (_, i) => {
      const angle = Math.PI * 2 * i / (MAX_REGION_POINTS + 1);
      return [0.5 + 0.4 * Math.cos(angle), 0.5 + 0.4 * Math.sin(angle)];
    }) }
  ];
  for (const region of invalid) assert.equal(normalizeRegion(region), null);
});

test('loading a playlist never starts audio; selection is reported synchronously', async () => {
  const { audio, player, states } = fixture();
  assert.equal(audio.autoplay, false);
  assert.equal(audio.loop, false);
  assert.equal(audio.playCalls.length, 0);
  assert.equal(player.getState().episodeId, null);
  const selected = player.select('b');
  assert.equal(states.at(-1).episodeId, 'b');
  assert.equal(states.at(-1).status, 'paused');
  assert.equal(audio.src, b.src);
  assert.equal(audio.playCalls.length, 0);
  assert.equal(await selected, true);
  assert.equal(await player.select('unknown'), false);
  assert.equal(player.getState().episodeId, 'b');
  player.destroy();
});

test('pause and resume retain position and do not reload the file', async () => {
  const { audio, player } = fixture();
  await player.select('a');
  audio.metadata(90);
  const started = player.play();
  assert.equal(player.getState().status, 'loading');
  assert.equal(await resolveLatest(audio, started), true);
  audio.tick(17.5);
  const loads = audio.loadCalls;
  player.pause();
  assert.equal(player.getState().status, 'paused');
  assert.equal(player.getState().currentTime, 17.5);
  const resumed = player.play();
  assert.equal(audio.currentTime, 17.5);
  assert.equal(await resolveLatest(audio, resumed), true);
  assert.equal(audio.loadCalls, loads);
  assert.equal(player.getState().currentTime, 17.5);
  player.destroy();
});

test('single mode ends without advancing and replay begins at zero', async () => {
  const { audio, player } = fixture();
  const started = player.select('a', { autoplay: true });
  audio.metadata(20);
  await resolveLatest(audio, started);
  audio.end();
  assert.equal(player.getState().status, 'ended');
  assert.equal(player.getState().episodeId, 'a');
  assert.equal(player.getState().currentTime, 20);
  assert.equal(audio.playCalls.length, 1);
  const replayed = player.play();
  assert.equal(audio.currentTime, 0);
  await resolveLatest(audio, replayed);
  assert.equal(player.getState().status, 'playing');
  player.destroy();
});

test('all mode skips absent audio, updates selection immediately and stops after the last file', async () => {
  const { audio, player, states, errors } = fixture([missing, a, { ...missing, id: 'gap' }, b, { ...missing, id: 'tail' }]);
  const started = player.playAll();
  assert.equal(player.getState().episodeId, 'a');
  assert.equal(player.getState().mode, 'all');
  audio.metadata(10);
  await resolveLatest(audio, started);
  audio.end();
  assert.equal(states.at(-1).episodeId, 'b');
  assert.equal(states.at(-1).status, 'loading');
  assert.equal(audio.playCalls.length, 2);
  audio.metadata(25);
  await resolveLatest(audio);
  audio.end();
  assert.equal(player.getState().episodeId, 'b');
  assert.equal(player.getState().status, 'ended');
  assert.equal(player.getState().currentTime, 25);
  assert.equal(audio.playCalls.length, 2);
  assert.equal(audio.paused, true);
  assert.equal(errors.length, 0);
  player.destroy();
});

test('playAll from a selected ID starts there, and a repeated start resets its position', async () => {
  const { audio, player } = fixture();
  const first = player.playAll({ fromId: 'b' });
  audio.metadata(60);
  await resolveLatest(audio, first);
  audio.tick(18);
  const again = player.playAll({ fromId: 'b' });
  assert.equal(player.getState().episodeId, 'b');
  assert.equal(audio.currentTime, 0);
  await resolveLatest(audio, again);
  assert.deepEqual(audio.playCalls.map(call => call.src), [b.src, b.src]);
  assert.equal(await player.playAll({ fromId: 'does-not-exist' }), false);
  assert.equal(player.getState().episodeId, 'b');
  player.destroy();
});

test('missing audio has an explicit error and adding a file makes the episode retryable', async () => {
  const { audio, player, errors } = fixture([missing]);
  await player.select('missing');
  assert.equal(player.getState().status, 'idle');
  assert.equal(await player.play(), false);
  assert.equal(player.getState().status, 'error');
  assert.equal(errors[0].error.code, 'MISSING_AUDIO');
  assert.match(errors[0].error.message, /не загружено аудио/);
  assert.equal(audio.playCalls.length, 0);
  player.setEpisodes([{ ...missing, src: 'blob:new-audio' }]);
  assert.equal(player.getState().episodeId, 'missing');
  assert.equal(player.getState().status, 'paused');
  const retried = player.play();
  await resolveLatest(audio, retried);
  assert.equal(player.getState().status, 'playing');
  player.destroy();
});

test('an empty queue and a queue without recordings fail without native play calls', async () => {
  const empty = fixture([]);
  assert.equal(await empty.player.play(), false);
  assert.equal(empty.errors.at(-1).error.code, 'NO_EPISODES');
  assert.equal(await empty.player.playAll(), false);
  assert.equal(empty.errors.at(-1).error.code, 'NO_AUDIO');
  assert.equal(empty.audio.playCalls.length, 0);
  empty.player.destroy();
  const silent = fixture([missing]);
  assert.equal(await silent.player.playAll(), false);
  assert.equal(silent.player.getState().episodeId, 'missing');
  assert.equal(silent.player.getState().mode, 'all');
  assert.equal(silent.player.getState().status, 'error');
  assert.equal(silent.errors.at(-1).error.code, 'NO_AUDIO');
  assert.equal(silent.audio.playCalls.length, 0);
  silent.player.destroy();
});

test('late rejection from a superseded play cannot overwrite the new episode', async () => {
  const { audio, player, errors } = fixture();
  const old = player.select('a', { autoplay: true });
  const oldCall = audio.playCalls[0];
  const current = player.select('b', { autoplay: true });
  audio.metadata(30);
  await resolveLatest(audio, current);
  oldCall.reject(new DOMException('Old file was aborted', 'AbortError'));
  assert.equal(await old, false);
  assert.equal(player.getState().episodeId, 'b');
  assert.equal(player.getState().status, 'playing');
  assert.equal(errors.length, 0);
  player.destroy();
});

test('late successful play cannot resurrect a paused, stopped or replaced episode', async () => {
  for (const action of ['pause', 'stop', 'replace']) {
    const { audio, player, errors } = fixture();
    const pending = player.select('a', { autoplay: true });
    const call = audio.playCalls[0];
    if (action === 'replace') await player.select('b');
    else player[action]();
    const expected = player.getState();
    call.resolve();
    assert.equal(await pending, false);
    assert.deepEqual(player.getState(), expected);
    assert.equal(audio.paused, true);
    assert.equal(errors.length, 0);
    player.destroy();
  }
});

test('pause followed by a new play ignores rejection from the previous request on the same file', async () => {
  const { audio, player, errors } = fixture();
  const first = player.select('a', { autoplay: true });
  const oldCall = audio.playCalls[0];
  player.pause();
  const second = player.play();
  oldCall.reject(new DOMException('Cancelled', 'AbortError'));
  assert.equal(await first, false);
  assert.equal(player.getState().status, 'loading');
  await resolveLatest(audio, second);
  assert.equal(player.getState().status, 'playing');
  assert.equal(errors.length, 0);
  player.destroy();
});

test('repeated play while waiting shares one pending request', async () => {
  const { audio, player } = fixture();
  await player.select('a');
  const first = player.play();
  const second = player.play();
  assert.equal(first, second);
  assert.equal(audio.playCalls.length, 1);
  await resolveLatest(audio, first);
  assert.equal(await second, true);
  assert.equal(await player.play(), true);
  assert.equal(audio.playCalls.length, 1);
  player.destroy();
});

test('a browser play denial is paused and retryable without resetting progress', async () => {
  const { audio, player, errors } = fixture();
  await player.select('a');
  audio.metadata(90);
  player.seek(12);
  const denied = player.play();
  audio.playCalls[0].reject(new DOMException('User gesture required', 'NotAllowedError'));
  assert.equal(await denied, false);
  assert.equal(player.getState().status, 'paused');
  assert.equal(player.getState().currentTime, 12);
  assert.equal(errors[0].error.code, 'PLAYBACK_BLOCKED');
  const loads = audio.loadCalls;
  const retried = player.play();
  await resolveLatest(audio, retried);
  assert.equal(player.getState().status, 'playing');
  assert.equal(audio.currentTime, 12);
  assert.equal(audio.loadCalls, loads);
  player.destroy();
});

test('a synchronous native play failure is handled and can be retried', async () => {
  const { audio, player, errors } = fixture();
  await player.select('a');
  audio.nextPlayThrow = new Error('Decoder failed');
  assert.equal(await player.play(), false);
  assert.equal(player.getState().status, 'error');
  assert.equal(errors[0].error.code, 'PLAY_FAILED');
  const retried = player.play();
  await resolveLatest(audio, retried);
  assert.equal(player.getState().status, 'playing');
  player.destroy();
});

test('reordering preserves the active ID, progress and pending request', async () => {
  const { audio, player } = fixture();
  const pending = player.select('b', { autoplay: true });
  audio.metadata(100);
  audio.tick(23);
  const loads = audio.loadCalls;
  player.setEpisodes([c, a, { ...b, title: 'Новое название' }]);
  assert.equal(player.getState().episodeId, 'b');
  assert.equal(player.getState().index, 2);
  assert.equal(player.getState().currentTime, 23);
  assert.equal(audio.loadCalls, loads);
  assert.equal(await resolveLatest(audio, pending), true);
  assert.equal(player.getState().status, 'playing');
  player.destroy();
});

test('removing an active episode stops and prevents late completion from changing state', async () => {
  const { audio, player, errors } = fixture();
  const pending = player.select('a', { autoplay: true });
  const call = audio.playCalls[0];
  player.setEpisodes([b, c]);
  assert.deepEqual(player.getState(), {
    episodeId: null, index: -1, mode: 'single', status: 'idle', currentTime: 0, duration: 0
  });
  assert.equal(audio.src, '');
  assert.equal(audio.paused, true);
  call.reject(new DOMException('Removed', 'AbortError'));
  assert.equal(await pending, false);
  assert.equal(errors.length, 0);
  player.destroy();
});

test('replacing an active audio source pauses it and invalidates its old play request', async () => {
  const { audio, player, errors } = fixture();
  const pending = player.select('a', { autoplay: true });
  const oldCall = audio.playCalls[0];
  audio.metadata(60);
  audio.tick(16);
  player.setEpisodes([{ ...a, src: 'blob:replacement' }, b]);
  assert.equal(player.getState().episodeId, 'a');
  assert.equal(player.getState().status, 'paused');
  assert.equal(player.getState().currentTime, 0);
  assert.equal(player.getState().duration, 0);
  assert.equal(audio.src, 'blob:replacement');
  assert.equal(audio.playCalls.length, 1, 'source replacement must not autoplay');
  oldCall.reject(new Error('Old decoder failed'));
  assert.equal(await pending, false);
  assert.equal(errors.length, 0);
  player.setEpisodes([{ ...a, src: '' }, b]);
  assert.equal(player.getState().status, 'idle');
  assert.equal(player.getState().episodeId, 'a');
  player.destroy();
});

test('seeking clamps finite values, preserves playback and rejects NaN', async () => {
  const { audio, player } = fixture();
  assert.equal(player.seek(10), false);
  const pending = player.select('a', { autoplay: true });
  audio.metadata(60);
  await resolveLatest(audio, pending);
  assert.equal(player.seek(1000), true);
  assert.equal(audio.currentTime, 60);
  assert.equal(player.getState().status, 'playing');
  assert.equal(player.seek(-5), true);
  assert.equal(player.getState().currentTime, 0);
  assert.equal(player.seek(28.25), true);
  assert.equal(audio.currentTime, 28.25);
  assert.equal(player.seek(NaN), false);
  assert.equal(player.seek(Infinity), false);
  assert.equal(player.getState().currentTime, 28.25);
  assert.equal(audio.playCalls.length, 1);
  player.destroy();
});

test('a seek before metadata is applied and clamped when duration arrives', async () => {
  const { audio, player } = fixture();
  audio.rejectSeekUntilMetadata = true;
  await player.select('a');
  assert.equal(player.seek(80), true);
  assert.equal(player.getState().currentTime, 80);
  assert.equal(audio.currentTime, 0);
  audio.metadata(30);
  assert.equal(audio.currentTime, 30);
  assert.equal(player.getState().currentTime, 30);
  assert.equal(player.getState().duration, 30);
  player.destroy();
});

test('stop retains the selected episode, resets time and prevents automatic continuation', async () => {
  const { audio, player } = fixture();
  const pending = player.playAll({ fromId: 'b' });
  audio.metadata(40);
  await resolveLatest(audio, pending);
  audio.tick(14);
  player.stop();
  assert.equal(player.getState().episodeId, 'b');
  assert.equal(player.getState().index, 1);
  assert.equal(player.getState().currentTime, 0);
  assert.equal(player.getState().status, 'idle');
  assert.equal(audio.currentTime, 0);
  audio.dispatchEvent(new Event('ended'));
  assert.equal(audio.playCalls.length, 1);
  assert.equal(player.getState().episodeId, 'b');
  player.destroy();
});

test('next and previous preserve mode and the playing/paused intent', async () => {
  const { audio, player } = fixture([a, missing, b, c]);
  await player.select('a');
  player.next();
  assert.equal(player.getState().episodeId, 'missing');
  assert.equal(player.getState().status, 'idle');
  assert.equal(audio.playCalls.length, 0);
  player.previous();
  assert.equal(player.getState().episodeId, 'a');
  const all = player.playAll();
  await resolveLatest(audio, all);
  player.next();
  assert.equal(player.getState().episodeId, 'b');
  assert.equal(player.getState().mode, 'all');
  assert.equal(player.getState().status, 'loading');
  await resolveLatest(audio);
  player.pause();
  const calls = audio.playCalls.length;
  player.previous();
  assert.equal(player.getState().episodeId, 'a');
  assert.equal(player.getState().status, 'paused');
  assert.equal(audio.playCalls.length, calls);
  player.previous();
  assert.equal(player.getState().episodeId, 'a');
  player.destroy();
});

test('stale native error, pause and ended events cannot change a new active source', async () => {
  const { audio, player, errors } = fixture();
  const pending = player.select('b', { autoplay: true, mode: 'all' });
  audio.metadata(50);
  await resolveLatest(audio, pending);
  audio.currentSrc = a.src;
  audio.error = { code: 3, message: 'Old resource failed' };
  audio.dispatchEvent(new Event('error'));
  assert.equal(player.getState().status, 'playing');
  audio.currentSrc = b.src;
  audio.error = null;
  // Events queued by a previous resource are ignored if the new element state
  // is not actually paused or ended.
  audio.dispatchEvent(new Event('pause'));
  audio.dispatchEvent(new Event('ended'));
  assert.equal(player.getState().episodeId, 'b');
  assert.equal(player.getState().status, 'playing');
  assert.equal(errors.length, 0);
  player.destroy();
});

test('a current media error stops audio, invalidates a pending play and is retryable', async () => {
  const { audio, player, errors } = fixture();
  const pending = player.select('a', { autoplay: true });
  const first = audio.playCalls[0];
  audio.error = { code: 3, message: 'Decode failure' };
  audio.dispatchEvent(new Event('error'));
  assert.equal(player.getState().status, 'error');
  assert.equal(errors.at(-1).error.code, 'MEDIA_ERROR');
  assert.equal(audio.paused, true);
  first.reject(new Error('Decode failure'));
  assert.equal(await pending, false);
  assert.equal(errors.length, 1);
  const retry = player.play();
  await resolveLatest(audio, retry);
  assert.equal(player.getState().status, 'playing');
  player.destroy();
});

test('native pause is reflected and waiting/playing events preserve the selected episode', async () => {
  const { audio, player } = fixture();
  const pending = player.select('a', { autoplay: true });
  await resolveLatest(audio, pending);
  audio.dispatchEvent(new Event('waiting'));
  assert.equal(player.getState().status, 'loading');
  audio.dispatchEvent(new Event('playing'));
  assert.equal(player.getState().status, 'playing');
  audio.pause();
  assert.equal(player.getState().status, 'paused');
  assert.equal(player.getState().episodeId, 'a');
  audio.dispatchEvent(new Event('playing'));
  assert.equal(player.getState().status, 'paused');
  player.destroy();
});

test('getState and onState snapshots cannot mutate internal player state', async () => {
  const { player, states } = fixture();
  await player.select('a');
  const snapshot = player.getState();
  snapshot.episodeId = 'wrong';
  states.at(-1).status = 'wrong';
  assert.equal(player.getState().episodeId, 'a');
  assert.equal(player.getState().status, 'paused');
  player.destroy();
});

test('destroy releases the audio and ignores late events and unresolved play results', async () => {
  const { audio, player, states, errors } = fixture();
  const pending = player.select('a', { autoplay: true });
  const call = audio.playCalls[0];
  player.destroy();
  const count = states.length;
  assert.equal(audio.src, '');
  assert.equal(audio.paused, true);
  audio.metadata(100);
  audio.tick(30);
  audio.error = { code: 3 };
  audio.dispatchEvent(new Event('error'));
  call.reject(new DOMException('Disposed', 'AbortError'));
  assert.equal(await pending, false);
  assert.equal(await player.play(), false);
  assert.equal(await player.select('a'), false);
  assert.equal(player.seek(10), false);
  assert.equal(states.length, count);
  assert.equal(errors.length, 0);
  assert.deepEqual(player.getState(), {
    episodeId: null, index: -1, mode: 'single', status: 'idle', currentTime: 0, duration: 0
  });
  player.destroy();
});
