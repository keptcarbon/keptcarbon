import maplibregl from "maplibre-gl";
import { MAP_DRAW_ANIMATION_DURATION } from "@/lib/map-utils";

export type Tab = "draw" | "shp";

export const zoomToGeoJSONFeatures = (
  features: GeoJSON.Feature[],
  map: maplibregl.Map,
  duration: number = MAP_DRAW_ANIMATION_DURATION,
) => {
  if (!features || !features.length || !map) return;
  let minLng = 180, maxLng = -180, minLat = 90, maxLat = -90;
  let hasCoords = false;

  const updateBounds = (ring: number[][]) => {
    ring.forEach(([lng, lat]) => {
      if (lng < minLng) minLng = lng;
      if (lng > maxLng) maxLng = lng;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      hasCoords = true;
    });
  };

  features.forEach(feature => {
    if (!feature.geometry) return;
    if (feature.geometry.type === "Polygon") {
      (feature.geometry as GeoJSON.Polygon).coordinates.forEach(updateBounds);
    } else if (feature.geometry.type === "MultiPolygon") {
      (feature.geometry as GeoJSON.MultiPolygon).coordinates.forEach(poly => poly.forEach(updateBounds));
    }
  });

  if (hasCoords) {
    // Adding checks to prevent identical bounds error
    if (minLng === maxLng) { minLng -= 0.01; maxLng += 0.01; }
    if (minLat === maxLat) { minLat -= 0.01; maxLat += 0.01; }
    map.fitBounds([[minLng, minLat], [maxLng, maxLat]], {
      padding: 60,
      duration,
      essential: true
    });
  }
};

// Thailand's extent (lng/lat) — the "country level" view
export const THAILAND_BOUNDS: [[number, number], [number, number]] = [[97.34, 5.61], [105.64, 20.47]];

export const zoomToThailand = (map: maplibregl.Map, duration: number = MAP_DRAW_ANIMATION_DURATION) => {
  map.fitBounds(THAILAND_BOUNDS, { padding: 60, duration, essential: true });
};

export const AMPHOE_DATA: Record<string, string[]> = {
  "บึงกาฬ": ["เมืองบึงกาฬ", "พรเจริญ", "โซ่พิสัย", "เซกา", "ปากคาด", "บึงโขงหลง", "ศรีวิไล", "บุ้งคล้า"],
  "ระยอง": ["เมืองระยอง", "บ้านฉาง", "แกลง", "วังจันทร์", "บ้านค่าย", "ปลวกแดง", "เขาชะเมา", "นิคมพัฒนา"],
  "สุราษฎร์ธานี": ["เมืองสุราษฎร์ธานี", "กาญจนดิษฐ์", "ดอนสัก", "เกาะสมุย", "เกาะพะงัน", "ไชยา", "ท่าชนะ", "คีรีรัฐนิคม", "บ้านตาขุน", "พนม", "ท่าฉาง", "บ้านนาสาร", "บ้านนาเดิม", "เคียนซา", "เวียงสระ", "พระแสง", "พุนพิน", "ชัยบุรี", "วิภาวดี"],
};

// UTM Zone 47N/48N → WGS84
export function utmToLatLng(easting: number, northing: number, zone: number, isNorth = true) {
  const a = 6378137.0, f = 1 / 298.257223563;
  const b = a * (1 - f);
  const e2 = 1 - (b * b) / (a * a);
  const ep2 = e2 / (1 - e2);
  const k0 = 0.9996, E0 = 500000, N0 = isNorth ? 0 : 10000000;
  const lam0 = ((zone - 1) * 6 - 180 + 3) * (Math.PI / 180);
  const x = easting - E0, y = northing - N0;
  const M = y / k0;
  const mu = M / (a * (1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 * e2 * e2) / 256));
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const phi1 = mu
    + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu)
    + (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
    + (151 * e1 ** 3 / 96) * Math.sin(6 * mu);
  const sp = Math.sin(phi1), cp = Math.cos(phi1), tp = Math.tan(phi1);
  const N1 = a / Math.sqrt(1 - e2 * sp * sp);
  const T1 = tp * tp, C1 = ep2 * cp * cp;
  const R1 = a * (1 - e2) / (1 - e2 * sp * sp) ** 1.5;
  const D = x / (N1 * k0);
  const lat = phi1 - (N1 * tp / R1) * (D * D / 2 - (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * D ** 4 / 24 + (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * D ** 6 / 720);
  const lon = lam0 + (D - (1 + 2 * T1 + C1) * D ** 3 / 6 + (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * D ** 5 / 120) / cp;
  return { lat: lat * 180 / Math.PI, lng: lon * 180 / Math.PI };
}

export const cursorAddNode = "cell";

export const SNAP_PX = 15;
// ===== Self-intersection check =====
// Planar test on lng/lat. Catches what the backend (GEOS) rejects as
// "TopologyException: ... Self-intersection": edges that cross, a vertex that
// touches another edge, a repeated vertex, and a spike that folds back along
// the previous edge. Lets map-draw refuse an invalid shape before any request.

type XY = [number, number];

/**
 * Coordinates are rounded to 6 decimals (~11 cm) before they are sent to the
 * backend (truncateCoords in lib/map-utils.ts). Checks run on the rounded
 * values, so two nodes a few cm apart that rounding merges onto each other
 * are caught here, not by a backend TopologyException.
 */
const API_COORD_FACTOR = 1e6;
const roundForApi = (c: GeoJSON.Position): XY => [
  Math.round(c[0] * API_COORD_FACTOR) / API_COORD_FACTOR,
  Math.round(c[1] * API_COORD_FACTOR) / API_COORD_FACTOR,
];

/** Ring as it will be sent: rounded, consecutive duplicates and the closing point removed. */
function apiRingPoints(ring: GeoJSON.Position[]): XY[] {
  const pts: XY[] = [];
  for (const c of ring) {
    const p = roundForApi(c);
    const last = pts[pts.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push(p);
  }
  if (pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop();
  return pts;
}

/** Number of distinct corners the backend will receive for this ring. */
export function countApiRingPoints(ring: GeoJSON.Position[]): number {
  return apiRingPoints(ring).length;
}

const orient = (p: XY, q: XY, r: XY) =>
  (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);

/** q lies within the bounding box of p–r (call only when p, q, r are collinear). */
const withinBox = (p: XY, q: XY, r: XY) =>
  Math.min(p[0], r[0]) <= q[0] && q[0] <= Math.max(p[0], r[0]) &&
  Math.min(p[1], r[1]) <= q[1] && q[1] <= Math.max(p[1], r[1]);

/** Intersection point of segments a–b and c–d (touching counts), or null. */
function segmentIntersection(a: XY, b: XY, c: XY, d: XY): XY | null {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) {
    const t = o3 / (o3 - o4);
    return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  }
  if (o1 === 0 && withinBox(a, c, b)) return c;
  if (o2 === 0 && withinBox(a, d, b)) return d;
  if (o3 === 0 && withinBox(c, a, d)) return a;
  if (o4 === 0 && withinBox(c, b, d)) return b;
  return null;
}

/**
 * First point where a polygon ring touches or crosses itself, as [lng, lat],
 * or null when the ring is simple. Accepts an open or closed ring. Tested on
 * the coordinates as the backend will receive them (rounded to 6 decimals).
 */
export function findSelfIntersection(ring: GeoJSON.Position[]): XY | null {
  const pts = apiRingPoints(ring);
  const n = pts.length;
  if (n < 3) return null;

  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    // Spike: the next edge doubles back along this one.
    const d = pts[(i + 2) % n];
    if (orient(a, b, d) === 0 && (a[0] - b[0]) * (d[0] - b[0]) + (a[1] - b[1]) * (d[1] - b[1]) > 0) return b;

    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // last edge shares the first vertex
      const hit = segmentIntersection(a, b, pts[j], pts[(j + 1) % n]);
      if (hit) return hit;
    }
  }
  return null;
}

/** First self-intersection over every ring of a Polygon / MultiPolygon. */
export function findGeometrySelfIntersection(geom: GeoJSON.Geometry | null | undefined): XY | null {
  if (!geom) return null;
  const polys: GeoJSON.Position[][][] =
    geom.type === "Polygon" ? [geom.coordinates]
      : geom.type === "MultiPolygon" ? geom.coordinates
        : [];
  for (const poly of polys) {
    for (const ring of poly) {
      const hit = findSelfIntersection(ring);
      if (hit) return hit;
    }
  }
  return null;
}

/** Ray casting; p must not lie on the ring's boundary. */
function pointInRing(p: XY, ring: XY[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * How a polygon's holes are wrong, if they are:
 * - "cross":   two rings (shell/hole or hole/hole) cross or touch
 * - "outside": a hole is not inside the shell
 * - "nested":  a hole lies inside another hole
 */
export type RingProblem = { at: XY; reason: "cross" | "outside" | "nested" };

/**
 * First problem between the rings of one polygon (rings[0] = shell, the rest
 * holes), or null when the holes are valid. Each ring is assumed simple
 * already (see findSelfIntersection). Tested on the coordinates as the
 * backend will receive them (rounded to 6 decimals). Touching counts as a
 * conflict, as in findSelfIntersection -- stricter than OGC, which allows a
 * hole to touch the shell at a single point.
 */
export function findPolygonRingProblem(rings: GeoJSON.Position[][]): RingProblem | null {
  const pts = rings.map(apiRingPoints);
  if (pts.length < 2 || pts[0].length < 3) return null;

  for (let r = 0; r < pts.length; r++) {
    const A = pts[r];
    if (A.length < 3) continue;
    for (let s = r + 1; s < pts.length; s++) {
      const B = pts[s];
      if (B.length < 3) continue;
      for (let i = 0; i < A.length; i++) {
        for (let j = 0; j < B.length; j++) {
          const hit = segmentIntersection(A[i], A[(i + 1) % A.length], B[j], B[(j + 1) % B.length]);
          if (hit) return { at: hit, reason: "cross" };
        }
      }
    }
  }

  // No ring touches another, so one vertex tells whether a whole hole is inside a ring.
  const shell = pts[0];
  for (let h = 1; h < pts.length; h++) {
    if (pts[h].length < 3) continue;
    const p = pts[h][0];
    if (!pointInRing(p, shell)) return { at: p, reason: "outside" };
    for (let k = 1; k < pts.length; k++) {
      if (k !== h && pts[k].length >= 3 && pointInRing(p, pts[k])) return { at: p, reason: "nested" };
    }
  }
  return null;
}

/** First ring problem over every polygon of a Polygon / MultiPolygon. */
export function findGeometryRingProblem(geom: GeoJSON.Geometry | null | undefined): RingProblem | null {
  if (!geom) return null;
  const polys: GeoJSON.Position[][][] =
    geom.type === "Polygon" ? [geom.coordinates]
      : geom.type === "MultiPolygon" ? geom.coordinates
        : [];
  for (const poly of polys) {
    const problem = findPolygonRingProblem(poly);
    if (problem) return problem;
  }
  return null;
}
