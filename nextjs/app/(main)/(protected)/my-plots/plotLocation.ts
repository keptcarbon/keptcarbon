import type { SavedPlot } from "./types";

/** "ต.ทางเกวียน อ.แกลง จ.ระยอง" — missing parts are left out; "" when unknown. */
export function formatPlotLocation(plot: Pick<SavedPlot, "provinceName" | "district" | "subdistrict">): string {
  return [
    plot.subdistrict && `ต.${plot.subdistrict}`,
    plot.district && `อ.${plot.district}`,
    plot.provinceName && `จ.${plot.provinceName}`,
  ].filter(Boolean).join(" ");
}

/** "12.7853,101.4631" (lat,lon, 4 decimals ≈ 11 m) of the plot's assessment point; "" when unknown. */
export function formatPlotCoordinate(plot: Pick<SavedPlot, "assessmentPoint">): string {
  const p = plot.assessmentPoint;
  return p ? `${p.lat.toFixed(4)},${p.lon.toFixed(4)}` : "";
}

/** One numbered corner of the parcel boundary (WGS84). */
export type PlotVertex = { n: number; lat: number; lon: number };

/**
 * The parcel boundary's corners, numbered 1, 2, 3… in drawing order: every ring
 * of a Polygon or MultiPolygon, without each ring's closing (repeated) point.
 */
export function plotVertices(geojson: unknown): PlotVertex[] {
  const g = geojson as { type?: string; coordinates?: unknown } | null | undefined;
  const polygons: number[][][][] =
    g?.type === "Polygon" ? [g.coordinates as number[][][]]
    : g?.type === "MultiPolygon" ? (g.coordinates as number[][][][])
    : [];
  const out: PlotVertex[] = [];
  for (const rings of polygons ?? []) {
    for (const ring of rings ?? []) {
      if (!Array.isArray(ring) || ring.length === 0) continue;
      const [fx, fy] = ring[0];
      const [lx, ly] = ring[ring.length - 1];
      const pts = ring.length > 1 && fx === lx && fy === ly ? ring.slice(0, -1) : ring;
      for (const [lon, lat] of pts) {
        if (Number.isFinite(lon) && Number.isFinite(lat)) out.push({ n: out.length + 1, lat, lon });
      }
    }
  }
  return out;
}

/** A vertex coordinate for the report table: 6 decimals (≈ 0.1 m). */
export const formatVertexCoord = (v: number) => v.toFixed(6);
