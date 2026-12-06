import { DEFAULT_LAYERS } from './geometry.js';
import { normalizeEpisodes, episodeAudioId, isEpisodeAudioId, MAX_EPISODES } from './episode-model.js';
import { dataURLToBlob } from './storage.js';

export const PROJECT_VERSION = 2;
export const MAX_PROJECT_BYTES = 210 * 1024 * 1024;
export const MAX_ASSETS_BYTES = 150 * 1024 * 1024;
export const MAX_PUBLISHED_BYTES = 24 * 1024 * 1024;
export const LAYER_IDS = DEFAULT_LAYERS.map(layer => layer.id);

export function defaultEpisodes() {
  return DEFAULT_LAYERS.map(layer => ({
    id: 'ep-' + layer.id, title: layer.name, layerId: layer.id, region: null,
  }));
}

export function episodesForSettings(settings) {
  return Array.isArray(settings?.episodes)
    ? normalizeEpisodes(settings.episodes, LAYER_IDS)
    : defaultEpisodes();
}

export function isAudioAssetId(id) {
  return id === 'narration' || isEpisodeAudioId(id);
}

export function isKnownAssetId(id) {
  return LAYER_IDS.includes(id) || isAudioAssetId(id);
}

/** Validate every embedded file before replacing the current project. */
export async function decodeProject(project, { inspectImage } = {}) {
  if (!project || project.format !== 'walls-lab-project' || ![1, 2].includes(project.version)
      || !project.settings || ![1, 2].includes(project.settings.version)) {
    throw new Error('Это не проект «Память стен» версии 1 или 2');
  }
  if (project.version === 2 && !Array.isArray(project.settings.episodes)) {
    throw new Error('В проекте отсутствует список эпизодов');
  }
  if (!Array.isArray(project.assets) || project.assets.length > MAX_EPISODES + 6) {
    throw new Error('Некорректный список файлов проекта');
  }
  const episodes = episodesForSettings(project.settings);
  const allowed = new Set([...LAYER_IDS, 'narration', ...episodes.map(ep => episodeAudioId(ep.id))]);
  const seen = new Set();
  const assets = [];
  let total = 0;
  for (const item of project.assets) {
    if (!item || !allowed.has(item.id) || seen.has(item.id)) {
      throw new Error('В проекте есть повторяющийся файл или аудио без соответствующего эпизода');
    }
    seen.add(item.id);
    const audio = isAudioAssetId(item.id);
    const blob = dataURLToBlob(item.data, audio);
    total += blob.size;
    if (total > MAX_ASSETS_BYTES) throw new Error('Общий размер материалов превышает 150 МБ');
    const dimensions = !audio && inspectImage ? await inspectImage(blob) : {};
    assets.push({
      id: item.id, name: String(item.name || item.id).slice(0, 160),
      blob, mime: blob.type, ...dimensions,
    });
  }
  return {
    settings: { ...project.settings, version: PROJECT_VERSION, episodes, robotPlaying: false },
    assets,
    revision: typeof project.createdAt === 'string' ? project.createdAt.slice(0, 80) : '',
  };
}
