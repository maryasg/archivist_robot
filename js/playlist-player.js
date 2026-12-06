import { MAX_EPISODES } from './episode-model.js';

const emptyState = () => ({
  episodeId: null, index: -1, mode: 'single', status: 'idle', currentTime: 0, duration: 0
});
const finiteTime = value => Number.isFinite(value) && value > 0 ? value : 0;

function playbackError(message, code, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause) { error.cause = cause; error.name = cause.name || 'Error'; }
  return error;
}

/** Owns one supplied HTMLAudioElement; does not create elements or access the DOM. */
export function createPlaylistPlayer({ audio, onState = () => {}, onError = () => {} } = {}) {
  if (!audio || typeof audio.play !== 'function' || typeof audio.pause !== 'function' ||
      typeof audio.load !== 'function' || typeof audio.addEventListener !== 'function' ||
      typeof audio.removeEventListener !== 'function') {
    throw new TypeError('Для проигрывателя нужен один audio element');
  }

  let episodes = [];
  let state = emptyState();
  let disposed = false;
  let changingMedia = false;
  let wantsPlayback = false;
  let operation = 0;
  let sourceRevision = 0;
  let source = '';
  let playPromise = null;
  let pendingSeek = null;
  const listeners = [];

  audio.autoplay = false;
  audio.loop = false;
  audio.preload = 'metadata';
  audio.pause();

  const getState = () => ({ ...state });
  const active = () => episodes[state.index]?.id === state.episodeId ? episodes[state.index] : null;
  const emit = () => { if (!disposed) onState(getState()); };

  function mutateMedia(action) {
    changingMedia = true;
    try { return action(); }
    finally { changingMedia = false; }
  }

  function invalidatePlayback() {
    operation += 1;
    wantsPlayback = false;
    playPromise = null;
  }

  function hasCurrentSource() {
    if (disposed || changingMedia || !source || !active()) return false;
    const assigned = typeof audio.getAttribute === 'function' ? audio.getAttribute('src') : audio.src;
    if (assigned !== source) return false;
    // currentSrc can still refer to the old file until load() has selected the new resource.
    return !audio.currentSrc || !audio.src || audio.currentSrc === audio.src;
  }

  function readClock() {
    state.duration = finiteTime(audio.duration);
    const value = pendingSeek === null ? finiteTime(audio.currentTime) : pendingSeek;
    state.currentTime = state.duration ? Math.min(value, state.duration) : value;
  }

  function applyPendingSeek() {
    if (pendingSeek === null || !(audio.readyState >= 1)) return;
    const duration = finiteTime(audio.duration);
    const target = duration ? Math.min(pendingSeek, duration) : pendingSeek;
    try {
      mutateMedia(() => { audio.currentTime = target; });
      pendingSeek = null;
    } catch { /* A later metadata/canplay event can make seeking available. */ }
  }

  function fail(error, status = 'error') {
    invalidatePlayback();
    mutateMedia(() => audio.pause());
    state.status = status;
    if (source) readClock();
    emit();
    if (!disposed) onError(error, getState());
    return false;
  }

  function loadEpisode(index, mode) {
    invalidatePlayback();
    sourceRevision += 1;
    pendingSeek = null;
    const episode = episodes[index] || null;
    source = episode?.src || '';
    state = {
      episodeId: episode?.id || null,
      index: episode ? index : -1,
      mode: mode === 'all' ? 'all' : 'single',
      status: source ? 'paused' : 'idle',
      currentTime: 0,
      duration: 0
    };
    try {
      mutateMedia(() => {
        audio.pause();
        if (source) audio.src = source;
        else if (typeof audio.removeAttribute === 'function') audio.removeAttribute('src');
        else audio.src = '';
        audio.load();
      });
    } catch (cause) {
      fail(playbackError('Не удалось открыть запись. Попробуйте загрузить аудиофайл ещё раз.', 'LOAD_FAILED', cause));
      return false;
    }
    emit();
    return true;
  }

  function setEpisodes(raw) {
    if (disposed) return getState();
    const seen = new Set();
    const next = [];
    for (const value of Array.isArray(raw) ? raw.slice(0, MAX_EPISODES) : []) {
      if (!value || typeof value.id !== 'string' || !value.id || seen.has(value.id)) continue;
      seen.add(value.id);
      next.push({ id: value.id, title: typeof value.title === 'string' ? value.title : '', src: typeof value.src === 'string' ? value.src.trim() : '' });
    }
    const selectedId = state.episodeId;
    episodes = next;
    if (selectedId === null) { emit(); return getState(); }
    const index = episodes.findIndex(episode => episode.id === selectedId);
    if (index < 0) loadEpisode(-1, state.mode);
    else if (episodes[index].src !== source) loadEpisode(index, state.mode);
    else { state.index = index; emit(); }
    return getState();
  }

  function select(id, { autoplay = false, mode = 'single' } = {}) {
    if (disposed) return Promise.resolve(false);
    const index = episodes.findIndex(episode => episode.id === id);
    if (index < 0) return Promise.resolve(false);
    if (state.episodeId === id && source === episodes[index].src) {
      state.mode = mode === 'all' ? 'all' : 'single';
      emit();
    } else if (!loadEpisode(index, mode)) return Promise.resolve(false);
    // onState may synchronously select a different episode or destroy the player.
    if (disposed || state.episodeId !== id) return Promise.resolve(false);
    return autoplay ? play() : Promise.resolve(true);
  }

  function firstPlayable(start, step = 1) {
    for (let i = start; i >= 0 && i < episodes.length; i += step) {
      if (episodes[i].src) return i;
    }
    return -1;
  }

  function playAll({ fromId } = {}) {
    if (disposed) return Promise.resolve(false);
    const start = fromId === undefined ? 0 : episodes.findIndex(episode => episode.id === fromId);
    if (start < 0) return Promise.resolve(false);
    const index = firstPlayable(start);
    if (index < 0) {
      if (!loadEpisode(episodes[start] ? start : -1, 'all')) return Promise.resolve(false);
      return Promise.resolve(fail(playbackError('В этой части очереди нет аудио. Загрузите запись хотя бы для одного эпизода.', 'NO_AUDIO')));
    }
    if (state.episodeId === episodes[index].id) stop();
    return select(episodes[index].id, { autoplay: true, mode: 'all' });
  }

  function play() {
    if (disposed) return Promise.resolve(false);
    let episode = active();
    if (!episode) {
      const index = firstPlayable(0);
      if (index >= 0) return select(episodes[index].id, { autoplay: true, mode: state.mode });
      if (episodes.length) return select(episodes[0].id, { autoplay: true, mode: state.mode });
      return Promise.resolve(fail(playbackError('Добавьте эпизод и загрузите его аудиозапись.', 'NO_EPISODES')));
    }
    if (!episode.src) return Promise.resolve(fail(playbackError('Для эпизода «' + (episode.title || 'Без названия') + '» не загружено аудио.', 'MISSING_AUDIO')));
    if (wantsPlayback && playPromise) return playPromise;
    if (wantsPlayback && state.status === 'playing' && audio.paused === false) return Promise.resolve(true);

    if (state.status === 'error' || audio.error) {
      const id = episode.id;
      if (!loadEpisode(state.index, state.mode) || disposed || state.episodeId !== id) return Promise.resolve(false);
      episode = active();
    }
    if (state.status === 'ended' || audio.ended || (state.duration > 0 && state.currentTime >= state.duration)) seek(0);
    wantsPlayback = true;
    const token = ++operation;
    const revision = sourceRevision;
    state.status = 'loading';
    emit();
    if (disposed || token !== operation || revision !== sourceRevision) return Promise.resolve(false);

    const current = () => !disposed && token === operation && revision === sourceRevision;
    const rejected = cause => {
      if (!current()) return false;
      const blocked = cause?.name === 'NotAllowedError';
      const aborted = cause?.name === 'AbortError';
      const message = blocked
        ? 'Браузер не запустил аудио. Нажмите «Воспроизвести» ещё раз.'
        : aborted ? 'Воспроизведение прервано. Нажмите «Воспроизвести», чтобы повторить.'
          : 'Не удалось воспроизвести запись. Попробуйте загрузить MP3 или повторить запуск.';
      return fail(playbackError(message, blocked ? 'PLAYBACK_BLOCKED' : aborted ? 'PLAYBACK_ABORTED' : 'PLAY_FAILED', cause), blocked || aborted ? 'paused' : 'error');
    };
    let result;
    try { result = audio.play(); }
    catch (cause) { return Promise.resolve(rejected(cause)); }
    const pending = Promise.resolve(result).then(() => {
      if (!current()) return false;
      playPromise = null;
      if (!wantsPlayback || audio.paused === true) {
        wantsPlayback = false;
        state.status = 'paused';
        readClock(); emit();
        return false;
      }
      state.status = 'playing';
      readClock(); emit();
      return true;
    }, rejected);
    playPromise = pending;
    return pending;
  }

  function pause() {
    if (disposed) return getState();
    invalidatePlayback();
    mutateMedia(() => audio.pause());
    if (source) {
      readClock();
      if (state.status !== 'ended') state.status = 'paused';
    } else state.status = 'idle';
    emit();
    return getState();
  }

  function stop() {
    if (disposed) return getState();
    invalidatePlayback();
    mutateMedia(() => {
      audio.pause();
      try { audio.currentTime = 0; pendingSeek = null; }
      catch { pendingSeek = source ? 0 : null; }
    });
    state.currentTime = 0;
    state.status = 'idle';
    emit();
    return getState();
  }

  function seek(seconds) {
    if (disposed || !source || !Number.isFinite(seconds)) return false;
    const target = Math.max(0, state.duration ? Math.min(seconds, state.duration) : seconds);
    pendingSeek = target;
    try {
      mutateMedia(() => { audio.currentTime = target; });
      if (audio.readyState >= 1) pendingSeek = null;
    } catch { /* Retain the target until metadata becomes available. */ }
    state.currentTime = target;
    if (state.status === 'ended' && (!state.duration || target < state.duration)) state.status = 'paused';
    emit();
    return true;
  }

  function finish() {
    invalidatePlayback();
    mutateMedia(() => audio.pause());
    readClock();
    state.status = source ? 'ended' : 'idle';
    emit();
  }

  function move(step) {
    if (disposed) return getState();
    const start = state.index < 0 ? 0 : state.index + step;
    const index = state.mode === 'all' ? firstPlayable(start, step) : start >= 0 && start < episodes.length ? start : -1;
    if (index < 0) {
      if (step > 0 && state.index >= 0) finish();
      return getState();
    }
    const autoplay = wantsPlayback && (state.status === 'playing' || state.status === 'loading');
    void select(episodes[index].id, { autoplay, mode: state.mode });
    return getState();
  }

  function listen(type, handler) {
    const guarded = () => { if (hasCurrentSource()) handler(); };
    audio.addEventListener(type, guarded);
    listeners.push([type, guarded]);
  }

  ['loadedmetadata', 'durationchange', 'canplay'].forEach(type => listen(type, () => {
    applyPendingSeek(); readClock(); emit();
  }));
  ['timeupdate', 'seeking', 'seeked'].forEach(type => listen(type, () => { readClock(); emit(); }));
  listen('playing', () => {
    if (!wantsPlayback || audio.paused === true) return;
    state.status = 'playing'; readClock(); emit();
  });
  listen('waiting', () => {
    if (!wantsPlayback || audio.paused === true) return;
    state.status = 'loading'; emit();
  });
  listen('pause', () => {
    if (audio.paused !== true || audio.ended) return;
    invalidatePlayback(); readClock(); state.status = 'paused'; emit();
  });
  listen('ended', () => {
    if (audio.ended !== true) return;
    const index = wantsPlayback && state.mode === 'all' ? firstPlayable(state.index + 1) : -1;
    if (index >= 0) void select(episodes[index].id, { autoplay: true, mode: 'all' });
    else finish();
  });
  listen('error', () => {
    if (!audio.error) return;
    fail(playbackError('Браузер не смог прочитать запись. Загрузите другой аудиофайл, например MP3.', 'MEDIA_ERROR', audio.error));
  });

  function destroy() {
    if (disposed) return;
    invalidatePlayback();
    disposed = true;
    listeners.forEach(([type, handler]) => audio.removeEventListener(type, handler));
    listeners.length = 0;
    mutateMedia(() => {
      audio.pause();
      if (typeof audio.removeAttribute === 'function') audio.removeAttribute('src');
      else audio.src = '';
      audio.load();
    });
    episodes = [];
    source = '';
    pendingSeek = null;
    state = emptyState();
  }

  return {
    setEpisodes, select, playAll, play, pause, stop,
    next: () => move(1), previous: () => move(-1), seek, getState, destroy
  };
}
