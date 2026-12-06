import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { DEFAULT_LAYOUT, DEFAULT_LAYERS, boundedNumber, computeLayout } from './geometry.js';
import { normalizeRegionPoints, regionPhotoPositions, validRegionTriangulation } from './region-geometry.js';

const PHOTO_ALPHA_CUTOFF = 0.08;

// This is a layout simulator, not a material/lighting or AR tracking simulator.
// One scene unit = 1 cm. X points right, Y points up, +Z points to the viewer.
export function createScene({ container, onStatus = () => {}, onSelectLayer = () => {} }) {
  if (!container) throw new Error('Не найден контейнер 3D-сцены.');
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  } catch (error) {
    onStatus('Браузер не смог включить 3D. Попробуйте другой браузер или включите аппаратное ускорение.', 'error');
    throw error;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0xf1f2ed, 0);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.domElement.setAttribute('aria-label', 'Интерактивный макет из пяти слоёв. Перетаскивайте для вращения, прокручивайте для приближения.');
  renderer.domElement.setAttribute('role', 'img');
  renderer.domElement.tabIndex = 0;
  renderer.domElement.style.display = 'block';
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  renderer.domElement.style.touchAction = 'none';
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 3000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.075;
  controls.screenSpacePanning = true;
  controls.minDistance = 25;
  controls.maxDistance = 900;
  controls.maxPolarAngle = Math.PI / 2;
  controls.target.set(0, 12, 0);

  scene.add(new THREE.HemisphereLight(0xf5fbff, 0xa48a69, 2.3));
  const key = new THREE.DirectionalLight(0xfff7e7, 2.1);
  key.position.set(-90, 160, 100);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.camera.left = -180;
  key.shadow.camera.right = 180;
  key.shadow.camera.top = 180;
  key.shadow.camera.bottom = -180;
  key.shadow.camera.near = 1;
  key.shadow.camera.far = 500;
  key.shadow.bias = -0.0002;
  scene.add(key);
  scene.add(key.target);
  const fill = new THREE.DirectionalLight(0xd6e8ec, 0.8);
  fill.position.set(120, 90, -100);
  scene.add(fill);

  let layout = computeLayout(DEFAULT_LAYOUT);
  const layerStates = DEFAULT_LAYERS.map((layer) => ({ ...layer }));
  const layerNodes = [];
  let activeLayer = null;
  let activeRegion = null;
  let activeRegionNode = null;
  let edgesVisible = true;
  let gridVisible = false;
  let guideVisible = false;
  let guideHeightCm = 9.4;
  let currentView = 'perspective';
  let destroyed = false;
  let animationId;
  let lastTime = performance.now();
  let robotTime = 0;
  let robotPlaying = false;
  let robotVisible = true;

  const timber = new THREE.MeshStandardMaterial({ color: 0xc5a882, roughness: 0.95, metalness: 0 });
  const base = new THREE.Mesh(new THREE.BoxGeometry(layout.widthCm, 3.2, layout.depthCm), timber);
  base.position.y = -1.65;
  base.receiveShadow = true;
  scene.add(base);
  const stage = new THREE.Group();
  scene.add(stage);
  const grid = new THREE.Group();
  grid.visible = false;
  scene.add(grid);
  const markers = new THREE.Group();
  scene.add(markers);
  const alignmentGuide = new THREE.Group();
  alignmentGuide.visible = false;
  scene.add(alignmentGuide);

  const robot = makeRobot();
  scene.add(robot.group);

  function status(message, kind = 'info') {
    if (!destroyed) onStatus(message, kind);
  }

  function clearGroup(group) {
    for (const child of [...group.children]) {
      group.remove(child);
      disposeObject(child);
    }
  }

  function makeLayer(index) {
    const group = new THREE.Group();
    group.name = `layer-${index}`;
    const material = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
      alphaTest: PHOTO_ALPHA_CUTOFF,
      transparent: false,
      depthWrite: true,
      toneMapped: false,
    });
    const photo = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
    photo.userData.layerIndex = index;
    photo.visible = false;
    group.add(photo);
    const frameMaterial = new THREE.LineBasicMaterial({ color: 0x7099a3, transparent: true, opacity: 0.55 });
    const frame = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.PlaneGeometry(1, 1)), frameMaterial);
    group.add(frame);
    const slot = new THREE.Mesh(new THREE.BoxGeometry(1, 0.42, 0.75), new THREE.MeshStandardMaterial({ color: 0x8e7051, roughness: 0.85 }));
    slot.position.y = 0.08;
    group.add(slot);
    const led = new THREE.Mesh(new THREE.BoxGeometry(1, 0.1, 0.11), new THREE.MeshBasicMaterial({ color: 0xeeb575 }));
    led.position.set(0, 0.35, 0.28);
    group.add(led);
    stage.add(group);
    return { group, photo, frame, slot, led, token: 0, alpha: null, texture: null, currentSrc: null, pendingSrc: null, pendingPromise: null };
  }

  for (let i = 0; i < 5; i += 1) layerNodes.push(makeLayer(i));

  function updateLayerGeometry(index) {
    const state = layerStates[index];
    const node = layerNodes[index];
    node.group.visible = state.visible;
    node.group.position.set(state.xCm, 0, layout.rowZ[index]);
    node.photo.geometry.dispose();
    node.photo.geometry = new THREE.PlaneGeometry(state.widthCm, state.heightCm);
    node.photo.position.set(0, state.elevationCm + state.heightCm / 2, 0.05);
    const panelHeight = Math.max(1, state.elevationCm + state.heightCm + 1.2);
    const panelWidth = state.widthCm + 1;
    node.frame.geometry.dispose();
    const outlinePlane = new THREE.PlaneGeometry(panelWidth, panelHeight);
    node.frame.geometry = new THREE.EdgesGeometry(outlinePlane);
    outlinePlane.dispose();
    node.frame.position.set(0, panelHeight / 2, 0);
    node.frame.visible = edgesVisible;
    node.slot.scale.x = panelWidth;
    node.led.scale.x = panelWidth - 0.1;
    node.photo.material.opacity = state.opacity;
    // Keep the same source-image cutout at every preview opacity. Three.js
    // applies material opacity before alphaTest; a fixed cutoff hides 5% layers.
    node.photo.material.alphaTest = PHOTO_ALPHA_CUTOFF * state.opacity;
    node.photo.material.transparent = state.opacity < 0.999;
    node.photo.material.depthWrite = state.opacity >= 0.999;
    node.photo.material.needsUpdate = true;
    node.photo.visible = Boolean(node.texture) && state.opacity > 0;
    if (activeRegion?.index === index) rebuildActiveRegion();
    updateHighlight(index);
  }

  function updateHighlight(index) {
    const node = layerNodes[index];
    const isActive = activeLayer === index && !activeRegion;
    node.frame.material.color.set(isActive ? 0x087f83 : 0x7099a3);
    node.frame.material.opacity = isActive ? 1 : 0.55;
    node.led.material.color.set(isActive ? 0x29a8a2 : 0xeeb575);
  }

  function loadLayerTexture(index, src) {
    const node = layerNodes[index];
    if (src === node.currentSrc) {
      // Returning to the currently visible image cancels a newer pending load.
      node.token += 1;
      node.pendingSrc = null;
      node.pendingPromise = null;
      return Promise.resolve(true);
    }
    if (src === node.pendingSrc && node.pendingPromise) return node.pendingPromise;
    const token = ++node.token;
    node.pendingSrc = src;
    node.pendingPromise = new Promise((resolve) => {
      new THREE.TextureLoader().load(src, (texture) => {
        if (destroyed || token !== node.token) {
          texture.dispose();
          resolve(false);
          return;
        }
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
        texture.needsUpdate = true;
        node.texture?.dispose();
        node.texture = texture;
        node.currentSrc = src;
        node.pendingSrc = null;
        node.pendingPromise = null;
        node.photo.material.map = texture;
        node.photo.material.needsUpdate = true;
        node.photo.visible = layerStates[index].opacity > 0;
        node.alpha = alphaMap(texture.image);
        if (activeRegion?.index === index && activeRegionNode) {
          activeRegionNode.visible = node.currentSrc === layerStates[index].src;
        }
        resolve(true);
      }, undefined, () => {
        if (token === node.token) {
          node.pendingSrc = null;
          node.pendingPromise = null;
          status(`Не удалось загрузить изображение «${layerStates[index].name}». Выберите другой файл.`, 'error');
        }
        resolve(false);
      });
    });
    return node.pendingPromise;
  }

  function rebuildGround() {
    base.geometry.dispose();
    base.geometry = new THREE.BoxGeometry(layout.widthCm, 3.2, layout.depthCm);
    clearGroup(grid);
    clearGroup(markers);
    const points = [];
    for (let x = -Math.floor(layout.widthCm / 20) * 10; x <= layout.widthCm / 2; x += 10) {
      points.push(x, 0.02, layout.backZ, x, 0.02, layout.frontZ);
    }
    for (let z = -Math.floor(layout.depthCm / 20) * 10; z <= layout.frontZ; z += 10) {
      points.push(-layout.widthCm / 2, 0.02, z, layout.widthCm / 2, 0.02, z);
    }
    const gridGeometry = new THREE.BufferGeometry();
    gridGeometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
    grid.add(new THREE.LineSegments(gridGeometry, new THREE.LineBasicMaterial({ color: 0x827965, transparent: true, opacity: 0.3 })));
    layout.rowZ.forEach((z, index) => {
      const marker = floorLabel(String(index + 1), 3.1, 3.1, '#405f68', '#eadcc8');
      marker.position.set(-layout.widthCm / 2 + 2, 0.09, z);
      markers.add(marker);
    });
    const viewer = floorLabel('ПЕРЕДНИЙ КРАЙ', 22, 2.8, '#655541', 'transparent');
    viewer.position.set(0, 0.06, layout.frontZ - 1.8);
    markers.add(viewer);
    // Dotted route is a guide for the virtual actor, not a physical tracking target.
    for (let x = -layout.widthCm * 0.34; x < layout.widthCm * 0.34; x += 4.5) {
      const dash = new THREE.Mesh(new THREE.PlaneGeometry(2.3, 0.12), new THREE.MeshBasicMaterial({ color: 0xa28b6b, side: THREE.DoubleSide }));
      dash.rotation.x = -Math.PI / 2;
      dash.position.set(x, 0.07, layout.frontZ - Math.max(3.5, layout.frontMarginCm / 2));
      markers.add(dash);
    }
    robot.group.position.z = layout.frontZ - Math.max(3.5, layout.frontMarginCm / 2);
    rebuildAlignmentGuide();
  }

  function rebuildAlignmentGuide() {
    clearGroup(alignmentGuide);
    const points = [];
    for (let i = 0; i < layerStates.length; i += 1) {
      if (!layerStates[i].visible) continue;
      const half = layerStates[i].widthCm / 2;
      const x = layerStates[i].xCm;
      points.push(x - half, guideHeightCm, layout.rowZ[i] + 0.12, x + half, guideHeightCm, layout.rowZ[i] + 0.12);
    }
    points.push(-layout.widthCm / 2, guideHeightCm, layout.backZ, -layout.widthCm / 2, guideHeightCm, layout.frontZ);
    points.push(layout.widthCm / 2, guideHeightCm, layout.backZ, layout.widthCm / 2, guideHeightCm, layout.frontZ);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
    const guide = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0xd8793d, transparent: true, opacity: 0.92, depthTest: false }));
    guide.renderOrder = 20;
    alignmentGuide.add(guide);
  }

  function setLayout(value = {}) {
    layout = computeLayout({ ...layout, ...value });
    rebuildGround();
    for (let i = 0; i < layerNodes.length; i += 1) updateLayerGeometry(i);
    if (currentView !== 'custom') setView(currentView);
  }

  function setLayer(index, patch = {}) {
    if (!Number.isInteger(index) || index < 0 || index >= 5) return Promise.resolve(false);
    const previous = layerStates[index];
    const next = {
      ...previous,
      visible: patch.visible == null ? previous.visible : Boolean(patch.visible),
      opacity: boundedNumber(patch.opacity, previous.opacity, 0, 1),
      widthCm: boundedNumber(patch.widthCm, previous.widthCm, 2, 200),
      heightCm: boundedNumber(patch.heightCm, previous.heightCm, 2, 80),
      xCm: boundedNumber(patch.xCm, previous.xCm, -100, 100),
      elevationCm: boundedNumber(patch.elevationCm, previous.elevationCm, -30, 30),
      src: typeof patch.src === 'string' && patch.src ? patch.src : previous.src,
    };
    if (typeof patch.name === 'string') next.name = patch.name;
    // Region coordinates belong to one source image, not the replacement image.
    if (next.src !== previous.src && activeRegion?.index === index) clearActiveRegion();
    layerStates[index] = next;
    updateLayerGeometry(index);
    if (guideVisible) rebuildAlignmentGuide();
    return loadLayerTexture(index, next.src);
  }

  function setView(name) {
    const targetY = name === 'front' ? 15 : name === 'top' ? 0 : 10;
    controls.target.set(0, targetY, 0);
    const direction = new THREE.Vector3();
    switch (name) {
      case 'front': direction.set(0, 0, 1); break;
      case 'left': direction.set(-1.7, 0.72, 0.98); break;
      case 'right': direction.set(1.7, 0.72, 0.98); break;
      case 'top': direction.set(0, 1, 0.0001); break;
      default: name = 'perspective'; direction.set(-1.3, 0.95, 1.55);
    }
    direction.normalize();
    const right = new THREE.Vector3().crossVectors(camera.up, direction).normalize();
    const up = new THREE.Vector3().crossVectors(direction, right).normalize();
    const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const xMin = Math.min(-layout.widthCm / 2, ...layerStates.map((layer) => layer.xCm - layer.widthCm / 2 - 0.5));
    const xMax = Math.max(layout.widthCm / 2, ...layerStates.map((layer) => layer.xCm + layer.widthCm / 2 + 0.5));
    const minY = Math.min(-3.4, ...layerStates.map((layer) => layer.elevationCm));
    const maxY = Math.max(12, ...layerStates.map((layer) => layer.heightCm + layer.elevationCm + 1.2));
    let distance = 40;
    for (const x of [xMin, xMax]) for (const y of [minY, maxY]) for (const z of [layout.backZ, layout.frontZ]) {
      const relative = new THREE.Vector3(x, y, z).sub(controls.target);
      const depth = relative.dot(direction);
      distance = Math.max(distance,
        depth + Math.abs(relative.dot(right)) * 1.14 / (tanHalfFov * camera.aspect),
        depth + Math.abs(relative.dot(up)) * 1.14 / tanHalfFov);
    }
    camera.position.copy(controls.target).addScaledVector(direction, distance);
    controls.maxDistance = Math.max(600, distance * 3);
    camera.lookAt(controls.target);
    controls.update();
    currentView = name;
  }

  function setActiveLayer(index) {
    clearActiveRegion();
    activeLayer = Number.isInteger(index) && index >= 0 && index < 5 ? index : null;
    layerNodes.forEach((_, i) => updateHighlight(i));
  }

  function disposeActiveRegionNode() {
    if (!activeRegionNode) return;
    activeRegionNode.removeFromParent();
    disposeObject(activeRegionNode);
    activeRegionNode = null;
  }

  function clearActiveRegion() {
    disposeActiveRegionNode();
    activeRegion = null;
  }

  function rebuildActiveRegion() {
    disposeActiveRegionNode();
    if (!activeRegion) return;
    const { index, points } = activeRegion;
    const state = layerStates[index];
    const node = layerNodes[index];
    const positions = regionPhotoPositions(points, state.widthCm, state.heightCm);
    const group = new THREE.Group();
    group.name = 'active-region';
    // Hide a newly selected region until its own image has finished loading.
    group.visible = Boolean(node.texture) && node.currentSrc === state.src;

    const outlineGeometry = new THREE.BufferGeometry();
    outlineGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    const outline = new THREE.LineLoop(outlineGeometry, new THREE.LineBasicMaterial({
      color: 0x0bddd1, transparent: true, opacity: 1, depthTest: true,
      depthWrite: false, toneMapped: false,
    }));
    outline.name = 'active-region-outline';
    // A tiny physical separation keeps the line stable without drawing through
    // nearer facades. Layer spacing is at least 3 cm; this is 0.015 cm.
    outline.position.z = 0.015;
    outline.renderOrder = 11;
    outline.raycast = () => {};
    group.add(outline);

    const contour = points.map(([u, v]) => new THREE.Vector2(u, v));
    const triangles = THREE.ShapeUtils.triangulateShape(contour, []);
    if (validRegionTriangulation(points, triangles)) {
      const fillGeometry = new THREE.BufferGeometry();
      fillGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      fillGeometry.setIndex(triangles.flat());
      const regionFill = new THREE.Mesh(fillGeometry, new THREE.MeshBasicMaterial({
        color: 0x12c9bd, transparent: true, opacity: 0.055, side: THREE.DoubleSide,
        depthTest: true, depthWrite: false, toneMapped: false,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
      }));
      regionFill.name = 'active-region-fill';
      regionFill.renderOrder = 10;
      regionFill.raycast = () => {};
      group.add(regionFill);
    }
    // Parenting to the photo preserves X, elevation, and the row's Z transform;
    // only the contour's local width/height need rebuilding on geometry edits.
    node.photo.add(group);
    activeRegionNode = group;
  }

  function setActiveRegion(index, value) {
    clearActiveRegion();
    activeLayer = null;
    const points = normalizeRegionPoints(value);
    const valid = Number.isInteger(index) && index >= 0 && index < layerNodes.length && points;
    if (valid) {
      activeRegion = { index, points };
      rebuildActiveRegion();
    }
    layerNodes.forEach((_, i) => updateHighlight(i));
    return Boolean(valid);
  }

  function resize() {
    if (destroyed) return;
    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (currentView !== 'custom') setView(currentView);
  }
  const observer = new ResizeObserver(resize);
  observer.observe(container);

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let down = null;
  const startDrag = () => { currentView = 'custom'; };
  controls.addEventListener('start', startDrag);
  const pointerDown = (event) => { down = { x: event.clientX, y: event.clientY, id: event.pointerId }; };
  const pointerUp = (event) => {
    if (!down || down.id !== event.pointerId || Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5) { down = null; return; }
    down = null;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    // A form edit or a view change can occur between the last frame and click.
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld();
    raycaster.setFromCamera(pointer, camera);
    const meshes = layerNodes.filter((node, i) => layerStates[i].visible && node.photo.visible).map((node) => node.photo);
    const hit = raycaster.intersectObjects(meshes, false).find((entry) => {
      const node = layerNodes[entry.object.userData.layerIndex];
      return alphaAt(node.alpha, entry.uv) / 255 >= PHOTO_ALPHA_CUTOFF;
    });
    if (hit) {
      const index = hit.object.userData.layerIndex;
      setActiveLayer(index);
      onSelectLayer(index);
    }
  };
  renderer.domElement.addEventListener('pointerdown', pointerDown);
  renderer.domElement.addEventListener('pointerup', pointerUp);

  function animate(now) {
    if (destroyed) return;
    const dt = Math.min((now - lastTime) / 1000, 0.05);
    lastTime = now;
    if (robotPlaying && robotVisible && !document.hidden) robotTime += dt;
    const wave = Math.sin(robotTime * 0.45);
    const direction = Math.cos(robotTime * 0.45) >= 0 ? 1 : -1;
    robot.group.position.x = wave * layout.widthCm * 0.28;
    robot.group.position.z = layout.frontZ - Math.max(3.5, layout.frontMarginCm / 2);
    robot.group.rotation.y = robotPlaying ? direction * Math.PI / 2 : 0;
    const swing = robotPlaying ? Math.sin(robotTime * 7.5) * 0.45 : 0;
    robot.legs[0].rotation.x = swing;
    robot.legs[1].rotation.x = -swing;
    robot.arms[0].rotation.x = -swing * 0.7;
    robot.arms[1].rotation.x = swing * 0.7;
    robot.group.position.y = robotPlaying ? Math.abs(Math.sin(robotTime * 7.5)) * 0.1 : 0;
    controls.update();
    if (!document.hidden && container.clientWidth && container.clientHeight) renderer.render(scene, camera);
    animationId = requestAnimationFrame(animate);
  }

  rebuildGround();
  for (let i = 0; i < 5; i += 1) updateLayerGeometry(i);
  resize();
  setView('perspective');
  animationId = requestAnimationFrame(animate);
  const ready = Promise.all(layerStates.map((layer, i) => loadLayerTexture(i, layer.src)));

  return {
    ready,
    canvas: renderer.domElement,
    setLayout,
    setLayer,
    setView,
    setActiveLayer,
    setActiveRegion,
    clearActiveRegion,
    setRobotVisible(value) { robotVisible = Boolean(value); robot.group.visible = robotVisible; },
    setRobotPlaying(value) { robotPlaying = Boolean(value); },
    setEdges(value) { edgesVisible = Boolean(value); layerNodes.forEach((node) => { node.frame.visible = edgesVisible; }); },
    setGrid(value) { gridVisible = Boolean(value); grid.visible = gridVisible; },
    setAlignmentGuide(value, heightCm = 9.4) {
      guideVisible = Boolean(value);
      guideHeightCm = boundedNumber(heightCm, 9.4, 1, 100);
      alignmentGuide.visible = guideVisible;
      rebuildAlignmentGuide();
    },
    resize,
    getSnapshot() {
      return {
        layout: { widthCm: layout.widthCm, gapCm: layout.gapCm, frontMarginCm: layout.frontMarginCm, backMarginCm: layout.backMarginCm, depthCm: layout.depthCm },
        layers: layerStates.map((layer) => ({ ...layer })),
        camera: { position: camera.position.toArray(), target: controls.target.toArray() },
        view: currentView,
        activeLayer,
        activeRegion: activeRegion ? { index: activeRegion.index, points: activeRegion.points.map((point) => [...point]) } : null,
        robotVisible,
        robotPlaying,
        edgesVisible,
        gridVisible,
        guideVisible,
        guideHeightCm,
      };
    },
    setCamera(value) {
      if (Array.isArray(value?.position) && value.position.length === 3 && value.position.every(Number.isFinite)
        && Array.isArray(value?.target) && value.target.length === 3 && value.target.every(Number.isFinite)) {
        camera.position.fromArray(value.position);
        controls.target.fromArray(value.target);
        controls.update();
        currentView = 'custom';
      }
    },
    captureImage() {
      renderer.render(scene, camera);
      return renderer.domElement.toDataURL('image/png');
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cancelAnimationFrame(animationId);
      observer.disconnect();
      controls.removeEventListener('start', startDrag);
      controls.dispose();
      renderer.domElement.removeEventListener('pointerdown', pointerDown);
      renderer.domElement.removeEventListener('pointerup', pointerUp);
      clearActiveRegion();
      disposeObject(scene);
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}

function alphaMap(image) {
  try {
    const max = 1024;
    const ratio = Math.min(1, max / Math.max(image.naturalWidth || image.width, image.naturalHeight || image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round((image.naturalWidth || image.width) * ratio));
    canvas.height = Math.max(1, Math.round((image.naturalHeight || image.height) * ratio));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return { width: canvas.width, height: canvas.height, data: ctx.getImageData(0, 0, canvas.width, canvas.height).data };
  } catch { return null; }
}

function alphaAt(map, uv) {
  if (!map || !uv) return 255;
  const x = Math.min(map.width - 1, Math.max(0, Math.floor(uv.x * map.width)));
  const y = Math.min(map.height - 1, Math.max(0, Math.floor((1 - uv.y) * map.height)));
  return map.data[(y * map.width + x) * 4 + 3];
}

function floorLabel(text, width, height, color, background) {
  const canvas = document.createElement('canvas');
  canvas.width = width > 8 ? 512 : 128;
  canvas.height = Math.max(32, Math.round(canvas.width * height / width));
  const ctx = canvas.getContext('2d');
  if (background !== 'transparent') { ctx.fillStyle = background; ctx.fillRect(0, 0, canvas.width, canvas.height); }
  ctx.fillStyle = color;
  ctx.font = `600 ${Math.round(canvas.height * 0.6)}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, canvas.width / 2, canvas.height / 2, canvas.width * 0.94);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const label = new THREE.Mesh(new THREE.PlaneGeometry(width, height), new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false, side: THREE.DoubleSide }));
  label.rotation.x = -Math.PI / 2;
  return label;
}

function makeRobot() {
  const group = new THREE.Group();
  group.name = 'Условный робот для проверки масштаба';
  const shell = new THREE.MeshStandardMaterial({ color: 0xb8cbd0, roughness: 0.55, metalness: 0.25 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x28434e, roughness: 0.55 });
  const light = new THREE.MeshStandardMaterial({ color: 0xe2e8e2, roughness: 0.5 });
  function box(w, h, d, material, parent, x, y, z) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    parent.add(mesh);
    return mesh;
  }
  box(3.1, 3.1, 2, shell, group, 0, 4.85, 0);
  box(2, 1.5, 0.1, dark, group, 0, 4.9, 1.05);
  box(3.8, 2.7, 2.6, light, group, 0, 7.85, 0);
  const visorCanvas = document.createElement('canvas');
  visorCanvas.width = 256; visorCanvas.height = 128;
  const ctx = visorCanvas.getContext('2d');
  ctx.fillStyle = '#173742'; ctx.fillRect(0, 0, 256, 128);
  ctx.fillStyle = '#8be2d9';
  ctx.beginPath(); ctx.arc(79, 62, 15, 0, Math.PI * 2); ctx.arc(177, 62, 15, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = '#8be2d9'; ctx.lineWidth = 5; ctx.beginPath(); ctx.arc(128, 73, 28, 0.3, Math.PI - 0.3); ctx.stroke();
  const visorTexture = new THREE.CanvasTexture(visorCanvas);
  visorTexture.colorSpace = THREE.SRGBColorSpace;
  const visor = new THREE.Mesh(new THREE.PlaneGeometry(3.2, 1.8), new THREE.MeshBasicMaterial({ map: visorTexture }));
  visor.position.set(0, 7.85, 1.31); group.add(visor);
  const legs = [], arms = [];
  [-1, 1].forEach((side) => {
    const leg = new THREE.Group(); leg.position.set(side * 0.85, 3.2, 0); group.add(leg);
    box(0.85, 2.6, 0.9, dark, leg, 0, -1.3, 0);
    box(1.2, 0.6, 1.8, shell, leg, 0, -2.8, 0.25);
    legs.push(leg);
    const arm = new THREE.Group(); arm.position.set(side * 2, 5.8, 0); group.add(arm);
    box(0.8, 2.5, 0.85, shell, arm, 0, -1.1, 0);
    box(0.9, 0.8, 0.9, dark, arm, 0, -2.5, 0);
    arms.push(arm);
  });
  return { group, legs, arms };
}

function disposeObject(object) {
  const textures = new Set();
  const materials = new Set();
  const geometries = new Set();
  object.traverse((child) => {
    if (child.geometry) geometries.add(child.geometry);
    if (child.material) (Array.isArray(child.material) ? child.material : [child.material]).forEach((material) => {
      materials.add(material);
      if (material.map) textures.add(material.map);
    });
  });
  geometries.forEach((geometry) => geometry.dispose());
  textures.forEach((texture) => texture.dispose());
  materials.forEach((material) => material.dispose());
}
