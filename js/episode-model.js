export const MAX_EPISODES = 24;
export const MAX_REGION_POINTS = 128;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const AUDIO_PREFIX = 'episode:';
const POINT_EPSILON = 1e-9;
const AREA_EPSILON = 1e-8;
let fallbackSequence = 0;

function newId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
    if (typeof globalThis.crypto?.getRandomValues === 'function') {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
      return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
    }
  } catch { /* Older or restricted browsers can still create local episodes. */ }
  fallbackSequence += 1;
  return 'ep-' + Date.now().toString(36) + '-' + fallbackSequence.toString(36) + '-' + Math.random().toString(36).slice(2, 12);
}

function validId(id) {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

function titleFor(value, fallback) {
  if (typeof value !== 'string') return fallback;
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120) || fallback;
}

export function createEpisode(layerId, title = 'Новый эпизод') {
  if (typeof layerId !== 'string' || !layerId.trim()) throw new TypeError('Укажите слой для эпизода');
  return { id: newId(), title: titleFor(title, 'Новый эпизод'), layerId, region: null };
}

export function episodeAudioId(id) {
  if (!validId(id)) throw new TypeError('Некорректный идентификатор эпизода');
  return AUDIO_PREFIX + id;
}

export function isEpisodeAudioId(id) {
  return typeof id === 'string' && id.startsWith(AUDIO_PREFIX) && validId(id.slice(AUDIO_PREFIX.length));
}

function samePoint(a, b) {
  return Math.abs(a[0] - b[0]) <= POINT_EPSILON && Math.abs(a[1] - b[1]) <= POINT_EPSILON;
}

function cross(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function onSegment(a, b, point) {
  return Math.abs(cross(a, b, point)) <= POINT_EPSILON &&
    point[0] >= Math.min(a[0], b[0]) - POINT_EPSILON && point[0] <= Math.max(a[0], b[0]) + POINT_EPSILON &&
    point[1] >= Math.min(a[1], b[1]) - POINT_EPSILON && point[1] <= Math.max(a[1], b[1]) + POINT_EPSILON;
}

function segmentsIntersect(a, b, c, d) {
  const abC = cross(a, b, c), abD = cross(a, b, d);
  const cdA = cross(c, d, a), cdB = cross(c, d, b);
  if (((abC > POINT_EPSILON && abD < -POINT_EPSILON) || (abC < -POINT_EPSILON && abD > POINT_EPSILON)) &&
      ((cdA > POINT_EPSILON && cdB < -POINT_EPSILON) || (cdA < -POINT_EPSILON && cdB > POINT_EPSILON))) return true;
  return onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b);
}

/** A region is a simple polygon in image coordinates: origin at the top left. */
export function normalizeRegion(region) {
  if (!region || typeof region !== 'object' || !Array.isArray(region.points)) return null;
  // One extra point is allowed only when it closes the polygon explicitly.
  if (region.points.length < 3 || region.points.length > MAX_REGION_POINTS + 1) return null;
  const points = [];
  for (const point of region.points) {
    if (!Array.isArray(point) || point.length !== 2 ||
        point.some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)) return null;
    const copy = [point[0], point[1]];
    if (!points.length || !samePoint(points[points.length - 1], copy)) points.push(copy);
  }
  if (points.length > 1 && samePoint(points[0], points[points.length - 1])) points.pop();
  if (points.length < 3 || points.length > MAX_REGION_POINTS) return null;

  let twiceArea = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    twiceArea += a[0] * b[1] - b[0] * a[1];
    for (let j = i + 1; j < points.length; j++) {
      if (samePoint(a, points[j])) return null;
    }
  }
  if (Math.abs(twiceArea) <= AREA_EPSILON * 2) return null;

  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    for (let j = i + 1; j < points.length; j++) {
      if (j === i + 1 || (i === 0 && j === points.length - 1)) continue;
      if (segmentsIntersect(a, b, points[j], points[(j + 1) % points.length])) return null;
    }
  }
  return { points };
}

export function normalizeEpisodes(raw, layerIds) {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set((Array.isArray(layerIds) ? layerIds : layerIds instanceof Set ? [...layerIds] : [])
    .filter(id => typeof id === 'string' && id));
  const used = new Set();
  const episodes = [];
  for (const value of raw.slice(0, MAX_EPISODES)) {
    if (!value || typeof value !== 'object' || !allowed.has(value.layerId)) continue;
    let id = value.id;
    if (!validId(id) || used.has(id)) {
      do { id = newId(); } while (used.has(id));
    }
    used.add(id);
    episodes.push({
      id,
      title: titleFor(value.title, 'Эпизод ' + (episodes.length + 1)),
      layerId: value.layerId,
      region: normalizeRegion(value.region)
    });
  }
  return episodes;
}
