import { DEFAULT_LAYOUT, DEFAULT_LAYERS } from './geometry.js';
import { readSettings, writeSettings, saveAsset, removeAsset, replaceAssets, blobToDataURL } from './storage.js';
import { normalizeEpisodes, episodeAudioId, isEpisodeAudioId } from './episode-model.js';
import { createEpisodePanel } from './episodes-ui.js';
import { defaultEpisodes, episodesForSettings, decodeProject, isKnownAssetId, MAX_PROJECT_BYTES, MAX_ASSETS_BYTES, MAX_PUBLISHED_BYTES, LAYER_IDS } from './project-format.js';
import { loadPublishedProject } from './public-project.js';

const $ = id => document.getElementById(id);
const clone = value => JSON.parse(JSON.stringify(value));
const bounded = (value, min, max, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
};
const format = value => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(value);
const assetMap = new Map();
const assetURLs = new Map();
let engine = null;
let saveTimer = null;
let demoFrame = null;
let demoStartedAt = 0;
let audioURL = null;
let activeChapter = -1;
let loadedCamera = null;
let storageWorks = true;
let episodePanel = null;
let currentEpisode = null;
let projectReady = false;
let replacingProject = false;

function freshState() {
  return {
    version: 2, layout: clone(DEFAULT_LAYOUT),
    layers: DEFAULT_LAYERS.map(layer => ({
      id: layer.id, name: layer.name, widthCm: layer.widthCm,
      heightCm: layer.heightCm, xCm: 0, elevationCm: 0, visible: true, opacity: 1
    })),
    selected: 4, view: 'perspective',
    edges: true, grid: false, guide: false, robot: true, robotPlaying: false,
    cues: [0, 15, 30, 45, 60], customCues: false,
    episodes: defaultEpisodes(), contentSource: 'local', publishedRevision: ''
  };
}

function normalize(raw) {
  const next = freshState();
  if (!raw || typeof raw !== 'object' || ![1, 2].includes(raw.version)) return next;
  const layout = raw.layout || {};
  next.layout.widthCm = bounded(layout.widthCm, 80, 180, 125);
  next.layout.gapCm = bounded(layout.gapCm, 5, 40, 25);
  next.layout.frontMarginCm = bounded(layout.frontMarginCm, 5, 30, 10);
  next.layout.backMarginCm = bounded(layout.backMarginCm, 3, 30, 5);
  next.layers = next.layers.map((layer, i) => {
    const value = Array.isArray(raw.layers) ? raw.layers[i] : null;
    if (!value || value.id !== layer.id) return layer;
    return {
      id: layer.id,
      name: String(value.name || layer.name).slice(0, 80),
      widthCm: bounded(value.widthCm, 2, 200, layer.widthCm),
      heightCm: bounded(value.heightCm, 2, 80, layer.heightCm),
      xCm: bounded(value.xCm, -100, 100, 0),
      elevationCm: bounded(value.elevationCm, -30, 30, 0),
      visible: value.visible !== false,
      opacity: bounded(value.opacity, 0, 1, 1)
    };
  });
  next.selected = Math.round(bounded(raw.selected, 0, 4, 4));
  if (['perspective', 'front', 'left', 'right', 'top'].includes(raw.view)) next.view = raw.view;
  ['edges', 'grid', 'guide', 'robot'].forEach(key => { if (typeof raw[key] === 'boolean') next[key] = raw[key]; });
  if (Array.isArray(raw.cues) && raw.cues.length === 5) {
    next.cues = raw.cues.map((time, i) => bounded(time, 0, 3600, i * 15));
    for (let i = 0; i < 5; i++) {
      const minimum = i ? next.cues[i - 1] + 0.1 : 0;
      next.cues[i] = Math.min(3600 - (4 - i) * 0.1, Math.max(minimum, next.cues[i]));
    }
  }
  next.customCues = raw.customCues === true;
  next.episodes = episodesForSettings(raw);
  next.contentSource = raw.contentSource === 'published' ? 'published' : 'local';
  next.publishedRevision = String(raw.publishedRevision || '').slice(0, 80);
  return next;
}

const stored = readSettings();
let state = normalize(stored);
if (stored && stored.camera) loadedCamera = stored.camera;

function status(text, kind = 'info') {
  $('status').textContent = text;
  $('status').dataset.kind = kind;
}

function saveSoon(localEdit = true) {
  if (!projectReady || replacingProject) return;
  if (localEdit) state.contentSource = 'local';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const snapshot = engine && engine.getSnapshot();
      writeSettings({ ...state, camera: snapshot && snapshot.camera });
      $('settings-persistence').textContent = storageWorks ? 'Сохранено в этом браузере' : 'Настройки сохранены. Фотографии — только в текущем сеансе';
    } catch {
      storageWorks = false;
      $('settings-persistence').textContent = 'Автосохранение недоступно. Скачайте проект';
    }
  }, 220);
}

function sourceFor(i) {
  return assetURLs.get(state.layers[i].id) || DEFAULT_LAYERS[i].src;
}

function checkAssetBudget(replacingId, bytes) {
  const current = [...assetMap.values()].reduce((sum, item) => sum + (item.id === replacingId ? 0 : item.blob.size), 0);
  if (current + bytes > MAX_ASSETS_BYTES) throw new Error('Общий размер материалов больше 150 МБ. Используйте уменьшенные фотографии или короткие MP3.');
}

function clearRegionsForLayer(layerId) {
  state.episodes = state.episodes.map(ep => ep.layerId === layerId ? { ...ep, region: null } : ep);
  if (currentEpisode?.layerId === layerId) {
    currentEpisode = state.episodes.find(ep => ep.id === currentEpisode.id) || null;
    engine?.clearActiveRegion();
  }
}

function applyEpisodeTarget(episode) {
  currentEpisode = episode;
  const index = episode ? state.layers.findIndex(layer => layer.id === episode.layerId) : -1;
  if (index < 0) { engine?.clearActiveRegion(); return; }
  state.selected = index;
  if (!state.layers[index].visible) {
    state.layers[index].visible = true;
    syncLayer(index);
    updateMetrics();
  }
  // Region selection never falls back to lighting the entire photographic row.
  engine?.setActiveRegion(index, episode.region?.points || null);
  renderLayers(); renderInspector();
}

function initEpisodes() {
  episodePanel = createEpisodePanel({
    container: $('episodes-editor'), mode: 'editor',
    getData: () => ({
      episodes: state.episodes,
      layers: state.layers.map((layer, i) => ({ id: layer.id, name: layer.name, src: sourceFor(i), demo: !assetMap.has(layer.id) })),
      audio: state.episodes.flatMap(ep => {
        const id = episodeAudioId(ep.id);
        const asset = assetMap.get(id);
        return asset ? [{ episodeId: ep.id, src: assetURLs.get(id), name: asset.name }] : [];
      }),
    }),
    onChange(episodes) {
      state.episodes = normalizeEpisodes(episodes, LAYER_IDS);
      const kept = new Set(state.episodes.map(ep => episodeAudioId(ep.id)));
      if (currentEpisode && !state.episodes.some(ep => ep.id === currentEpisode.id)) {
        episodePanel?.stop(); currentEpisode = null; engine?.clearActiveRegion();
      }
      for (const [id] of assetMap) {
        if (isEpisodeAudioId(id) && !kept.has(id)) {
          assetMap.delete(id);
          const old = assetURLs.get(id);
          assetURLs.delete(id);
          if (old) setTimeout(() => URL.revokeObjectURL(old), 1000);
          removeAsset(id).catch(() => { storageWorks = false; });
        }
      }
      saveSoon();
    },
    async onAudioUpload(episodeId, file) {
      if (!state.episodes.some(ep => ep.id === episodeId)) throw new Error('Этот эпизод уже удалён');
      if (!file.type.startsWith('audio/')) throw new Error('Выберите аудиофайл, например MP3');
      if (file.size > 50 * 1024 * 1024) throw new Error('Аудиофайл больше 50 МБ');
      const id = episodeAudioId(episodeId);
      checkAssetBudget(id, file.size);
      const asset = { id, blob: file, name: file.name, mime: file.type };
      assetMap.set(id, asset); replaceObjectURL(id, file);
      try { await saveAsset(asset); }
      catch { storageWorks = false; status('Запись открыта в текущем сеансе. Скачайте проект перед закрытием', 'warning'); }
      saveSoon();
    },
    async onAudioRemove(episodeId) {
      const id = episodeAudioId(episodeId);
      assetMap.delete(id);
      const old = assetURLs.get(id); assetURLs.delete(id);
      if (old) setTimeout(() => URL.revokeObjectURL(old), 1000);
      try { await removeAsset(id); } catch { storageWorks = false; }
      saveSoon();
    },
    onTarget: applyEpisodeTarget,
    onPlaying: setRobotPlaying,
    onBeforePlay() {
      stopDemo(false);
      $('audio-player').pause();
      const id = episodePanel?.getState().episodeId;
      applyEpisodeTarget(state.episodes.find(episode => episode.id === id) || null);
    },
    onStatus: status,
  });
}

function syncLayer(i) {
  if (engine) engine.setLayer(i, { ...state.layers[i], src: sourceFor(i) });
}

function syncAll() {
  if (!engine) return;
  engine.setLayout(state.layout);
  state.layers.forEach((_, i) => syncLayer(i));
  engine.setEdges(state.edges);
  engine.setGrid(state.grid);
  engine.setAlignmentGuide?.(state.guide, 9.4);
  engine.setRobotVisible(state.robot);
  engine.setRobotPlaying(state.robotPlaying);
  if (currentEpisode) applyEpisodeTarget(currentEpisode);
  else engine.setActiveLayer(state.selected);
}

function updateMetrics() {
  const depth = state.layout.gapCm * 4 + state.layout.frontMarginCm + state.layout.backMarginCm;
  $('base-depth').textContent = format(depth) + ' см';
  $('base-area').textContent = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(state.layout.widthCm * depth / 10000) + ' м²';
  $('visible-count').textContent = state.layers.filter(layer => layer.visible).length;
  const userImages = state.layers.filter(layer => assetMap.has(layer.id)).length;
  $('demo-notice').textContent = userImages === 5
    ? 'Ваши изображения · физический размер каждого слоя настраивается отдельно'
    : 'Условные фасады: ' + (5 - userImages) + ' из 5. Загрузите свои PNG для точной проверки перекрытий.';
  $('demo-notice').dataset.complete = userImages === 5 ? 'true' : 'false';
  document.querySelectorAll('[data-gap]').forEach(button => {
    const active = Number(button.dataset.gap) === state.layout.gapCm;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function renderLayers() {
  const list = $('layers-list');
  list.replaceChildren();
  state.layers.forEach((layer, index) => {
    const card = node('div', 'layer-card' + (index === state.selected ? ' is-selected' : '') + (!layer.visible ? ' is-hidden' : ''));
    const button = node('button', 'layer-select');
    button.type = 'button';
    button.setAttribute('aria-label', 'Настроить слой ' + layer.name);
    button.setAttribute('aria-pressed', String(index === state.selected));
    const preview = node('img', 'layer-preview');
    preview.src = sourceFor(index);
    preview.alt = '';
    const copy = node('span', 'layer-copy');
    copy.append(node('strong', '', (index + 1) + '. ' + layer.name));
    copy.append(node('small', '', assetMap.has(layer.id) ? 'Ваше изображение' : 'Условная схема'));
    button.append(preview, copy);
    button.addEventListener('click', () => selectLayer(index));
    const toggle = node('input', 'layer-toggle');
    toggle.type = 'checkbox';
    toggle.id = 'layer-visible-' + index;
    toggle.checked = layer.visible;
    toggle.setAttribute('aria-label', 'Показывать слой ' + layer.name);
    toggle.title = layer.visible ? 'Скрыть слой' : 'Показать слой';
    toggle.addEventListener('change', () => {
      state.layers[index].visible = toggle.checked;
      syncLayer(index); renderLayers(); updateMetrics(); saveSoon();
    });
    card.append(button, toggle);
    list.append(card);
  });
}

function renderInspector() {
  const layer = state.layers[state.selected];
  $('layer-name').value = layer.name;
  $('layer-width').value = layer.widthCm;
  $('layer-height').value = layer.heightCm;
  $('layer-x').value = layer.xCm;
  $('layer-y').value = layer.elevationCm;
  $('layer-opacity').value = layer.opacity;
  const asset = assetMap.get(layer.id);
  $('selected-file').textContent = asset ? asset.name : 'Условный фасад · замените фотографией с прозрачным фоном';
  $('layer-demo').disabled = !asset;
  $('upload-selected').setAttribute('aria-label', 'Загрузить фотографию для ' + layer.name);
}

function selectLayer(index) {
  episodePanel?.pause();
  currentEpisode = null;
  state.selected = index;
  engine?.setActiveLayer(index);
  renderLayers(); renderInspector(); saveSoon();
}

function renderTimeline() {
  const list = $('timeline-list');
  list.replaceChildren();
  state.layers.forEach((layer, i) => {
    const row = node('label', 'cue-row');
    row.classList.toggle('is-active', activeChapter === i);
    const title = node('span', '', (i + 1) + '. ' + layer.name);
    const input = node('input');
    input.type = 'number';
    input.min = '0'; input.max = '3600'; input.step = '0.1';
    input.value = state.cues[i];
    input.setAttribute('aria-label', 'Начало эпизода ' + layer.name + ', секунды');
    input.addEventListener('change', () => {
      const minimum = i ? state.cues[i - 1] + 0.1 : 0;
      const maximum = i < 4 ? state.cues[i + 1] - 0.1 : 3600;
      state.cues[i] = bounded(input.value, minimum, maximum, state.cues[i]);
      input.value = state.cues[i];
      state.customCues = true;
      saveSoon();
      updateChapter($('audio-player').currentTime || 0);
    });
    row.append(title, input, node('small', '', 'с'));
    list.append(row);
  });
}

function updateChapter(time) {
  if (currentEpisode && $('audio-player').paused && demoFrame === null) return;
  let chapter = -1;
  for (let i = 0; i < state.cues.length; i++) if (time >= state.cues[i]) chapter = i;
  if (chapter === activeChapter) return;
  activeChapter = chapter;
  engine?.setActiveLayer(chapter);
  [...$('timeline-list').children].forEach((row, i) => row.classList.toggle('is-active', i === chapter));
  if (chapter >= 0) $('audio-status').textContent = 'Эпизод: ' + state.layers[chapter].name;
}

function setRobotPlaying(playing) {
  state.robotPlaying = playing;
  engine?.setRobotPlaying(playing);
  $('robot-play').setAttribute('aria-pressed', String(playing));
  $('robot-play').textContent = playing ? 'Остановить робота' : 'Пустить робота';
}

function stopDemo(resetHighlight = true) {
  if (demoFrame !== null) cancelAnimationFrame(demoFrame);
  demoFrame = null;
  $('demo-play').disabled = false;
  activeChapter = -1;
  [...$('timeline-list').children].forEach(row => row.classList.remove('is-active'));
  if (resetHighlight) {
    if (currentEpisode) applyEpisodeTarget(currentEpisode);
    else engine?.setActiveLayer(state.selected);
    setRobotPlaying(false);
  }
}

function playDemo() {
  episodePanel?.pause();
  currentEpisode = null;
  $('audio-player').pause();
  stopDemo();
  demoStartedAt = performance.now();
  activeChapter = -1;
  $('demo-play').disabled = true;
  setRobotPlaying(true);
  const duration = Math.max(30, state.cues[4] + 8);
  $('audio-status').textContent = 'Пробный показ без звука';
  function tick(now) {
    const time = (now - demoStartedAt) / 1000;
    updateChapter(time);
    if (time >= duration) {
      stopDemo();
      $('audio-status').textContent = 'Пробный показ завершён';
      return;
    }
    demoFrame = requestAnimationFrame(tick);
  }
  demoFrame = requestAnimationFrame(tick);
}

function replaceObjectURL(id, blob) {
  const previous = assetURLs.get(id);
  const url = URL.createObjectURL(blob);
  assetURLs.set(id, url);
  if (previous) setTimeout(() => URL.revokeObjectURL(previous), 1500);
  return url;
}

async function inspectImage(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new Error('Выберите PNG, JPG или WebP');
  if (file.size > 20 * 1024 * 1024) throw new Error('Изображение больше 20 МБ. Подготовьте уменьшенную копию для просмотра');
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 40000000) {
        reject(new Error('Изображение слишком велико или не читается. Используйте копию до 40 мегапикселей'));
      } else resolve({ width: image.naturalWidth, height: image.naturalHeight });
    };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Не удалось прочитать изображение')); };
    image.src = url;
  });
}

async function uploadImage(file) {
  const index = state.selected;
  const layer = state.layers[index];
  const dimensions = await inspectImage(file);
  // Fit the source inside the supported dimensions without changing its aspect.
  const ratio = dimensions.height / dimensions.width;
  const minimumWidth = Math.max(2, 2 / ratio);
  const maximumWidth = Math.min(200, 80 / ratio);
  if (minimumWidth > maximumWidth) throw new Error('Слишком узкое изображение. Подготовьте отдельный фрагмент фасада.');
  checkAssetBudget(layer.id, file.size);
  const asset = { id: layer.id, blob: file, name: file.name, mime: file.type, ...dimensions };
  assetMap.set(layer.id, asset);
  replaceObjectURL(layer.id, file);
  layer.widthCm = Number(Math.max(minimumWidth, Math.min(maximumWidth, layer.widthCm)).toFixed(3));
  layer.heightCm = Number((layer.widthCm * ratio).toFixed(3));
  // Contours belong to this exact photograph, not an arbitrary replacement.
  clearRegionsForLayer(layer.id);
  syncLayer(index); renderLayers(); renderInspector(); updateMetrics();
  episodePanel?.refresh();
  try { await saveAsset(asset); }
  catch {
    storageWorks = false;
    status('Изображение открыто, но браузер не сохранил его. Скачайте проект перед закрытием', 'warning');
    saveSoon(); return;
  }
  status('Фотография загружена. Укажите размер, затем отметьте контуры домов для её эпизодов', 'success');
  saveSoon();
}

function bindAudio(asset) {
  if (audioURL) URL.revokeObjectURL(audioURL);
  audioURL = URL.createObjectURL(asset.blob);
  $('audio-player').src = audioURL;
  $('audio-status').textContent = asset.name;
  $('audio-player').load();
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = node('a');
  link.href = url; link.download = name;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function exportProject(forPublishing = false) {
  const button = $(forPublishing ? 'export-materials' : 'export-project');
  button.disabled = true;
  status('Собираю проект с изображениями…');
  const exportState = clone(state);
  const exportAssets = [...assetMap.values()];
  const snapshot = engine?.getSnapshot();
  try {
    const files = [];
    const allowedAudio = new Set(exportState.episodes.map(ep => episodeAudioId(ep.id)));
    for (const asset of exportAssets) {
      if (isEpisodeAudioId(asset.id) && !allowedAudio.has(asset.id)) continue;
      files.push({ id: asset.id, name: asset.name, data: await blobToDataURL(asset.blob) });
    }
    const project = {
      format: 'walls-lab-project', version: 2,
      createdAt: new Date().toISOString(),
      settings: { ...exportState, robotPlaying: false, camera: snapshot?.camera },
      assets: files
    };
    const blob = new Blob([JSON.stringify(project)], { type: 'application/json' });
    if (blob.size > (forPublishing ? MAX_PUBLISHED_BYTES : MAX_PROJECT_BYTES)) {
      throw new Error(forPublishing
        ? 'Материалы больше 24 МБ. Для публикации уменьшите экранные копии фото или сожмите аудио в MP3. Обычное сохранение проекта остаётся доступным.'
        : 'Проект больше 210 МБ. Уменьшите изображения или аудиозаписи.');
    }
    download(blob, forPublishing ? 'exhibit.json' : 'pamyat-sten-project-v02.json');
    status(forPublishing
      ? 'Материалы скачаны. Загрузите exhibit.json в корень репозитория, заменив пустой файл: посетители получат фото, аудио и контуры автоматически.'
      : 'Проект скачан: фотографии, отдельные аудиоэпизоды, контуры и настройки включены', 'success');
  } catch (error) { status('Не удалось скачать проект: ' + error.message, 'error'); }
  finally { button.disabled = false; }
}

async function importProject(file) {
  if (file.size > MAX_PROJECT_BYTES) throw new Error('Проект больше 210 МБ');
  const project = JSON.parse(await file.text());
  const { settings, assets } = await decodeProject(project, { inspectImage });
  const next = normalize(settings);
  episodePanel?.stop();
  currentEpisode = null;
  stopDemo();
  $('audio-player').pause();
  try { await replaceAssets(assets); } catch { storageWorks = false; }
  assetMap.clear();
  for (const url of assetURLs.values()) URL.revokeObjectURL(url);
  assetURLs.clear();
  if (audioURL) URL.revokeObjectURL(audioURL);
  audioURL = null;
  $('audio-player').removeAttribute('src');
  $('audio-player').load();
  state = next;
  assets.forEach(asset => {
    assetMap.set(asset.id, asset);
    if (asset.id === 'narration') bindAudio(asset);
    else replaceObjectURL(asset.id, asset.blob);
  });
  syncAll(); syncControls();
  episodePanel?.refresh();
  engine?.setView(state.view);
  if (project.settings.camera) engine?.setCamera(project.settings.camera);
  saveSoon();
  status(storageWorks ? 'Проект открыт' : 'Проект открыт в текущем сеансе; автосохранение изображений недоступно', storageWorks ? 'success' : 'warning');
}

function syncControls() {
  $('gap').value = state.layout.gapCm;
  $('gap-number').value = state.layout.gapCm;
  $('width').value = state.layout.widthCm;
  ['edges', 'grid', 'guide', 'robot'].forEach(key => { $('toggle-' + key).checked = state[key]; });
  document.querySelectorAll('[data-view]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.view === state.view));
    button.classList.toggle('is-active', button.dataset.view === state.view);
  });
  setRobotPlaying(state.robotPlaying);
  renderLayers(); renderInspector(); renderTimeline(); updateMetrics();
}

function changeGap(value) {
  state.layout.gapCm = bounded(value, 5, 40, 25);
  $('gap').value = state.layout.gapCm;
  $('gap-number').value = state.layout.gapCm;
  engine?.setLayout(state.layout);
  updateMetrics(); saveSoon();
}

$('gap').addEventListener('input', event => changeGap(event.target.value));
$('gap-number').addEventListener('change', event => changeGap(event.target.value));
$('width').addEventListener('change', event => {
  state.layout.widthCm = bounded(event.target.value, 80, 180, 125);
  event.target.value = state.layout.widthCm;
  engine?.setLayout(state.layout); updateMetrics(); saveSoon();
});
document.querySelectorAll('[data-gap]').forEach(button => button.addEventListener('click', () => changeGap(button.dataset.gap)));
document.querySelectorAll('[data-view]').forEach(button => button.addEventListener('click', () => {
  state.view = button.dataset.view;
  engine?.setView(state.view); syncControls(); saveSoon();
}));
['edges', 'grid', 'guide', 'robot'].forEach(key => {
  $('toggle-' + key).addEventListener('change', event => {
    state[key] = event.target.checked;
    if (key === 'edges') engine?.setEdges(state[key]);
    if (key === 'grid') engine?.setGrid(state[key]);
    if (key === 'guide') engine?.setAlignmentGuide(state[key], 9.4);
    if (key === 'robot') engine?.setRobotVisible(state[key]);
    saveSoon();
  });
});
$('robot-play').addEventListener('click', () => { setRobotPlaying(!state.robotPlaying); });
$('show-all').addEventListener('click', () => {
  state.layers.forEach((layer, i) => { layer.visible = true; syncLayer(i); });
  renderLayers(); updateMetrics(); saveSoon();
});
$('hide-all').addEventListener('click', () => {
  state.layers.forEach((layer, i) => { layer.visible = false; syncLayer(i); });
  renderLayers(); updateMetrics(); saveSoon();
});
$('layer-name').addEventListener('input', event => {
  state.layers[state.selected].name = event.target.value.slice(0, 80) || DEFAULT_LAYERS[state.selected].name;
  renderLayers(); renderTimeline(); episodePanel?.refresh(); saveSoon();
});
[['layer-width', 'widthCm', 2, 200], ['layer-height', 'heightCm', 2, 80], ['layer-x', 'xCm', -100, 100], ['layer-y', 'elevationCm', -30, 30]].forEach(([id, key, min, max]) => {
  $(id).addEventListener('change', event => {
    const layer = state.layers[state.selected];
    layer[key] = bounded(event.target.value, min, max, layer[key]);
    event.target.value = layer[key]; syncLayer(state.selected); saveSoon();
  });
});
$('layer-opacity').addEventListener('input', event => {
  state.layers[state.selected].opacity = bounded(event.target.value, 0, 1, 1);
  syncLayer(state.selected); saveSoon();
});
$('upload-selected').addEventListener('change', async event => {
  if (event.target.files[0]) {
    try { await uploadImage(event.target.files[0]); } catch (error) { status(error.message, 'error'); }
  }
  event.target.value = '';
});
$('layer-demo').addEventListener('click', async () => {
  const index = state.selected;
  const id = state.layers[index].id;
  assetMap.delete(id);
  const old = assetURLs.get(id);
  if (old) { assetURLs.delete(id); setTimeout(() => URL.revokeObjectURL(old), 1000); }
  try { await removeAsset(id); } catch { storageWorks = false; }
  state.layers[index].widthCm = DEFAULT_LAYERS[index].widthCm;
  state.layers[index].heightCm = DEFAULT_LAYERS[index].heightCm;
  clearRegionsForLayer(id);
  syncLayer(index); renderLayers(); renderInspector(); updateMetrics(); saveSoon();
  episodePanel?.refresh();
  status('Для этого слоя возвращена условная схема');
});
$('reset-layout').addEventListener('click', () => {
  episodePanel?.pause();
  currentEpisode = null;
  stopDemo();
  $('audio-player').pause();
  const images = state.layers.map(layer => ({ widthCm: layer.widthCm, heightCm: layer.heightCm, name: layer.name }));
  const episodes = state.episodes;
  const cues = state.cues;
  const customCues = state.customCues;
  state = freshState();
  Object.assign(state, { episodes, cues, customCues });
  state.layers.forEach((layer, i) => { if (assetMap.has(layer.id)) Object.assign(layer, images[i]); });
  syncAll(); syncControls(); engine?.setView('perspective'); saveSoon();
  episodePanel?.refresh();
  status('Расстановка сброшена. Загруженные фотографии сохранены');
});
$('export-project').addEventListener('click', () => exportProject(false));
$('export-materials').addEventListener('click', () => exportProject(true));
$('load-published').addEventListener('click', async () => {
  $('load-published').disabled = true;
  replacingProject = true;
  clearTimeout(saveTimer);
  document.querySelector('.lab-shell').inert = true;
  episodePanel?.pause(); $('audio-player').pause(); stopDemo();
  const result = await loadPublishedProject({ force: true });
  if (result.loaded && !result.storageError) {
    // pagehide must not overwrite the newly stored project with the old scene.
    state = normalize(result.settings);
    location.reload();
  }
  else {
    replacingProject = false;
    document.querySelector('.lab-shell').inert = false;
    status(result.error?.message || (result.storageError
      ? 'Браузер не сохранил опубликованный проект. Можно скачать exhibit.json из репозитория и открыть через «Открыть проект».'
      : 'В exhibit.json пока нет опубликованных материалов.'), 'warning');
    $('load-published').disabled = false;
  }
});
$('import-project').addEventListener('change', async event => {
  if (event.target.files[0]) {
    try { await importProject(event.target.files[0]); } catch (error) { status('Не удалось открыть проект: ' + error.message, 'error'); }
  }
  event.target.value = '';
});
$('screenshot').addEventListener('click', () => {
  if (!engine) { status('3D-сцена ещё не готова', 'warning'); return; }
  try {
    const data = engine.captureImage();
    const link = node('a'); link.href = data; link.download = 'pamyat-sten-maket.png'; link.click();
    status('Снимок макета скачан', 'success');
  } catch (error) { status('Не удалось сохранить снимок: ' + error.message, 'error'); }
});
$('audio-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  if (file) {
    try {
      if (!file.type.startsWith('audio/')) throw new Error('Выберите аудиофайл');
      if (file.size > 50 * 1024 * 1024) throw new Error('Аудиофайл больше 50 МБ');
      checkAssetBudget('narration', file.size);
      stopDemo(); $('audio-player').pause();
      const asset = { id: 'narration', blob: file, name: file.name, mime: file.type };
      assetMap.set('narration', asset);
      bindAudio(asset);
      try { await saveAsset(asset); } catch { storageWorks = false; }
      status('Запись добавлена. Укажите время начала каждого эпизода', 'success');
      saveSoon();
    } catch (error) { status(error.message, 'error'); }
  }
  event.target.value = '';
});
$('audio-player').addEventListener('loadedmetadata', () => {
  const duration = $('audio-player').duration;
  if (Number.isFinite(duration) && duration > 0 && !state.customCues) {
    state.cues = Array.from({ length: 5 }, (_, i) => Math.round(duration * i / 5 * 10) / 10);
    renderTimeline(); saveSoon(false);
  }
});
$('audio-player').addEventListener('play', () => { episodePanel?.pause(); currentEpisode = null; stopDemo(false); setRobotPlaying(true); updateChapter($('audio-player').currentTime); });
$('audio-player').addEventListener('pause', () => {
  if (demoFrame === null && episodePanel?.getState().status !== 'playing') setRobotPlaying(false);
});
$('audio-player').addEventListener('timeupdate', () => { if ($('audio-player').src) updateChapter($('audio-player').currentTime); });
$('audio-player').addEventListener('ended', () => {
  if (episodePanel?.getState().status !== 'playing') setRobotPlaying(false);
  $('audio-status').textContent = 'Рассказ завершён';
});
$('audio-player').addEventListener('error', () => { if ($('audio-player').getAttribute('src')) $('audio-status').textContent = 'Браузер не смог прочитать запись. Попробуйте MP3'; });
$('demo-play').addEventListener('click', playDemo);
$('stop-demo').addEventListener('click', () => {
  stopDemo(); $('audio-player').pause();
  $('audio-status').textContent = 'Показ остановлен';
});
$('help-button').addEventListener('click', () => $('help-dialog').showModal());
$('close-help').addEventListener('click', () => $('help-dialog').close());
$('help-dialog').addEventListener('click', event => { if (event.target === $('help-dialog')) $('help-dialog').close(); });

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { episodePanel?.pause(); stopDemo(); $('audio-player').pause(); }
});
window.addEventListener('pagehide', () => {
  clearTimeout(saveTimer);
  if (projectReady && !replacingProject) {
    try { writeSettings({ ...state, camera: engine?.getSnapshot().camera }); } catch {}
  }
  episodePanel?.pause(); stopDemo(); $('audio-player').pause();
});

async function boot() {
  document.querySelector('.lab-shell').inert = true;
  syncControls();
  try {
    const published = await loadPublishedProject();
    const assets = published.assets;
    state = normalize(published.settings);
    loadedCamera = published.settings?.camera || null;
    if (published.storageError) storageWorks = false;
    $('published-notice').hidden = !published.available;
    $('published-message').textContent = state.contentSource === 'published'
      ? 'Открыты материалы, размещённые на GitHub.'
      : 'В этом браузере открыт ваш локальный проект. На GitHub также есть опубликованные материалы.';
    if (published.error) status('Материалы из GitHub пока недоступны. ' + published.error.message, 'warning');
    for (const asset of assets) {
      if (!(asset.blob instanceof Blob)) continue;
      if (!isKnownAssetId(asset.id)) continue;
      assetMap.set(asset.id, asset);
      if (asset.id === 'narration') bindAudio(asset);
      else replaceObjectURL(asset.id, asset.blob);
    }
  } catch {
    storageWorks = false;
    $('settings-persistence').textContent = 'Автосохранение изображений недоступно. Можно скачать проект';
  }
  syncControls();
  initEpisodes();
  projectReady = true;
  document.querySelector('.lab-shell').inert = false;
  try {
    const { createScene } = await import('./scene.js');
    engine = createScene({ container: $('scene'), onStatus: status, onSelectLayer: selectLayer });
    syncAll();
    engine.setView(state.view);
    if (loadedCamera) engine.setCamera(loadedCamera);
    await engine.ready;
    if (currentEpisode) applyEpisodeTarget(currentEpisode);
    $('scene-loading').hidden = true;
    $('scene-error').hidden = true;
    status('Вращайте макет мышью или пальцем. Начните с вида сбоку и шага 25 см', 'success');
    // Deliberate small read-only diagnostics surface for support and browser checks.
    window.wallsLab = {
      getState: () => clone({ ...state, assets: [...assetMap.keys()] }),
      getSnapshot: () => engine.getSnapshot(),
      getPlayback: () => episodePanel?.getState(),
      version: '0.2.0'
    };
  } catch (error) {
    $('scene-loading').hidden = true;
    $('scene-error').hidden = false;
    $('scene-error').textContent = 'Не удалось запустить 3D-просмотр. Откройте сайт в актуальном Chrome или Safari с включённым WebGL. ' + error.message;
    status('3D-просмотр недоступен; настройки и загрузка проекта остаются доступны', 'error');
  }
}
boot();
