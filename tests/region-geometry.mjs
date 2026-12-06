import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as THREE from '../vendor/three/three.module.js';
import { DEFAULT_LAYOUT, DEFAULT_LAYERS, boundedNumber, computeLayout } from '../js/geometry.js';
import { normalizeRegionPoints, regionPhotoPositions, validRegionTriangulation } from '../js/region-geometry.js';

const polygon = [[0.15, 0.2], [0.7, 0.2], [0.7, 0.8], [0.15, 0.8]];
const concave = [[0, 0], [1, 0], [1, 1], [0.5, 0.5], [0, 1]];
assert.deepEqual(normalizeRegionPoints(polygon), polygon);
assert.deepEqual(normalizeRegionPoints([...polygon, polygon[0]]), polygon);
assert.deepEqual(normalizeRegionPoints([polygon[0], ...polygon]), polygon);
assert.deepEqual(normalizeRegionPoints(concave), concave);
assert.deepEqual(normalizeRegionPoints([...concave].reverse()), [...concave].reverse());
for (const invalid of [null, [], [[0, 0], [1, 1]], [[0, 0], [0.5, 0.5], [1, 1]],
  [[0, 0], [1, 1], [1, 0], [0, 1]],
  [[0, 0], [1, 0.8], [0, 0.8], [1, 0], [0.5, 1]],
  [[0, 0], [1.01, 0], [1, 1]], [[-0.01, 0], [1, 0], [1, 1]],
  [[0, 0], ['1', 0], [1, 1]], [[0, 0], [Infinity, 0], [1, 1]],
  [[0, 0], [1, NaN], [1, 1]], [[0, 0, 0], [1, 0], [1, 1]],
  [[0, 0], [1, 0], [1, 1], [0, 0], [0, 1]]]) {
  assert.equal(normalizeRegionPoints(invalid), null);
}
assert.deepEqual(regionPhotoPositions([[0, 0], [1, 1], [0.5, 0.5]], 100, 20),
  [-50, 10, 0, 50, -10, 0, 0, 0, 0], 'top-left image coordinates must invert vertical UV');
for (const points of [polygon, concave, [...concave].reverse()]) {
  const triangles = THREE.ShapeUtils.triangulateShape(points.map(([u, v]) => new THREE.Vector2(u, v)), []);
  assert.equal(validRegionTriangulation(points, triangles), true);
}
assert.equal(validRegionTriangulation(polygon, []), false);
assert.equal(validRegionTriangulation(polygon, [[0, 1, 2]]), false, 'an incomplete fill must be rejected');
assert.equal(validRegionTriangulation(polygon, [[0, 1, 9]]), false);

// Real Three.js geometry/scene graph, with only GPU/DOM/texture I/O replaced.
// This exercises createScene's public API without installing a browser.
const noop = () => {};
const canvasContext = { drawImage: noop, fillRect: noop, fillText: noop, beginPath: noop,
  arc: noop, fill: noop, stroke: noop,
  getImageData(x, y, width, height) { return { data: new Uint8ClampedArray(width * height * 4).fill(255) }; },
};
class Canvas extends EventTarget {
  constructor() { super(); this.style = {}; }
  setAttribute() {}
  getContext() { return canvasContext; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 960, height: 640 }; }
  toDataURL() { return 'data:image/png;base64,mock'; }
  remove() { this.removed = true; }
}
let renderer;
class Renderer {
  constructor() { renderer = this; this.domElement = new Canvas(); this.shadowMap = {}; this.capabilities = { getMaxAnisotropy: () => 8 }; }
  setPixelRatio() {}
  setClearColor() {}
  setSize() {}
  render(scene, camera) { this.scene = scene; this.camera = camera; scene.updateMatrixWorld(true); camera.updateMatrixWorld(true); }
  dispose() { this.disposed = true; }
}
class Controls extends EventTarget {
  constructor() { super(); this.target = new THREE.Vector3(); }
  update() {}
  dispose() {}
}
const pendingLoads = [];
class TextureLoader {
  load(src, resolve, progress, reject) {
    const texture = new THREE.Texture({ width: 16, height: 8 });
    pendingLoads.push({ src, resolve, reject, texture });
    return texture;
  }
}
function finishLoads() {
  for (const { resolve, texture } of pendingLoads.splice(0)) resolve(texture);
}
const context = {
  THREE: { ...THREE, WebGLRenderer: Renderer, TextureLoader }, OrbitControls: Controls,
  DEFAULT_LAYOUT, DEFAULT_LAYERS, boundedNumber, computeLayout,
  normalizeRegionPoints, regionPhotoPositions, validRegionTriangulation,
  window: { devicePixelRatio: 1 }, document: { hidden: false, createElement: () => new Canvas() },
  ResizeObserver: class { observe() {} disconnect() {} },
  performance, requestAnimationFrame: () => 1, cancelAnimationFrame: noop,
};
vm.createContext(context);
const source = fs.readFileSync(new URL('../js/scene.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '').replace('export function createScene', 'function createScene');
vm.runInContext(source, context);
let selectedLayer = null;
const api = context.createScene({ container: { clientWidth: 960, clientHeight: 640, appendChild: noop },
  onSelectLayer(index) { selectedLayer = index; },
});
finishLoads();
await api.ready;
api.captureImage();
const scene = renderer.scene;
const snapshot = () => JSON.parse(JSON.stringify(api.getSnapshot()));
const regionNode = () => scene.getObjectByName('active-region');
const outlineNode = () => scene.getObjectByName('active-region-outline');
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.0001, `${actual} != ${expected}`);
function checkWorldPositions(index, points) {
  scene.updateMatrixWorld(true);
  const state = api.getSnapshot();
  const layer = state.layers[index];
  const z = computeLayout(state.layout).rowZ[index];
  const outline = outlineNode();
  const vertices = outline.geometry.getAttribute('position');
  points.forEach(([u, v], i) => {
    const world = outline.localToWorld(new THREE.Vector3().fromBufferAttribute(vertices, i));
    near(world.x, layer.xCm + (u - 0.5) * layer.widthCm);
    near(world.y, layer.elevationCm + (1 - v) * layer.heightCm);
    near(world.z, z + 0.05 + 0.015);
  });
}

api.setActiveLayer(2);
assert.equal(api.getSnapshot().activeLayer, 2);
assert.equal(api.setActiveRegion(2, polygon), true);
assert.deepEqual(snapshot().activeRegion, { index: 2, points: polygon });
assert.equal(api.getSnapshot().activeLayer, null);
const photo = regionNode().parent;
assert.equal(photo.userData.layerIndex, 2);
assert.equal(photo.material.opacity, 1);
assert.equal(photo.material.transparent, false, 'region selection must not make a facade translucent');
assert.equal(photo.material.depthWrite, true);
assert.equal(outlineNode().material.depthTest, true);
assert.equal(outlineNode().material.depthWrite, false);
const regionFill = scene.getObjectByName('active-region-fill');
assert.equal(regionFill.material.depthTest, true);
assert.equal(regionFill.material.polygonOffset, true);
assert.ok(regionFill.material.opacity < 0.08);
const frame = photo.parent.children.find((child) => child.isLineSegments);
assert.equal(frame.material.color.getHex(), 0x7099a3, 'a region must remove the full-frame accent');
checkWorldPositions(2, polygon);

const oldRegion = regionNode();
let oldOutlineDisposed = false;
outlineNode().geometry.addEventListener('dispose', () => { oldOutlineDisposed = true; });
await api.setLayer(2, { widthCm: 85, heightCm: 31, xCm: 17, elevationCm: 4 });
assert.equal(oldRegion.parent, null);
assert.equal(oldOutlineDisposed, true);
checkWorldPositions(2, polygon);
api.setLayout({ gapCm: 9, frontMarginCm: 12, backMarginCm: 4 });
checkWorldPositions(2, polygon);
await api.setLayer(2, { visible: false });
assert.equal(regionNode().parent.parent.visible, false, 'hidden layers must also hide their regions');
await api.setLayer(2, { visible: true, opacity: 0 });
assert.equal(regionNode().parent.visible, false);
await api.setLayer(2, { opacity: 1 });
assert.equal(regionNode().parent.visible, true);

const mutableInput = polygon.map((point) => [...point]);
api.setActiveRegion(2, mutableInput);
mutableInput[0][0] = 0.9;
const mutableSnapshot = api.getSnapshot();
mutableSnapshot.activeRegion.points[0][0] = 0.9;
assert.deepEqual(snapshot().activeRegion.points, polygon, 'neither callers nor snapshots may mutate the active region');

api.setActiveRegion(2, null);
assert.equal(api.getSnapshot().activeRegion, null);
assert.equal(api.getSnapshot().activeLayer, null);
assert.equal(regionNode(), undefined);
api.setActiveLayer(4);
assert.equal(api.setActiveRegion(8, polygon), false);
assert.equal(api.getSnapshot().activeLayer, null, 'invalid regions must not fall back to full-layer selection');
assert.equal(regionNode(), undefined);
api.setActiveRegion(2, polygon);
assert.equal(api.setActiveRegion(2, [[0, 0], [1, 1], [1, 0], [0, 1]]), false);
assert.equal(regionNode(), undefined);

api.setActiveRegion(2, polygon);
const replacing = api.setLayer(2, { src: 'replacement-image.png' });
assert.equal(api.getSnapshot().activeRegion, null, 'replacing a photo must discard its old contour');
assert.equal(regionNode(), undefined);
api.setActiveRegion(2, concave);
assert.equal(regionNode().visible, false, 'a new-image contour must wait for the new texture');
finishLoads();
await replacing;
assert.equal(regionNode().visible, true);
assert.deepEqual(snapshot().activeRegion.points, concave);
checkWorldPositions(2, concave);

// Overlay objects cannot intercept the existing photo-selection raycast.
const raycaster = new THREE.Raycaster();
raycaster.set(new THREE.Vector3(17, 20, 200), new THREE.Vector3(0, 0, -1));
scene.updateMatrixWorld(true);
assert.equal(raycaster.intersectObjects([outlineNode(), scene.getObjectByName('active-region-fill')], false).length, 0);
assert.ok(raycaster.intersectObject(photo, false).length > 0);

api.clearActiveRegion();
assert.equal(regionNode(), undefined);
assert.equal(api.getSnapshot().activeRegion, null);
api.setActiveRegion(1, polygon);
api.setActiveLayer(3);
assert.equal(regionNode(), undefined);
assert.equal(api.getSnapshot().activeLayer, 3);
api.setActiveRegion(2, polygon);
let finalGeometryDisposed = false;
outlineNode().geometry.addEventListener('dispose', () => { finalGeometryDisposed = true; });
api.destroy();
assert.equal(finalGeometryDisposed, true);
assert.equal(regionNode(), undefined);
assert.equal(renderer.disposed, true);

console.log('PASS: top-left normalized coordinates; invalid/self-crossing polygons rejected; concave triangulation; real Three.js transforms after width/height/X/elevation/spacing edits; visibility; source replacement; snapshot isolation; raycast exclusion; clear/destroy disposal. Renderer and texture loading are mocked; this is not a visual WebGL test.');
