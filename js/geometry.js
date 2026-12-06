// All model-space dimensions are centimetres. The front of the model is +Z.
export const DEFAULT_LAYOUT = Object.freeze({
  widthCm: 125,
  gapCm: 25,
  frontMarginCm: 10,
  backMarginCm: 5,
});

export const DEFAULT_LAYERS = [
  { id: 'estate', name: 'Усадьба', shortName: 'Усадьба', description: 'Условная схема раннего ансамбля', heightCm: 15.4, color: '#a8906e' },
  { id: 'early', name: 'Раннее состояние', shortName: 'Ранний вид', description: 'Условная схема низких корпусов', heightCm: 15.4, color: '#859788' },
  { id: 'construction', name: 'Строительство', shortName: 'Строительство', description: 'Условная схема надстройки', heightCm: 27, color: '#ab7f64' },
  { id: 'archive', name: 'Поздний архивный вид', shortName: 'Архивный вид', description: 'Условная схема перестроенного комплекса', heightCm: 28, color: '#657c88' },
  { id: 'modern', name: 'Современность', shortName: 'Современность', description: 'Условная схема современных крыльев', heightCm: 28, color: '#314f61' },
].map((layer) => Object.freeze({
  ...layer,
  src: new URL(`../assets/demo/${layer.id}.svg`, import.meta.url).href,
  widthCm: 112,
  xCm: 0,
  elevationCm: 0,
  visible: true,
  opacity: 1,
}));

export function boundedNumber(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function normalizeLayout(value = {}) {
  return {
    widthCm: boundedNumber(value.widthCm, DEFAULT_LAYOUT.widthCm, 30, 300),
    gapCm: boundedNumber(value.gapCm, DEFAULT_LAYOUT.gapCm, 3, 60),
    frontMarginCm: boundedNumber(value.frontMarginCm, DEFAULT_LAYOUT.frontMarginCm, 3, 60),
    backMarginCm: boundedNumber(value.backMarginCm, DEFAULT_LAYOUT.backMarginCm, 1, 60),
  };
}

export function computeLayout(value = {}) {
  const layout = normalizeLayout(value);
  const depthCm = 4 * layout.gapCm + layout.frontMarginCm + layout.backMarginCm;
  const frontZ = depthCm / 2;
  return {
    ...layout,
    depthCm,
    // Layer 0 is furthest from the viewer; layer 4 is the nearest.
    rowZ: Array.from({ length: 5 }, (_, i) => frontZ - layout.frontMarginCm - (4 - i) * layout.gapCm),
    frontZ,
    backZ: -depthCm / 2,
  };
}
