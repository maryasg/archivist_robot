// Regions use source-image coordinates: (0, 0) is the top-left corner.
const EPSILON = 1e-10;

function samePoint(a, b) {
  return Math.abs(a[0] - b[0]) <= EPSILON && Math.abs(a[1] - b[1]) <= EPSILON;
}

function cross(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

export function regionSignedArea(points) {
  return points.reduce((sum, point, i) => {
    const next = points[(i + 1) % points.length];
    return sum + point[0] * next[1] - next[0] * point[1];
  }, 0) / 2;
}

function onSegment(a, b, p) {
  return Math.abs(cross(a, b, p)) <= EPSILON
    && p[0] >= Math.min(a[0], b[0]) - EPSILON && p[0] <= Math.max(a[0], b[0]) + EPSILON
    && p[1] >= Math.min(a[1], b[1]) - EPSILON && p[1] <= Math.max(a[1], b[1]) + EPSILON;
}

function segmentsIntersect(a, b, c, d) {
  const abC = cross(a, b, c), abD = cross(a, b, d);
  const cdA = cross(c, d, a), cdB = cross(c, d, b);
  if (((abC > EPSILON && abD < -EPSILON) || (abC < -EPSILON && abD > EPSILON))
    && ((cdA > EPSILON && cdB < -EPSILON) || (cdA < -EPSILON && cdB > EPSILON))) return true;
  return onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b);
}

// Invalid or self-intersecting input is rejected, never expanded to the photo.
// A closing copy of the first point and consecutive duplicates are harmless.
export function normalizeRegionPoints(value) {
  if (!Array.isArray(value) || value.length < 3) return null;
  const points = [];
  for (const point of value) {
    if (!Array.isArray(point) || point.length !== 2
      || !point.every((coordinate) => Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= 1)) return null;
    if (!points.length || !samePoint(point, points[points.length - 1])) points.push([...point]);
  }
  if (points.length > 1 && samePoint(points[0], points[points.length - 1])) points.pop();
  if (points.length < 3 || Math.abs(regionSignedArea(points)) <= EPSILON) return null;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i], b = points[(i + 1) % points.length];
    for (let j = i + 1; j < points.length; j += 1) {
      if (j === i + 1 || (i === 0 && j === points.length - 1)) continue;
      if (segmentsIntersect(a, b, points[j], points[(j + 1) % points.length])) return null;
    }
  }
  return points;
}

// Local coordinates of the actual photo plane. Its parent supplies X, elevation
// and row Z, so moving/re-spacing a layer cannot detach its region from the image.
export function regionPhotoPositions(points, widthCm, heightCm) {
  return points.flatMap(([u, v]) => [(u - 0.5) * widthCm, (0.5 - v) * heightCm, 0]);
}

export function validRegionTriangulation(points, triangles) {
  if (!Array.isArray(triangles) || !triangles.length) return false;
  let totalArea = 0;
  for (const triangle of triangles) {
    if (!Array.isArray(triangle) || triangle.length !== 3
      || !triangle.every((i) => Number.isInteger(i) && i >= 0 && i < points.length)) return false;
    const area = Math.abs(cross(points[triangle[0]], points[triangle[1]], points[triangle[2]])) / 2;
    if (area <= 0) return false;
    totalArea += area;
  }
  const polygonArea = Math.abs(regionSignedArea(points));
  return polygonArea > EPSILON && Math.abs(totalArea - polygonArea) <= Math.max(EPSILON, polygonArea * 1e-6);
}
