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
