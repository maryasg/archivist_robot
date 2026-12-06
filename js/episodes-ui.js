import { createEpisode, normalizeEpisodes, normalizeRegion, MAX_EPISODES, MAX_REGION_POINTS } from './episode-model.js';
import { createPlaylistPlayer } from './playlist-player.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
let panelSequence = 0;

const clone = value => JSON.parse(JSON.stringify(value));
const clamp = value => Math.max(0, Math.min(1, value));
const finiteDuration = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;

function timeLabel(value) {
  const seconds = Math.max(0, Math.floor(Number(value) || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const remainder = String(seconds % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${remainder}` : `${minutes}:${remainder}`;
}

function node(tag, className, text) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (text !== undefined) result.textContent = text;
  return result;
}

function button(text, className, listener, label) {
  const result = node('button', `ep-button ${className || ''}`, text);
  result.type = 'button';
  if (label) result.setAttribute('aria-label', label);
  result.addEventListener('click', listener);
  return result;
}

function svgNode(tag, attrs = {}) {
  const result = document.createElementNS(SVG_NS, tag);
  Object.entries(attrs).forEach(([name, value]) => result.setAttribute(name, String(value)));
  return result;
}

/**
 * Shared episode player and polygon editor. Asset URLs remain owned by the host.
 * getData(): { episodes, layers: [{ id, name, src }], audio: [{ episodeId, src, name }] }
 * onChange(episodes), onAudioUpload(episodeId, File), onAudioRemove(episodeId)
 * may return a Promise. onTarget receives the saved episode and the player state.
 */
export function createEpisodePanel({
  container,
  mode = 'visitor',
  getData,
  onChange,
  onAudioUpload,
  onAudioRemove,
  onTarget,
  onPlaying,
  onBeforePlay,
  onStatus
}) {
  if (!container || typeof container.append !== 'function') throw new TypeError('Не задан контейнер эпизодов.');
  if (typeof getData !== 'function') throw new TypeError('Не задан источник эпизодов.');

  const editor = mode === 'editor';
  const prefix = `ep-${++panelSequence}`;
  let data = { episodes: [], layers: [], audio: [] };
  let audioByEpisode = new Map();
  let state = { episodeId: null, index: -1, mode: 'single', status: 'idle', currentTime: 0, duration: 0 };
  let destroyed = false;
  let refreshing = false;
  let saving = false;
  let busyEpisodeId = null;
  let playRequest = 0;
  let draft = null;
  let imageReady = false;
  let imageSource = '';
  let selectedSignature = '';
  let targetSignature = '';
  let lastPlaying = null;
  const durations = new Map();
  const rowNodes = new Map();

  const root = node('section', `ep-panel ep-panel--${editor ? 'editor' : 'visitor'}`);
  root.setAttribute('aria-label', editor ? 'Аудиоэпизоды и контуры домов' : 'Аудиоэпизоды');
  const header = node('div', 'ep-heading');
  const headerCopy = node('div', 'ep-heading-copy');
  headerCopy.append(node('p', 'ep-eyebrow', 'Аудиогид'), node('h3', 'ep-title', editor ? 'Эпизоды и дома' : 'Истории домов'));
  const count = node('span', 'ep-count');
  header.append(headerCopy, count);
  const introduction = node('p', 'ep-intro', 'Выберите эпизод или слушайте все подряд. На изображении выделяется дом, связанный с рассказом.');
  const topActions = node('div', 'ep-top-actions');
  const allButton = button('Слушать всё', 'ep-button--primary', () => void startAll());
  topActions.append(allButton);
  let addButton = null;
  if (editor) {
    addButton = button('+ Добавить эпизод', 'ep-button--outline', () => void addEpisode());
    topActions.append(addButton);
  }
  const availability = node('p', 'ep-availability');
  const empty = node('p', 'ep-empty');
  const workspace = node('div', 'ep-workspace');
  const listPane = node('div', 'ep-list-pane');
  const listHeading = node('h4', 'ep-list-heading', 'Эпизоды по порядку');
  listHeading.id = `${prefix}-list-label`;
  const list = node('ol', 'ep-list');
  list.setAttribute('aria-labelledby', listHeading.id);
  listPane.append(listHeading, list);

  const detail = node('section', 'ep-detail');
  detail.setAttribute('aria-label', 'Выбранный эпизод');
  const nowMeta = node('p', 'ep-now-meta');
  const nowTitle = node('h4', 'ep-now-title');
  const playbackStatus = node('p', 'ep-playback-status');
  playbackStatus.setAttribute('aria-live', 'polite');
  const transport = node('div', 'ep-transport');
  const previousButton = button('←', 'ep-button--icon', () => navigate(-1), 'Предыдущий эпизод');
  previousButton.title = 'Предыдущий эпизод';
  const playButton = button('Воспроизвести эпизод', 'ep-button--primary ep-play', () => void playCurrent());
  const pauseButton = button('Пауза', 'ep-button--outline', () => pause());
  const nextButton = button('→', 'ep-button--icon', () => navigate(1), 'Следующий эпизод');
  nextButton.title = 'Следующий эпизод';
  transport.append(previousButton, playButton, pauseButton, nextButton);
  const timeline = node('div', 'ep-timeline');
  const seek = node('input', 'ep-seek');
  seek.type = 'range';
  seek.min = '0';
  seek.max = '0';
  seek.step = '0.1';
  seek.value = '0';
  seek.setAttribute('aria-label', 'Позиция в аудиоэпизоде');
  const times = node('div', 'ep-times');
  const elapsed = node('span', 'ep-elapsed', '0:00');
  const total = node('span', 'ep-total', '—:—');
  times.append(elapsed, total);
  timeline.append(seek, times);
  seek.addEventListener('input', () => {
    player.seek(Number(seek.value));
    elapsed.textContent = timeLabel(Number(seek.value));
  });
  const fromButton = button('Слушать с этого эпизода', 'ep-button--text', () => void startAll(state.episodeId));
  const audioNotice = node('p', 'ep-audio-notice');
  detail.append(nowMeta, nowTitle, playbackStatus, transport, timeline, fromButton, audioNotice);

  let editorFields = null;
  let titleInput = null;
  let layerSelect = null;
  let fileInput = null;
  let fileLabel = null;
  let fileName = null;
  let removeAudioButton = null;
  let moveUpButton = null;
  let moveDownButton = null;
  let deleteButton = null;
  if (editor) {
    editorFields = node('div', 'ep-fields');
    const titleLabel = node('label', 'ep-field');
    titleLabel.append(node('span', 'ep-field-label', 'Название эпизода'));
    titleInput = node('input', 'ep-input');
    titleInput.type = 'text';
    titleInput.maxLength = 120;
    titleInput.autocomplete = 'off';
    titleInput.id = `${prefix}-title`;
    titleLabel.append(titleInput);
    titleInput.addEventListener('change', () => void updateTitle());
    const layerLabel = node('label', 'ep-field');
    layerLabel.append(node('span', 'ep-field-label', 'Изображение слоя'));
    layerSelect = node('select', 'ep-select');
    layerSelect.id = `${prefix}-layer`;
    layerLabel.append(layerSelect);
    layerSelect.addEventListener('change', () => void updateLayer());
    const audioField = node('div', 'ep-audio-field');
    const uploadActions = node('div', 'ep-upload-actions');
    fileLabel = node('label', 'ep-button ep-button--outline ep-file-label', 'Загрузить аудио');
    fileInput = node('input', 'ep-file-input');
    fileInput.type = 'file';
    fileInput.accept = 'audio/*,.mp3,.wav,.m4a,.aac,.ogg,.opus,.webm,.flac';
    fileInput.setAttribute('aria-label', 'Загрузить аудио для выбранного эпизода');
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (file && state.episodeId) void changeAudio(state.episodeId, file);
    });
    fileLabel.append(fileInput);
    removeAudioButton = button('Убрать аудио', 'ep-button--text', () => {
      if (state.episodeId) void changeAudio(state.episodeId, null);
    });
    fileName = node('p', 'ep-file-name');
    uploadActions.append(fileLabel, removeAudioButton);
    audioField.append(uploadActions, fileName);
    editorFields.append(titleLabel, layerLabel, audioField);
    detail.append(editorFields);
  }

  const figure = node('figure', 'ep-figure');
  const imageSurface = node('div', 'ep-image-surface');
  imageSurface.hidden = true;
  imageSurface.setAttribute('role', 'group');
  imageSurface.setAttribute('aria-label', 'Изображение слоя и контур выбранного дома');
  const photo = node('img', 'ep-photo');
  photo.draggable = false;
  photo.decoding = 'async';
  const overlay = svgNode('svg', { viewBox: '0 0 1000 1000', preserveAspectRatio: 'none', 'aria-hidden': 'true', class: 'ep-overlay' });
  const vertices = node('div', 'ep-vertices');
  const photoPlaceholder = node('p', 'ep-photo-placeholder', 'Изображение не загружено.');
  const caption = node('figcaption', 'ep-photo-caption');
  const captionTitle = node('span', 'ep-photo-layer');
  const regionBadge = node('span', 'ep-region-badge');
  caption.append(captionTitle, regionBadge);
  imageSurface.append(photo, overlay, vertices);
  figure.append(imageSurface, photoPlaceholder, caption);
  photo.addEventListener('load', () => {
    imageReady = photo.naturalWidth > 0;
    imageSurface.hidden = !imageReady;
    photoPlaceholder.hidden = imageReady;
    renderRegion();
    updateDisabled();
  });
  photo.addEventListener('error', () => {
    imageReady = false;
    imageSurface.hidden = true;
    photoPlaceholder.hidden = false;
    photoPlaceholder.textContent = 'Не удалось открыть изображение этого слоя.';
    updateDisabled();
  });
  imageSurface.addEventListener('click', event => {
    if (!draft || !imageReady || saving || event.target.closest?.('button')) return;
    const bounds = photo.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const point = [clamp((event.clientX - bounds.left) / bounds.width), clamp((event.clientY - bounds.top) / bounds.height)];
    if (draft.selectedPoint !== null) {
      draft.points[draft.selectedPoint] = point;
      draft.selectedPoint = null;
    } else {
      if (draft.points.length >= MAX_REGION_POINTS) {
        report(`В контуре может быть не больше ${MAX_REGION_POINTS} точек. Можно перенести уже отмеченные точки.`, 'info');
        return;
      }
      draft.points.push(point);
    }
    renderRegion();
  });
  const regionState = node('p', 'ep-region-state');
  detail.append(figure, regionState);

  let markButton = null;
  let drawingTools = null;
  let drawingHint = null;
  let drawingCount = null;
  let doneButton = null;
  let undoButton = null;
  let resetRegionButton = null;
  let cancelButton = null;
  if (editor) {
    const regionActions = node('div', 'ep-region-actions');
    markButton = button('Отметить дом', 'ep-button--outline', beginDrawing);
    regionActions.append(markButton);
    drawingTools = node('div', 'ep-drawing-tools');
    drawingHint = node('p', 'ep-drawing-hint', 'Нажимайте на углы дома по порядку. Чтобы перенести угол, выберите его точку и нажмите новое место. Стрелки клавиатуры перемещают выбранную точку.');
    drawingCount = node('p', 'ep-drawing-count');
    drawingCount.setAttribute('aria-live', 'polite');
    const drawingButtons = node('div', 'ep-drawing-buttons');
    doneButton = button('Готово', 'ep-button--primary', () => void saveDrawing());
    undoButton = button('Отменить точку', 'ep-button--outline', () => {
      if (!draft || !draft.points.length) return;
      draft.points.pop();
      draft.selectedPoint = null;
      renderRegion();
    });
    resetRegionButton = button('Сбросить контур', 'ep-button--text', () => void resetDrawing());
    cancelButton = button('Отмена', 'ep-button--text', cancelDrawing);
    drawingButtons.append(doneButton, undoButton, resetRegionButton, cancelButton);
    drawingTools.append(drawingHint, drawingCount, drawingButtons);
    const orderActions = node('div', 'ep-order-actions');
    moveUpButton = button('↑ Выше', 'ep-button--outline', () => void moveEpisode(-1), 'Переместить эпизод выше в очереди');
    moveDownButton = button('↓ Ниже', 'ep-button--outline', () => void moveEpisode(1), 'Переместить эпизод ниже в очереди');
    deleteButton = button('Удалить эпизод', 'ep-button--danger', () => void deleteEpisode());
    orderActions.append(moveUpButton, moveDownButton, deleteButton);
    detail.append(regionActions, drawingTools, orderActions);
  }

  workspace.append(listPane, detail);
  const message = node('p', 'ep-message');
  message.setAttribute('role', 'status');
  message.setAttribute('aria-live', 'polite');
  const audio = node('audio', 'ep-audio');
  audio.preload = 'metadata';
  audio.hidden = true;
  root.append(header, introduction, topActions, availability, empty, workspace, message, audio);
  container.append(root);

  const player = createPlaylistPlayer({
    audio,
    onState: snapshot => {
      if (destroyed) return;
      state = snapshot;
      if (!refreshing) handleState();
    },
    onError: error => {
      if (!destroyed) report(error?.message || 'Не удалось воспроизвести аудио. Проверьте файл.', 'error');
    }
  });

  function selectedEpisode() {
    return data.episodes.find(episode => episode.id === state.episodeId) || null;
  }

  function report(text, kind = 'info') {
    if (destroyed) return;
    message.textContent = text || '';
    message.dataset.kind = kind;
    if (typeof onStatus === 'function') {
      try { onStatus(text || '', kind); } catch { /* Host notifications cannot interrupt playback. */ }
    }
  }

  function emitTarget(force = false) {
    const episode = selectedEpisode();
    const signature = JSON.stringify(episode);
    if (force || signature !== targetSignature) {
      targetSignature = signature;
      if (typeof onTarget === 'function') {
        try { onTarget(episode ? clone(episode) : null, { ...state }); } catch { report('Не удалось обновить выделение дома.', 'error'); }
      }
    }
    const playing = state.status === 'playing';
    if (playing !== lastPlaying) {
      lastPlaying = playing;
      if (typeof onPlaying === 'function') {
        try { onPlaying(playing); } catch { /* The audio player remains usable if an animation is unavailable. */ }
      }
    }
  }

  function knownDuration(episodeId) {
    const asset = audioByEpisode.get(episodeId);
    const cached = durations.get(episodeId);
    return finiteDuration(asset?.duration) || (cached?.src === asset?.src ? cached.duration : 0);
  }

  function rowSummary(episode) {
    const asset = audioByEpisode.get(episode.id);
    const layer = data.layers.find(item => item.id === episode.layerId);
    const duration = knownDuration(episode.id);
    return [layer?.name || 'Изображение не найдено', asset?.src ? (duration ? timeLabel(duration) : 'Аудио добавлено') : 'Без аудио', episode.region ? 'Дом отмечен' : 'Контур не задан'].join(' · ');
  }

  function renderList() {
    const ids = new Set(data.episodes.map(episode => episode.id));
    for (const [id, row] of rowNodes) {
      if (ids.has(id)) continue;
      row.item.remove();
      rowNodes.delete(id);
    }
    data.episodes.forEach((episode, index) => {
      let row = rowNodes.get(episode.id);
      if (!row) {
        const item = node('li', 'ep-row');
        const select = button('', 'ep-row-select', () => void selectEpisode(episode.id));
        select.classList.remove('ep-button');
        const number = node('span', 'ep-row-number');
        const copy = node('span', 'ep-row-copy');
        const title = node('strong', 'ep-row-title');
        const summary = node('small', 'ep-row-summary');
        copy.append(title, summary);
        select.append(number, copy);
        const play = button('▶', 'ep-row-play', () => void selectEpisode(episode.id, true));
        play.title = 'Воспроизвести эпизод';
        item.append(select, play);
        row = { item, select, number, title, summary, play };
        rowNodes.set(episode.id, row);
      }
      row.select.setAttribute('aria-label', `Выбрать эпизод ${index + 1}: ${episode.title}`);
      row.play.setAttribute('aria-label', `Воспроизвести эпизод: ${episode.title}`);
      row.number.textContent = String(index + 1).padStart(2, '0');
      row.title.textContent = episode.title;
      row.summary.textContent = rowSummary(episode);
      if (list.children[index] !== row.item) list.insertBefore(row.item, list.children[index] || null);
    });
    updateRows();
  }

  function updateRows() {
    data.episodes.forEach(episode => {
      const row = rowNodes.get(episode.id);
      if (!row) return;
      const selected = episode.id === state.episodeId;
      row.item.classList.toggle('ep-row--selected', selected);
      row.item.classList.toggle('ep-row--playing', selected && state.status === 'playing');
      row.select.setAttribute('aria-pressed', String(selected));
      row.summary.textContent = rowSummary(episode);
      row.play.disabled = !audioByEpisode.get(episode.id)?.src || saving || busyEpisodeId !== null;
      row.play.textContent = selected && state.status === 'playing' ? '♪' : '▶';
    });
  }

  function renderSelected(force = false) {
    const episode = selectedEpisode();
    detail.hidden = !episode;
    if (!episode) {
      draft = null;
      selectedSignature = '';
      return;
    }
    const layer = data.layers.find(item => item.id === episode.layerId);
    const asset = audioByEpisode.get(episode.id);
    const signature = JSON.stringify([episode, layer, asset?.name, asset?.src]);
    if (!force && signature === selectedSignature) return;
    selectedSignature = signature;
    if (draft && (draft.episodeId !== episode.id || draft.layerId !== episode.layerId || draft.src !== (layer?.src || ''))) draft = null;
    const index = data.episodes.findIndex(item => item.id === episode.id);
    nowMeta.textContent = `Эпизод ${index + 1} из ${data.episodes.length}`;
    nowTitle.textContent = episode.title;
    if (editor) {
      titleInput.value = episode.title;
      layerSelect.replaceChildren(...data.layers.map(item => {
        const option = node('option', '', item.name);
        option.value = item.id;
        return option;
      }));
      layerSelect.value = episode.layerId;
      fileName.textContent = asset?.src ? (asset.name || 'Аудиофайл добавлен') : 'У этого эпизода пока нет аудио.';
      fileLabel.firstChild.textContent = asset?.src ? 'Заменить аудио' : 'Загрузить аудио';
      fileInput.setAttribute('aria-label', `Загрузить аудио для эпизода: ${episode.title}`);
    }
    captionTitle.textContent = layer ? `${layer.name}${layer.demo ? ' · Условная схема' : ''}` : 'Изображение не найдено';
    photo.alt = layer ? `Изображение слоя «${layer.name}». Дом эпизода «${episode.title}» отмечен контуром, если он задан.` : 'Изображение не найдено';
    const source = typeof layer?.src === 'string' ? layer.src : '';
    if (source !== imageSource) {
      imageSource = source;
      imageReady = false;
      imageSurface.hidden = true;
      photoPlaceholder.hidden = false;
      photoPlaceholder.textContent = source ? 'Загрузка изображения…' : 'Для этого слоя пока нет изображения.';
      if (source) photo.src = source;
      else photo.removeAttribute('src');
      if (source && photo.complete && photo.naturalWidth > 0) {
        imageReady = true;
        imageSurface.hidden = false;
        photoPlaceholder.hidden = true;
      }
    }
    renderRegion();
  }

  function renderRegion() {
    const episode = selectedEpisode();
    const points = draft ? draft.points : (episode?.region?.points || []);
    overlay.replaceChildren();
    vertices.replaceChildren();
    // The image itself defines the box. No object-fit letterboxing or crop is used.
    // Normalized top-left coordinates therefore map identically on every screen.
    const width = photo.naturalWidth || 1000;
    const height = photo.naturalHeight || 1000;
    overlay.setAttribute('viewBox', `0 0 ${width} ${height}`);
    if (points.length >= 2) {
      overlay.append(svgNode(points.length >= 3 ? 'polygon' : 'polyline', {
        points: points.map(([u, v]) => `${u * width},${v * height}`).join(' '),
        class: draft ? 'ep-polygon ep-polygon--draft' : 'ep-polygon',
        'vector-effect': 'non-scaling-stroke'
      }));
    }
    imageSurface.classList.toggle('ep-image-surface--editing', Boolean(draft));
    if (draft) {
      points.forEach(([u, v], index) => {
        const handle = button('', 'ep-vertex', event => {
          event.stopPropagation();
          if (!draft || saving) return;
          draft.selectedPoint = draft.selectedPoint === index ? null : index;
          renderRegion();
          vertices.children[index]?.focus({ preventScroll: true });
        }, `Точка ${index + 1}. Выберите точку и новое место на изображении или используйте стрелки клавиатуры.`);
        handle.classList.remove('ep-button');
        handle.style.left = `${u * 100}%`;
        handle.style.top = `${v * 100}%`;
        handle.setAttribute('aria-pressed', String(draft.selectedPoint === index));
        handle.append(node('span', '', String(index + 1)));
        handle.addEventListener('keydown', event => {
          if (!draft || saving || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Delete', 'Backspace'].includes(event.key)) return;
          event.preventDefault();
          if (event.key === 'Delete' || event.key === 'Backspace') {
            draft.points.splice(index, 1);
            draft.selectedPoint = null;
          } else {
            const step = event.shiftKey ? 0.02 : 0.005;
            const [x, y] = draft.points[index];
            draft.points[index] = [clamp(x + (event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0)), clamp(y + (event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0))];
            draft.selectedPoint = index;
          }
          renderRegion();
          vertices.children[Math.min(index, vertices.children.length - 1)]?.focus({ preventScroll: true });
        });
        handle.disabled = saving;
        vertices.append(handle);
      });
    }
    regionBadge.textContent = draft ? 'Разметка' : (episode?.region ? 'Дом отмечен' : 'Без контура');
    regionBadge.classList.toggle('ep-region-badge--set', Boolean(episode?.region) && !draft);
    regionState.textContent = draft
      ? 'Новые точки сохраняются кнопкой «Готово». «Сбросить контур» удаляет сохранённую отметку.'
      : episode?.region
        ? 'Выделен контур дома, связанного с этим эпизодом.'
        : editor
          ? 'Контур дома не задан. Нажмите «Отметить дом» и выберите его углы на изображении.'
          : 'Контур дома для этого эпизода пока не задан. Изображение показано без выделения.';
    if (editor) {
      drawingTools.hidden = !draft;
      markButton.hidden = Boolean(draft);
      markButton.textContent = episode?.region ? 'Изменить контур дома' : 'Отметить дом';
      if (draft) {
        drawingCount.textContent = draft.selectedPoint === null
          ? `Точек: ${draft.points.length}. ${draft.points.length >= 3 ? 'Можно сохранить контур.' : 'Для контура нужны хотя бы 3 точки.'}`
          : `Выбрана точка ${draft.selectedPoint + 1}. Нажмите её новое место на изображении.`;
      }
    }
    updateDisabled();
  }

  function handleState(force = false) {
    const asset = audioByEpisode.get(state.episodeId);
    const duration = finiteDuration(state.duration);
    if (asset?.src && duration) durations.set(state.episodeId, { src: asset.src, duration });
    renderSelected(force);
    updateRows();
    updatePlayer();
    emitTarget(force);
  }

  function updatePlayer() {
    const episode = selectedEpisode();
    const asset = audioByEpisode.get(episode?.id);
    const duration = finiteDuration(state.duration);
    const currentTime = Number.isFinite(state.currentTime) ? Math.max(0, state.currentTime) : 0;
    const statuses = { idle: 'Готов к воспроизведению', loading: 'Загрузка аудио…', playing: 'Воспроизводится', paused: 'Пауза', ended: 'Эпизод завершён', error: 'Аудио недоступно' };
    playbackStatus.textContent = !asset?.src ? 'Для этого эпизода аудио не добавлено' : `${statuses[state.status] || 'Готов к воспроизведению'}${state.mode === 'all' ? ' · очередь эпизодов' : ''}`;
    if (state.status === 'paused' && (currentTime > 0 || state.mode === 'all')) playButton.textContent = state.mode === 'all' ? 'Продолжить очередь' : 'Продолжить эпизод';
    else playButton.textContent = state.status === 'loading' ? 'Загрузка…' : 'Воспроизвести эпизод';
    elapsed.textContent = timeLabel(currentTime);
    total.textContent = duration ? timeLabel(duration) : '—:—';
    seek.max = String(duration || 0);
    seek.value = String(duration ? Math.min(currentTime, duration) : 0);
    seek.setAttribute('aria-valuetext', `${timeLabel(currentTime)} из ${duration ? timeLabel(duration) : 'неизвестной длительности'}`);
    audioNotice.textContent = asset?.src ? '' : editor ? 'Загрузите отдельный аудиофайл для этого эпизода.' : 'Вы можете посмотреть дом или выбрать другой эпизод с аудио.';
    audioNotice.hidden = Boolean(asset?.src);
    updateDisabled();
  }

  function updateDisabled() {
    const episode = selectedEpisode();
    const index = data.episodes.findIndex(item => item.id === episode?.id);
    const blocked = saving || busyEpisodeId !== null;
    const playable = item => Boolean(audioByEpisode.get(item.id)?.src);
    allButton.disabled = blocked || !data.episodes.some(playable);
    const canContinue = index >= 0 && data.episodes.slice(index).some(playable);
    fromButton.disabled = blocked || !canContinue;
    playButton.disabled = blocked || !episode || !playable(episode) || ['playing', 'loading'].includes(state.status);
    pauseButton.disabled = !['playing', 'loading'].includes(state.status);
    seek.disabled = blocked || !episode || !finiteDuration(state.duration);
    const before = index >= 0 ? data.episodes.slice(0, index) : [];
    const after = index >= 0 ? data.episodes.slice(index + 1) : [];
    previousButton.disabled = blocked || (state.mode === 'all' ? !before.some(playable) : !before.length);
    nextButton.disabled = blocked || (state.mode === 'all' ? !after.some(playable) : !after.length);
    if (editor) {
      const metadataDisabled = blocked || typeof onChange !== 'function';
      addButton.disabled = metadataDisabled || data.episodes.length >= MAX_EPISODES || !data.layers.length;
      addButton.title = data.episodes.length >= MAX_EPISODES ? `Можно добавить не больше ${MAX_EPISODES} эпизодов` : '';
      titleInput.disabled = metadataDisabled || !episode;
      layerSelect.disabled = metadataDisabled || !episode || Boolean(draft);
      fileInput.disabled = blocked || !episode || typeof onAudioUpload !== 'function';
      fileLabel.classList.toggle('ep-file-label--disabled', fileInput.disabled);
      removeAudioButton.disabled = blocked || !episode || !audioByEpisode.get(episode.id)?.src || typeof onAudioRemove !== 'function';
      markButton.disabled = metadataDisabled || !episode || !imageReady;
      doneButton.disabled = metadataDisabled || !draft || draft.points.length < 3;
      undoButton.disabled = metadataDisabled || !draft?.points.length;
      resetRegionButton.disabled = metadataDisabled || !draft?.points.length;
      cancelButton.disabled = saving;
      moveUpButton.disabled = metadataDisabled || index <= 0;
      moveDownButton.disabled = metadataDisabled || index < 0 || index >= data.episodes.length - 1;
      deleteButton.disabled = metadataDisabled || !episode;
    }
    for (const [id, row] of rowNodes) row.play.disabled = blocked || !audioByEpisode.get(id)?.src;
  }

  function refresh() {
    if (destroyed) return;
    refreshing = true;
    try {
      const next = getData() || {};
      const layers = Array.isArray(next.layers) ? next.layers.filter(layer => layer && typeof layer.id === 'string').map(layer => ({ id: layer.id, name: String(layer.name || layer.id), src: typeof layer.src === 'string' ? layer.src : '', demo: layer.demo === true })) : [];
      data = {
        episodes: normalizeEpisodes(next.episodes, layers.map(layer => layer.id)),
        layers,
        audio: Array.isArray(next.audio) ? next.audio.filter(asset => asset && typeof asset.episodeId === 'string') : []
      };
      audioByEpisode = new Map(data.audio.map(asset => [asset.episodeId, asset]));
      for (const [id, cache] of durations) if (audioByEpisode.get(id)?.src !== cache.src) durations.delete(id);
      player.setEpisodes(data.episodes.map(episode => ({ ...episode, src: audioByEpisode.get(episode.id)?.src || '' })));
      if (!player.getState().episodeId && data.episodes.length) void player.select(data.episodes[0].id, { autoplay: false, mode: 'single' });
      state = player.getState();
      count.textContent = `${data.episodes.length} / ${MAX_EPISODES}`;
      const withAudio = data.episodes.filter(episode => audioByEpisode.get(episode.id)?.src).length;
      availability.textContent = data.episodes.length ? `С аудио: ${withAudio} из ${data.episodes.length}. ${withAudio < data.episodes.length ? 'В общей очереди эпизоды без аудио пропускаются.' : 'Эпизоды звучат в указанном порядке.'}` : '';
      empty.textContent = editor ? 'Пока нет эпизодов. Добавьте эпизод, выберите изображение слоя и отметьте на нём нужный дом.' : 'Аудиоэпизоды пока не добавлены.';
      empty.hidden = data.episodes.length > 0;
      workspace.hidden = data.episodes.length === 0;
      renderList();
    } catch (error) {
      report(error?.message || 'Не удалось прочитать эпизоды.', 'error');
    } finally {
      refreshing = false;
    }
    handleState(true);
  }

  async function beforePlay(action) {
    if (destroyed || saving || busyEpisodeId !== null) return false;
    const request = ++playRequest;
    try {
      if (typeof onBeforePlay === 'function') {
        const preparation = onBeforePlay();
        if (preparation && typeof preparation.then === 'function') await preparation;
      }
      if (destroyed || request !== playRequest) return false;
      return await action();
    } catch (error) {
      report(error?.message || 'Не удалось запустить аудио.', 'error');
      return false;
    }
  }

  async function selectEpisode(id, autoplay = false) {
    if (destroyed || !data.episodes.some(episode => episode.id === id)) return false;
    if (draft && draft.episodeId !== id) {
      draft = null;
      report('Несохранённая разметка отменена при выборе другого эпизода.');
    }
    if (autoplay) return beforePlay(() => player.select(id, { autoplay: true, mode: 'single' }));
    playRequest++;
    return player.select(id, { autoplay: false, mode: 'single' });
  }

  async function playCurrent() {
    const episode = selectedEpisode();
    if (!episode || !audioByEpisode.get(episode.id)?.src) return false;
    if (state.status === 'paused') return beforePlay(() => player.play());
    return beforePlay(() => player.select(episode.id, { autoplay: true, mode: 'single' }));
  }

  async function startAll(fromId) {
    const start = fromId ? data.episodes.findIndex(episode => episode.id === fromId) : 0;
    const candidates = data.episodes.slice(Math.max(0, start));
    const available = candidates.filter(episode => audioByEpisode.get(episode.id)?.src).length;
    if (!available) {
      report('В этой очереди пока нет эпизодов с аудио.');
      return false;
    }
    const skipped = candidates.length - available;
    report(skipped ? `В очереди эпизодов с аудио: ${available}. Без аудио пропущено: ${skipped}.` : `В очереди эпизодов: ${available}.`);
    return beforePlay(() => player.playAll(fromId ? { fromId } : {}));
  }

  function navigate(direction) {
    if (destroyed || saving || busyEpisodeId !== null) return;
    playRequest++;
    if (draft) {
      draft = null;
      report('Несохранённая разметка отменена при переключении эпизода.');
    }
    if (direction < 0) player.previous();
    else player.next();
  }

  function pause() {
    if (destroyed) return;
    playRequest++;
    player.pause();
  }

  function stop() {
    if (destroyed) return;
    playRequest++;
    player.stop();
  }

  async function persist(episodes, notice = '', selectId = null) {
    if (!editor || saving || typeof onChange !== 'function') return false;
    saving = true;
    updateDisabled();
    try {
      await onChange(clone(episodes));
      if (destroyed) return false;
      refresh();
      if (selectId && data.episodes.some(episode => episode.id === selectId)) await player.select(selectId, { autoplay: false, mode: 'single' });
      if (notice) report(notice, 'success');
      return true;
    } catch (error) {
      report(error?.message || 'Не удалось сохранить изменения эпизода.', 'error');
      refresh();
      return false;
    } finally {
      saving = false;
      if (!destroyed) updateDisabled();
    }
  }

  async function addEpisode() {
    if (!data.layers.length || data.episodes.length >= MAX_EPISODES) return;
    const layerId = selectedEpisode()?.layerId || data.layers[0].id;
    const episode = createEpisode(layerId, `Эпизод ${data.episodes.length + 1}`);
    draft = null;
    if (await persist([...data.episodes, episode], 'Эпизод добавлен. Выберите изображение, аудио и контур дома.', episode.id)) {
      titleInput.focus();
      titleInput.select();
    }
  }

  async function updateTitle() {
    const episode = selectedEpisode();
    if (!episode) return;
    const title = titleInput.value.trim().slice(0, 120) || episode.title;
    if (title === episode.title) {
      titleInput.value = title;
      return;
    }
    await persist(data.episodes.map(item => item.id === episode.id ? { ...item, title } : item));
  }

  async function updateLayer() {
    const episode = selectedEpisode();
    const layerId = layerSelect.value;
    if (!episode || layerId === episode.layerId || !data.layers.some(layer => layer.id === layerId)) return;
    pause();
    draft = null;
    await persist(data.episodes.map(item => item.id === episode.id ? { ...item, layerId, region: null } : item), 'Изображение изменено. Отметьте дом на новом изображении.');
  }

  async function moveEpisode(direction) {
    const index = data.episodes.findIndex(episode => episode.id === state.episodeId);
    const to = index + direction;
    if (index < 0 || to < 0 || to >= data.episodes.length) return;
    const next = [...data.episodes];
    [next[index], next[to]] = [next[to], next[index]];
    await persist(next, 'Порядок эпизодов сохранён.');
  }

  async function deleteEpisode() {
    const episode = selectedEpisode();
    if (!episode) return;
    const index = data.episodes.findIndex(item => item.id === episode.id);
    const next = data.episodes.filter(item => item.id !== episode.id);
    const nextId = next[Math.min(index, next.length - 1)]?.id || null;
    stop();
    draft = null;
    await persist(next, 'Эпизод удалён.', nextId);
  }

  async function changeAudio(episodeId, file) {
    const callback = file ? onAudioUpload : onAudioRemove;
    if (!editor || saving || busyEpisodeId !== null || typeof callback !== 'function') return;
    const episode = data.episodes.find(item => item.id === episodeId);
    if (!episode) return;
    if (state.episodeId === episodeId) stop();
    busyEpisodeId = episodeId;
    updateDisabled();
    report(file ? 'Сохраняем аудиофайл…' : 'Убираем аудио из эпизода…');
    try {
      if (file) await callback(episodeId, file);
      else await callback(episodeId);
      if (destroyed) return;
      refresh();
      report(file ? `Аудио добавлено: ${episode.title}.` : `Аудио удалено: ${episode.title}.`, 'success');
    } catch (error) {
      report(error?.message || 'Не удалось изменить аудио. Попробуйте ещё раз.', 'error');
    } finally {
      busyEpisodeId = null;
      if (!destroyed) updateDisabled();
    }
  }

  function beginDrawing() {
    const episode = selectedEpisode();
    if (!editor || !episode || !imageReady || saving) return;
    pause();
    draft = {
      episodeId: episode.id,
      layerId: episode.layerId,
      src: imageSource,
      points: episode.region ? clone(episode.region.points) : [],
      selectedPoint: null
    };
    renderRegion();
  }

  function cancelDrawing() {
    if (saving) return;
    draft = null;
    renderRegion();
    report('Несохранённые изменения контура отменены.');
  }

  async function resetDrawing() {
    if (!draft || saving) return;
    const currentDraft = clone(draft);
    const episode = selectedEpisode();
    draft.points = [];
    draft.selectedPoint = null;
    renderRegion();
    if (!episode?.region) return;
    const saved = await persist(data.episodes.map(item => item.id === episode.id ? { ...item, region: null } : item), 'Контур сброшен. Можно отметить дом заново.');
    if (destroyed) return;
    if (!saved && state.episodeId === currentDraft.episodeId) draft = currentDraft;
    renderRegion();
  }

  async function saveDrawing() {
    if (!draft || saving || draft.points.length < 3) return;
    const currentDraft = draft;
    const region = normalizeRegion({ points: draft.points });
    if (!region) {
      report('Контур не сохранён. Нужны хотя бы три разные точки вокруг дома; линии контура не должны пересекаться.', 'error');
      return;
    }
    const episodeId = draft.episodeId;
    draft = null;
    const saved = await persist(data.episodes.map(episode => episode.id === episodeId ? { ...episode, region } : episode), region ? 'Контур дома сохранён.' : 'Контур дома удалён.');
    if (destroyed) return;
    if (!saved && state.episodeId === episodeId) draft = currentDraft;
    renderRegion();
  }

  function onVisibilityChange() {
    if (document.hidden && ['playing', 'loading'].includes(state.status)) {
      pause();
      report('Воспроизведение приостановлено: вкладка скрыта.');
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange);
  refresh();

  return {
    refresh,
    stop,
    pause,
    getState: () => ({ ...player.getState() }),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      playRequest++;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      player.destroy();
      if (typeof onPlaying === 'function') {
        try { onPlaying(false); } catch { /* Host cleanup is independent of DOM cleanup. */ }
      }
      if (typeof onTarget === 'function') {
        try { onTarget(null, { ...state, status: 'idle', episodeId: null, index: -1, currentTime: 0, duration: 0 }); } catch { /* Host cleanup is independent of DOM cleanup. */ }
      }
      root.remove();
      rowNodes.clear();
      durations.clear();
      draft = null;
    }
  };
}
