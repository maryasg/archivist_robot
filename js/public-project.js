import { readSettings, readAssets, replaceAssets, writeSettings } from './storage.js';
import { decodeProject, MAX_PUBLISHED_BYTES } from './project-format.js';

async function limitedText(response) {
  const length = Number(response.headers?.get('content-length'));
  if (length > MAX_PUBLISHED_BYTES) throw new Error('Опубликованные материалы больше 24 МБ');
  if (!response.body?.getReader) {
    const text = await response.text();
    if (new Blob([text]).size > MAX_PUBLISHED_BYTES) throw new Error('Опубликованные материалы больше 24 МБ');
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PUBLISHED_BYTES) {
        await reader.cancel();
        throw new Error('Опубликованные материалы больше 24 МБ');
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join('');
  } finally { reader.releaseLock(); }
}

/** Both index.html and ar.html can start directly with the published exhibit. */
export async function loadPublishedProject({ force = false } = {}) {
  let settings = readSettings();
  let assets = [];
  let storageError = null;
  try { assets = await readAssets(); } catch (error) { storageError = error; }
  const fallback = () => ({ settings, assets, loaded: false, available: false, storageError });
  async function refreshLocal() {
    try { assets = await readAssets(); } catch (error) { storageError = error; }
    settings = readSettings();
  }
  const mayReplace = () => force || settings?.contentSource === 'published' || (!settings && assets.length === 0);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(new URL('../exhibit.json', import.meta.url), {
      cache: 'no-cache', signal: controller.signal,
    });
    if (!response.ok) {
      if (response.status === 404) { await refreshLocal(); return fallback(); }
      throw new Error('Не удалось загрузить опубликованные материалы: HTTP ' + response.status);
    }
    const project = JSON.parse(await limitedText(response));
    await refreshLocal();
    if (project.settings === null && Array.isArray(project.assets) && project.assets.length === 0) return fallback();
    if (!mayReplace()) return { ...fallback(), available: true };
    // Validate even on repeat visits: the same filename may hold a new revision.
    const decoded = await decodeProject(project);
    // Decode and network IO can outlast an edit in another open page.
    // Re-read before accepting a public revision; local work wins unless forced.
    await refreshLocal();
    if (!mayReplace()) return { ...fallback(), available: true };
    const sameRevision = !force && decoded.revision && decoded.revision === settings?.publishedRevision;
    if (sameRevision && assets.length === decoded.assets.length) return { ...fallback(), available: true };
    settings = { ...decoded.settings, contentSource: 'published', publishedRevision: decoded.revision };
    assets = decoded.assets;
    try {
      await replaceAssets(assets);
      writeSettings(settings);
    } catch (error) { storageError = error; }
    return { settings, assets, loaded: true, available: true, storageError };
  } catch (error) {
    await refreshLocal();
    return { ...fallback(), error: error.name === 'AbortError'
      ? new Error('Опубликованные материалы загружаются слишком долго. Можно повторить позже.') : error };
  } finally { clearTimeout(timer); }
}
