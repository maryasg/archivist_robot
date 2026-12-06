const base = location.pathname.replace(/[^/]*$/, '');
export const SETTINGS_KEY = 'walls-lab:v1:' + base;
const DATABASE = 'walls-lab-assets:v1:' + base;
let dbPromise;

function database() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    if (!window.indexedDB) { reject(new Error('Хранилище браузера недоступно')); return; }
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('assets', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Закройте другую вкладку этого сайта и повторите'));
  });
  return dbPromise;
}

export function readSettings() {
  try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null'); } catch { return null; }
}

export function writeSettings(settings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

export async function readAssets() {
  const db = await database();
  return new Promise((resolve, reject) => {
    const request = db.transaction('assets', 'readonly').objectStore('assets').getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveAsset(asset) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('assets', 'readwrite');
    tx.objectStore('assets').put(asset);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Сохранение отменено'));
  });
}

export async function removeAsset(id) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('assets', 'readwrite');
    tx.objectStore('assets').delete(id);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

export async function replaceAssets(assets) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('assets', 'readwrite');
    const store = tx.objectStore('assets');
    store.clear();
    assets.forEach(asset => store.put(asset));
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Недостаточно места в браузере'));
  });
}

export function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function dataURLToBlob(value, audio = false) {
  const pattern = audio
    ? /^data:(audio\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/i
    : /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i;
  const match = typeof value === 'string' && value.match(pattern);
  if (!match) throw new Error('Неподдерживаемый формат вложения в проекте');
  const bytes = atob(match[2].replace(/\s/g, ''));
  if (bytes.length > (audio ? 50 : 20) * 1024 * 1024) throw new Error('Вложение в проекте слишком большое');
  return new Blob([Uint8Array.from(bytes, c => c.charCodeAt(0))], { type: match[1] });
}
