// Real image tracking. All model coordinates are relative to the tracked image:
// target width = 1, its centre = (0, 0, 0), its surface = local XY.
// The procedural robot is a technical stand-in, not the final archivist asset.
import { DEFAULT_LAYERS } from './geometry.js';
import { isEpisodeAudioId, episodeAudioId } from './episode-model.js';
import { episodesForSettings } from './project-format.js';
import { loadPublishedProject } from './public-project.js';
import { createEpisodePanel } from './episodes-ui.js';
const $ = (id) => document.getElementById(id);
const viewport = $('arViewport');
const ui = {
  start: $('startCamera'), stop: $('stopCamera'), motion: $('toggleMotion'),
  status: $('statusText'), badge: $('trackingBadge'), badgeText: $('badgeText'),
  placeholder: $('cameraPlaceholder'), scan: $('scanGuide'), notice: $('cameraNotice'),
  scale: $('robotScale'), scaleOutput: $('scaleOutput'),
};

let modulesPromise = null;
let session = null;
let generation = 0;
let orientation = 'flat';
let robotScale = 1;
let walkRequested = true;
let pageState = 'idle';

function setState(next, status, badge) {
  pageState = next;
  document.body.dataset.arState = next;
  ui.status.textContent = status;
  ui.badgeText.textContent = badge;
  ui.badge.classList.toggle('found', next === 'found');
  ui.badge.classList.toggle('loading', next === 'loading' || next === 'searching');
  ui.badge.classList.toggle('error', next === 'error');
}

function withTimeout(promise, milliseconds, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(message);
      error.name = 'TimeoutError';
      reject(error);
    }, milliseconds);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function untilAborted(value, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(new DOMException('Cancelled', 'AbortError'));
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    // Keep both handlers attached even after cancellation, so a late rejection
    // from work that cannot itself be aborted never becomes unhandled.
    Promise.resolve(value).then(
      (result) => { signal.removeEventListener('abort', abort); resolve(result); },
      (error) => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

function loadModules() {
  if (!modulesPromise) {
    modulesPromise = Promise.all([
      import('three'), import('mindar-image-three'),
      import('../vendor/mindar/controller-mGt1s8dJ.js'),
    ]).then(([THREE, mindar, controller]) => ({
      THREE, MindARThree: mindar.MindARThree, Controller: controller.C,
    }))
      .catch((error) => { modulesPromise = null; throw error; });
  }
  return modulesPromise;
}

// MindAR 1.2.5 drops the original getUserMedia error and assumes the controller
// already exists on resize/stop. This subclass keeps browser error names and
// aborts late permission grants without changing vendor files.
function safeEngineClass(MindARThree, THREE, Controller) {
  return class SafeMindARThree extends MindARThree {
    constructor(options) {
      super(options);
      this.cancelled = false;
      this.videoAbort = new AbortController();
      this.targetBuffer = options.targetBuffer;
    }

    resize() {
      if (!this.controller || !this.video?.videoWidth || this.cancelled) return;
      super.resize();
    }

    async _startVideo() {
      if (this.cancelled) throw new DOMException('Cancelled', 'AbortError');
      const video = document.createElement('video');
      this.video = video;
      video.autoplay = true;
      video.muted = true;
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.setAttribute('muted', '');
      Object.assign(video.style, { position: 'absolute', top: '0', left: '0', zIndex: '0' });
      this.container.append(video);

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      if (this.cancelled) {
        stream.getTracks().forEach((track) => track.stop());
        throw new DOMException('Cancelled', 'AbortError');
      }
      video.srcObject = stream;
      try {
        await withTimeout(new Promise((resolve, reject) => {
          const signal = this.videoAbort.signal;
          const clear = () => {
            video.removeEventListener('loadedmetadata', ready);
            video.removeEventListener('error', failed);
            signal.removeEventListener('abort', aborted);
          };
          const ready = () => { clear(); resolve(); };
          const failed = () => { clear(); reject(new Error('Не удалось прочитать изображение камеры.')); };
          const aborted = () => { clear(); reject(new DOMException('Cancelled', 'AbortError')); };
          if (signal.aborted) return aborted();
          if (video.readyState >= 1 && video.videoWidth) return ready();
          video.addEventListener('loadedmetadata', ready, { once: true });
          video.addEventListener('error', failed, { once: true });
          signal.addEventListener('abort', aborted, { once: true });
        }), 12000, 'Камера не передала изображение. Закройте другие приложения с камерой и повторите.');
        if (this.cancelled) throw new DOMException('Cancelled', 'AbortError');
        video.width = video.videoWidth;
        video.height = video.videoHeight;
        await video.play();
      } catch (error) {
        stream.getTracks().forEach((track) => track.stop());
        throw error;
      }
    }

    async _startAR() {
      if (this.cancelled) throw new DOMException('Cancelled', 'AbortError');
      // Adapted from the pinned MindARThree adapter. Loading pre-fetched bytes
      // synchronously avoids upstream async-Promise error/cancellation races.
      // Coordinate transforms are the same as in the official adapter.
      const video = this.video;
      const controller = new Controller({
        inputWidth: video.videoWidth, inputHeight: video.videoHeight,
        filterMinCF: this.filterMinCF, filterBeta: this.filterBeta,
        warmupTolerance: this.warmupTolerance, missTolerance: this.missTolerance,
        maxTrack: this.maxTrack,
        onUpdate: ({ type, targetIndex, worldMatrix }) => {
          if (this.cancelled || type !== 'updateMatrix') return;
          for (const anchor of this.anchors) {
            if (anchor.targetIndex !== targetIndex) continue;
            const visible = worldMatrix !== null;
            anchor.group.visible = visible;
            if (visible) {
              const matrix = new THREE.Matrix4();
              matrix.elements = [...worldMatrix];
              matrix.multiply(this.postMatrixs[targetIndex]);
              anchor.group.matrix = matrix;
            }
            if (visible !== anchor.visible) {
              anchor.visible = visible;
              if (visible) anchor.onTargetFound?.();
              else anchor.onTargetLost?.();
            }
            anchor.onTargetUpdate?.();
          }
        },
      });
      this.controller = controller;
      controller.worker.addEventListener('error', () => {
        if (!this.cancelled) this.onRuntimeError?.(new Error('Не удалось запустить обработку мишени. Перезагрузите страницу и повторите.'));
      });
      this.resize();
      const { dimensions } = controller.addImageTargetsFromBuffer(this.targetBuffer);
      this.targetBuffer = null;
      this.postMatrixs = dimensions.map(([width, height]) => {
        const matrix = new THREE.Matrix4();
        matrix.compose(
          new THREE.Vector3(width / 2, height / 2, 0),
          new THREE.Quaternion(),
          new THREE.Vector3(width, width, width),
        );
        return matrix;
      });
      if (this.cancelled) throw new DOMException('Cancelled', 'AbortError');
      // Match the official adapter's awaited warm-up. The pinned controller
      // currently returns void; Promise-returning implementations are supported.
      await untilAborted(controller.dummyRun(video), this.videoAbort.signal);
      if (this.cancelled) throw new DOMException('Cancelled', 'AbortError');
      controller.processVideo(video);
    }
  };
}

function makeRobot(THREE) {
  const group = new THREE.Group();
  const shell = new THREE.MeshStandardMaterial({ color: 0xcbdad5, roughness: 0.38, metalness: 0.18 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x244347, roughness: 0.55 });
  const face = new THREE.MeshStandardMaterial({ color: 0x122f35, roughness: 0.22, metalness: 0.1 });
  const light = new THREE.MeshStandardMaterial({ color: 0x9ee6d0, emissive: 0x62b9a0, emissiveIntensity: 0.7 });
  const joint = new THREE.MeshStandardMaterial({ color: 0x687f7a, roughness: 0.8 });
  const mesh = (geometry, material, parent, x, y, z) => {
    const item = new THREE.Mesh(geometry, material);
    item.position.set(x, y, z); item.castShadow = true; item.receiveShadow = true;
    parent.add(item); return item;
  };
  const upper = new THREE.Group(); group.add(upper);
  mesh(new THREE.BoxGeometry(0.175, 0.18, 0.115), shell, upper, 0, 0.29, 0);
  mesh(new THREE.BoxGeometry(0.1, 0.065, 0.008), dark, upper, 0, 0.30, 0.061);
  mesh(new THREE.SphereGeometry(0.012, 12, 8), light, upper, 0, 0.30, 0.071);
  mesh(new THREE.CylinderGeometry(0.028, 0.03, 0.04, 16), joint, upper, 0, 0.40, 0);
  mesh(new THREE.BoxGeometry(0.22, 0.15, 0.15), shell, upper, 0, 0.48, 0);
  mesh(new THREE.BoxGeometry(0.19, 0.115, 0.012), face, upper, 0, 0.48, 0.081);
  mesh(new THREE.SphereGeometry(0.012, 12, 8), light, upper, -0.047, 0.49, 0.093);
  mesh(new THREE.SphereGeometry(0.012, 12, 8), light, upper, 0.047, 0.49, 0.093);
  const mouthCurve = new THREE.QuadraticBezierCurve3(new THREE.Vector3(-0.033, 0.46, 0.095), new THREE.Vector3(0, 0.435, 0.095), new THREE.Vector3(0.033, 0.46, 0.095));
  mesh(new THREE.TubeGeometry(mouthCurve, 12, 0.004, 6, false), light, upper, 0, 0, 0);
  mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.035, 8), joint, upper, 0, 0.57, 0);
  mesh(new THREE.SphereGeometry(0.014, 12, 8), light, upper, 0, 0.59, 0);
  const legs = [];
  const arms = [];
  for (const sign of [-1, 1]) {
    const leg = new THREE.Group(); leg.position.set(sign * 0.052, 0.19, 0); group.add(leg); legs.push(leg);
    mesh(new THREE.SphereGeometry(0.028, 12, 8), joint, leg, 0, 0, 0);
    mesh(new THREE.CylinderGeometry(0.028, 0.032, 0.125, 12), shell, leg, 0, -0.07, 0);
    mesh(new THREE.BoxGeometry(0.071, 0.045, 0.12), dark, leg, 0, -0.16, 0.018);
    const arm = new THREE.Group(); arm.position.set(sign * 0.12, 0.36, 0); upper.add(arm); arms.push(arm);
    mesh(new THREE.SphereGeometry(0.031, 12, 8), joint, arm, 0, 0, 0);
    mesh(new THREE.CylinderGeometry(0.022, 0.025, 0.12, 12), shell, arm, 0, -0.065, 0);
    mesh(new THREE.SphereGeometry(0.026, 12, 8), dark, arm, 0, -0.14, 0);
  }
  return {
    group,
    animate(time, moving) {
      const swing = moving ? Math.sin(time * 6.4) * 0.38 : 0;
      legs[0].rotation.x = swing; legs[1].rotation.x = -swing;
      arms[0].rotation.x = -swing * 0.8; arms[1].rotation.x = swing * 0.8;
      upper.position.y = moving ? Math.abs(Math.sin(time * 6.4)) * 0.008 : 0;
    },
  };
}

function buildStage(THREE, engine) {
  const anchor = engine.addAnchor(0);
  const stage = new THREE.Group();
  anchor.group.add(stage);
  const robot = makeRobot(THREE);
  stage.add(robot.group);
  const floor = new THREE.Mesh(new THREE.BoxGeometry(1.12, 0.012, 0.34), new THREE.MeshStandardMaterial({ color: 0xf0e9d8, roughness: 0.95, transparent: true, opacity: 0.78 }));
  floor.position.y = -0.012; floor.receiveShadow = true; stage.add(floor);
  const linePoints = [new THREE.Vector3(-0.47, -0.003, 0.10), new THREE.Vector3(0.47, -0.003, 0.10)];
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(linePoints), new THREE.LineDashedMaterial({ color: 0x346f61, dashSize: 0.025, gapSize: 0.018 }));
  line.computeLineDistances(); stage.add(line);
  engine.scene.add(new THREE.HemisphereLight(0xffffff, 0x687b71, 2.7));
  const key = new THREE.DirectionalLight(0xfff0d7, 2.5); key.position.set(0.5, 1.3, 2); engine.scene.add(key);
  return { anchor, stage, robot };
}

function applyPlacement() {
  if (!session?.stage) return;
  const { stage, robot } = session;
  if (orientation === 'flat') {
    // Robot Y-up -> image normal +Z, suitable for a face-up target on a table.
    stage.rotation.set(Math.PI / 2, 0, 0);
    stage.position.set(0, 0, 0.006);
  } else {
    // A vertical target gets a small virtual shelf in front of its bottom edge.
    stage.rotation.set(0, 0, 0);
    stage.position.set(0, -0.31, 0.13);
  }
  robot.group.scale.setScalar(robotScale * 0.72);
}

function disposeEngine(engine) {
  if (!engine) return;
  engine.cancelled = true;
  engine.videoAbort?.abort();
  try { engine.renderer?.setAnimationLoop(null); } catch { /* not initialised */ }
  try { engine.controller?.stopProcessVideo(); } catch { /* initialisation incomplete */ }
  try { engine.controller?.worker?.terminate(); } catch { /* worker already terminated */ }
  const stream = engine.video?.srcObject;
  stream?.getTracks().forEach((track) => track.stop());
  if (engine.video) { engine.video.srcObject = null; engine.video.remove(); }
  engine.scene?.traverse((object) => {
    object.geometry?.dispose();
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) material?.dispose();
  });
  try { engine.renderer?.dispose(); engine.renderer?.forceContextLoss(); } catch { /* context unavailable */ }
  engine.scene?.clear();
  engine.anchors = [];
  engine.targetBuffer = null;
  engine.renderer?.domElement.remove();
  engine.cssRenderer?.domElement.remove();
  engine.controller = null;
}

function stopSession({ message = 'Камера выключена. Можно начать новую проверку.', error = false } = {}) {
  generation += 1;
  const previous = session;
  session = null;
  previous?.abort.abort();
  if (previous?.engine) disposeEngine(previous.engine);
  // Also stop any stream obtained by an interrupted attempt.
  viewport.querySelectorAll('video').forEach((video) => {
    video.srcObject?.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
  });
  viewport.replaceChildren();
  ui.start.disabled = false; ui.start.textContent = error ? 'Попробовать ещё раз' : 'Открыть камеру';
  ui.stop.disabled = true; ui.motion.disabled = true;
  ui.placeholder.hidden = false; ui.scan.hidden = true;
  if (!error) ui.notice.hidden = true;
  setState(error ? 'error' : 'stopped', message, error ? 'Нужна проверка' : 'Камера выключена');
}

function errorMessage(error) {
  switch (error?.name) {
    case 'NotAllowedError': return 'Доступ к камере не разрешён. Разрешите камеру в настройках этого сайта и нажмите «Попробовать ещё раз».';
    case 'NotFoundError': case 'DevicesNotFoundError': return 'Камера не найдена. Откройте эту страницу на телефоне с камерой.';
    case 'NotReadableError': case 'TrackStartError': return 'Камера занята или недоступна. Закройте другие приложения с камерой и повторите.';
    case 'OverconstrainedError': return 'Не удалось выбрать камеру. Попробуйте открыть страницу в обычном браузере телефона.';
    case 'SecurityError': return 'Браузер запретил камеру. Откройте страницу напрямую по HTTPS, вне встроенного окна другого приложения.';
    case 'TimeoutError': return error.message;
    default: return error?.message?.startsWith('Не удалось') ? error.message : 'Не удалось запустить AR. Проверьте загрузку файлов сайта и поддержку WebGL, затем повторите в Safari или Chrome на телефоне.';
  }
}

async function startCamera() {
  if (session) return;
  ui.notice.hidden = true;
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    const message = 'Для камеры нужен HTTPS. Откройте опубликованную страницу GitHub Pages на телефоне. Локально на компьютере поддерживается localhost.';
    stopSession({ message, error: true }); ui.notice.textContent = message; ui.notice.hidden = false; return;
  }
  const token = ++generation;
  const current = { token, abort: new AbortController(), engine: null, tracked: false, time: 0 };
  session = current;
  ui.start.disabled = true; ui.start.textContent = 'Загрузка…'; ui.stop.disabled = false;
  ui.motion.disabled = true; ui.placeholder.hidden = true; ui.scan.hidden = true;
  setState('loading', 'Загружаем движок распознавания и мишень…', 'Подготовка AR');
  const isCurrent = () => session === current && token === generation;
  try {
    const [modules, bytes] = await withTimeout(Promise.all([
      loadModules(),
      fetch(new URL('../assets/ar/card.mind', import.meta.url), { signal: current.abort.signal })
        .then((response) => { if (!response.ok) throw new Error('Не удалось загрузить файл мишени. Проверьте assets/ar/card.mind на сайте.'); return response.arrayBuffer(); }),
    ]), 30000, 'Файлы AR загружаются слишком долго. Проверьте интернет и попробуйте ещё раз.');
    if (!isCurrent()) return;
    const { THREE, MindARThree, Controller } = modules;
    const SafeMindARThree = safeEngineClass(MindARThree, THREE, Controller);
    current.engine = new SafeMindARThree({
      container: viewport, targetBuffer: bytes, maxTrack: 1,
      uiLoading: 'no', uiScanning: 'no', uiError: 'no',
      warmupTolerance: 3, missTolerance: 6,
    });
    const engine = current.engine;
    engine.onRuntimeError = (error) => {
      if (!isCurrent()) return;
      const message = errorMessage(error);
      stopSession({ message, error: true });
      ui.notice.textContent = message; ui.notice.hidden = false;
    };
    engine.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    Object.assign(current, buildStage(THREE, engine));
    applyPlacement();
    current.anchor.onTargetFound = () => {
      if (!isCurrent()) return;
      current.tracked = true; ui.scan.hidden = true; ui.motion.disabled = false;
      setState('found', walkRequested ? 'Мишень найдена. Немного переместите телефон и проверьте положение робота.' : 'Мишень найдена. Движение робота на паузе.', 'Мишень найдена');
    };
    current.anchor.onTargetLost = () => {
      if (!isCurrent()) return;
      current.tracked = false; ui.scan.hidden = false; ui.motion.disabled = true;
      setState('lost', 'Мишень потеряна. Снова наведите камеру на всю картинку.', 'Ищем мишень');
    };
    engine.renderer.domElement.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      if (!isCurrent()) return;
      const message = 'Графическая память недоступна. Закройте лишние вкладки и запустите проверку снова.';
      stopSession({ message, error: true }); ui.notice.textContent = message; ui.notice.hidden = false;
    });
    setState('loading', 'Разрешите камеру. После этого подготовка распознавания может занять несколько секунд.', 'Запускаем камеру');
    const startup = engine.start();
    // A user can stop while a permission dialog or GPU warm-up is still pending.
    // Once that old attempt settles, clean it again instead of restarting the scene.
    startup.then(() => { if (!isCurrent()) disposeEngine(engine); }, () => { if (!isCurrent()) disposeEngine(engine); });
    await withTimeout(startup, 45000, 'Запуск камеры или распознавания занял слишком много времени. Проверьте разрешение камеры и повторите.');
    if (!isCurrent()) { disposeEngine(engine); return; }
    ui.start.textContent = 'Камера включена'; ui.scan.hidden = current.tracked;
    if (!current.tracked) setState('searching', 'Наведите камеру на тестовую картинку целиком. Не закрывайте её рукой.', 'Ищем мишень');
    let lastFrame = performance.now();
    engine.renderer.setAnimationLoop((now) => {
      if (!isCurrent()) return;
      const delta = Math.min(Math.max((now - lastFrame) / 1000, 0), 0.05); lastFrame = now;
      const moving = current.tracked && walkRequested;
      if (moving) current.time += delta;
      const time = current.time;
      current.robot.group.position.x = Math.sin(time * 0.65) * 0.34;
      const direction = Math.cos(time * 0.65) >= 0 ? 1 : -1;
      const desired = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), direction * Math.PI / 2);
      current.robot.group.quaternion.slerp(desired, Math.min(delta * 8, 1));
      current.robot.animate(time, moving);
      engine.renderer.render(engine.scene, engine.camera);
    });
  } catch (error) {
    if (!isCurrent()) return;
    const message = errorMessage(error);
    stopSession({ message, error: true });
    ui.notice.textContent = message; ui.notice.hidden = false;
    console.warn('AR startup:', error?.name || 'Error', error?.message || 'Unknown error');
  }
}

ui.start.addEventListener('click', startCamera);
ui.stop.addEventListener('click', () => stopSession());
ui.motion.addEventListener('click', () => {
  walkRequested = !walkRequested;
  ui.motion.textContent = walkRequested ? 'Пауза движения' : 'Продолжить движение';
  if (session?.tracked) setState('found', walkRequested ? 'Робот снова идёт. Оставляйте мишень в кадре.' : 'Движение на паузе. Привязка к картинке продолжает работать.', 'Мишень найдена');
});
ui.scale.addEventListener('input', () => {
  robotScale = Number(ui.scale.value) / 100;
  ui.scaleOutput.textContent = `${ui.scale.value}%`;
  applyPlacement();
});
document.querySelectorAll('[data-orientation]').forEach((button) => {
  button.addEventListener('click', () => {
    orientation = button.dataset.orientation;
    document.querySelectorAll('[data-orientation]').forEach((item) => {
      const chosen = item === button;
      item.classList.toggle('selected', chosen); item.setAttribute('aria-pressed', String(chosen));
    });
    applyPlacement();
  });
});
window.addEventListener('pagehide', () => stopSession({ message: 'Камера остановлена при выходе со страницы.' }));
document.addEventListener('visibilitychange', () => {
  if (document.hidden && session) stopSession({ message: 'Камера остановлена, пока страница была скрыта. Нажмите «Открыть камеру», чтобы продолжить.' });
});

// Read-only diagnostics for checking a deployed installation. No camera images,
// microphone input or personal information are stored or sent anywhere.
window.wallsARDiagnostics = () => ({
  state: pageState, orientation, robotScale, motionEnabled: walkRequested,
  targetFound: Boolean(session?.tracked), secureContext: window.isSecureContext,
  activeVideoTracks: [...viewport.querySelectorAll('video')].flatMap((v) => v.srcObject?.getVideoTracks() || []).filter((track) => track.readyState === 'live').length,
});

// The archive is ordinary screen content, independent of spatial tracking.
// It reuses the project files saved by index.html in this browser and URL folder.
const archiveLayers = [
  { id: 'estate', label: 'Усадьба' },
  { id: 'early', label: 'Ранний вид' },
  { id: 'construction', label: 'Перестройка' },
  { id: 'archive', label: 'Поздний архив' },
  { id: 'modern', label: 'Современный вид' },
];
const archive = { assets: new Map(), urls: new Map(), selected: 0, cues: [0, 15, 30, 45, 60], busy: false };
const narration = $('arNarration');
let archiveEpisodePanel = null;
let archiveEpisodes = [];
let episodePlaybackStarted = false;

function initArchiveEpisodes() {
  archiveEpisodePanel = createEpisodePanel({
    container: $('ar-episodes'), mode: 'visitor',
    getData: () => ({
      episodes: archiveEpisodes,
      layers: archiveLayers.map((layer, index) => ({
        id: layer.id, name: layer.label,
        src: archive.urls.get(layer.id) || DEFAULT_LAYERS[index].src,
        demo: !archive.assets.has(layer.id),
      })),
      audio: archiveEpisodes.flatMap(ep => {
        const key = episodeAudioId(ep.id);
        const asset = archive.assets.get(key);
        return asset ? [{ episodeId: ep.id, src: archive.urls.get(key), name: asset.name }] : [];
      }),
    }),
    onTarget(episode) {
      if (!episode) return;
      const index = archiveLayers.findIndex(layer => layer.id === episode.layerId);
      if (index >= 0) showEra(index);
    },
    onBeforePlay() { narration.pause(); episodePlaybackStarted = true; },
    onPlaying(playing) {
      if (!episodePlaybackStarted) return;
      walkRequested = playing;
      ui.motion.textContent = walkRequested ? 'Пауза движения' : 'Продолжить движение';
    },
    onStatus(message) { $('episode-material-status').textContent = message; },
  });
}

function showEra(index, seek = false) {
  archive.selected = Math.max(0, Math.min(4, index));
  const layer = archiveLayers[archive.selected];
  const asset = archive.assets.get(layer.id);
  const image = $('archiveImage');
  image.hidden = !asset;
  $('archiveMissing').textContent = 'Фотография этого слоя ещё не загружена.';
  $('archiveMissing').hidden = Boolean(asset);
  if (asset) {
    const url = archive.urls.get(layer.id);
    if (image.getAttribute('src') !== url) image.src = url;
    image.alt = `Фотография слоя «${layer.label}»`;
  } else {
    image.removeAttribute('src');
  }
  $('archiveCaption').textContent = `${layer.label}${asset ? ' · ' + asset.name : ''}`;
  $('eraCounter').textContent = `${archive.selected + 1} / 5`;
  $('previousEra').disabled = archive.selected === 0;
  $('nextEra').disabled = archive.selected === 4;
  [...$('eraTabs').children].forEach((button, i) => button.setAttribute('aria-pressed', String(i === archive.selected)));
  if (seek && narration.getAttribute('src') && Number.isFinite(narration.duration)) {
    narration.currentTime = Math.min(archive.cues[archive.selected], Math.max(0, narration.duration - 0.01));
  }
}

function syncArchiveWithAudio() {
  if (!$('syncNarration').checked) return;
  let chapter = 0;
  for (let i = 0; i < archive.cues.length; i++) if (narration.currentTime >= archive.cues[i]) chapter = i;
  if (chapter !== archive.selected) showEra(chapter);
}

async function refreshArchive({ forcePublished = false } = {}) {
  if (archive.busy) return;
  archive.busy = true;
  $('refreshArchive').disabled = true;
  try {
    const published = await loadPublishedProject({ force: forcePublished });
    const { assets, settings } = published;
    archiveEpisodePanel?.pause();
    narration.pause();
    narration.removeAttribute('src');
    narration.load();
    for (const url of archive.urls.values()) URL.revokeObjectURL(url);
    archive.assets.clear(); archive.urls.clear();
    for (const asset of assets) {
      if (!(asset.blob instanceof Blob)) continue;
      if (archiveLayers.some((layer) => layer.id === asset.id) || asset.id === 'narration' || isEpisodeAudioId(asset.id)) {
        archive.assets.set(asset.id, asset);
        archive.urls.set(asset.id, URL.createObjectURL(asset.blob));
      }
    }
    archive.cues = [0, 15, 30, 45, 60];
    const cues = settings?.cues;
    if (Array.isArray(cues) && cues.length === 5 && cues.every((value, i) => Number.isFinite(value) && value >= 0 && (i === 0 || value > cues[i - 1]))) archive.cues = [...cues];
    const tabs = $('eraTabs'); tabs.replaceChildren();
    archiveLayers.forEach((layer, index) => {
      const saved = settings?.layers?.find((item) => item.id === layer.id);
      if (saved?.name) layer.label = String(saved.name).slice(0, 80);
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = `${index + 1}. ${layer.label}`;
      button.setAttribute('aria-pressed', 'false');
      button.addEventListener('click', () => showEra(index, true));
      tabs.append(button);
    });
    const hasPhotos = archiveLayers.some((layer) => archive.assets.has(layer.id));
    $('archiveContent').hidden = !hasPhotos;
    $('archiveEmpty').hidden = hasPhotos;
    if (hasPhotos && !archive.assets.has(archiveLayers[archive.selected].id)) archive.selected = archiveLayers.findIndex((layer) => archive.assets.has(layer.id));
    showEra(archive.selected);
    const audio = archive.assets.get('narration');
    $('narrationPanel').hidden = !audio;
    if (audio) {
      narration.src = archive.urls.get('narration');
      narration.load();
      $('narrationName').textContent = audio.name;
      $('narrationStatus').textContent = 'Нажмите ▶ в плеере. Таймкоды настраиваются на странице макета.';
    }
    archiveEpisodes = episodesForSettings(settings);
    if (!archiveEpisodePanel) initArchiveEpisodes();
    else archiveEpisodePanel.refresh();
    $('legacy-archive').hidden = !audio && archiveEpisodes.length > 0;
    $('reload-published-ar').hidden = !published.available || settings?.contentSource === 'published';
    $('episode-material-status').textContent = published.error
      ? 'Опубликованные материалы пока недоступны. ' + published.error.message
      : hasPhotos
        ? 'Выберите эпизод. Контур отмечает нужный дом на фотографии; робот привязан к печатной мишени.'
        : 'Пока показаны условные схемы. Фотографии, записи и контуры добавляются на странице макета.';
  } catch {
    $('archiveEmpty').hidden = false;
    $('archiveEmpty').textContent = 'Не удалось прочитать материалы проекта. Откройте страницу макета в этом же браузере, загрузите файлы и вернитесь сюда.';
  } finally {
    archive.busy = false;
    $('refreshArchive').disabled = false;
  }
}

$('previousEra').addEventListener('click', () => showEra(archive.selected - 1, true));
$('nextEra').addEventListener('click', () => showEra(archive.selected + 1, true));
$('refreshArchive').addEventListener('click', refreshArchive);
$('reload-published-ar').addEventListener('click', () => refreshArchive({ forcePublished: true }));
$('syncNarration').addEventListener('change', syncArchiveWithAudio);
narration.addEventListener('timeupdate', syncArchiveWithAudio);
narration.addEventListener('play', () => { archiveEpisodePanel?.pause(); $('narrationStatus').textContent = 'Рассказ воспроизводится. Фотографии меняются по сохранённым таймкодам, если включена синхронизация.'; syncArchiveWithAudio(); });
narration.addEventListener('ended', () => { $('narrationStatus').textContent = 'Рассказ завершён. Можно просмотреть фотографии вручную.'; });
narration.addEventListener('error', () => { if (narration.getAttribute('src')) $('narrationStatus').textContent = 'Не удалось прочитать запись. Попробуйте загрузить MP3 на странице макета.'; });
$('archiveImage').addEventListener('error', () => {
  $('archiveImage').hidden = true;
  $('archiveMissing').textContent = 'Браузер не смог открыть эту фотографию. Загрузите PNG, JPEG или WebP на странице макета.';
  $('archiveMissing').hidden = false;
});
window.addEventListener('pagehide', () => narration.pause());
document.addEventListener('visibilitychange', () => { if (document.hidden) narration.pause(); });
refreshArchive();
