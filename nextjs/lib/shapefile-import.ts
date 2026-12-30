import JSZip from "jszip";
import {
  polygonAreaM2,
  validateAndFixGeoJSON,
  detectUtmFromPrj,
  detectUtmZoneAuto,
  type LngLat,
} from "@/lib/map-utils";
import { findGeometrySelfIntersection } from "@/app/(main)/(map)/map-draw/utils";

/**
 * Reads a zipped shapefile (.shp + .dbf, optional .prj) into WGS84 plot
 * polygons -- the same rules as map-draw's SHP loader: UTM is reprojected
 * (from .prj, else detected from the coordinates), MultiPolygons are split
 * into one plot per part, and polygons whose edges cross are left out
 * (the backend would reject them with a TopologyException).
 */

export type ShapefilePlots = {
  /** One Polygon feature per plot, WGS84. */
  plots: GeoJSON.Feature<GeoJSON.Polygon>[];
  /** Polygons in the file left out because their edges cross: 1-based number in the file + where. */
  rejected: { no: number; at: [number, number] }[];
  /** e.g. "UTM Zone 47N → WGS84" or "WGS84". */
  projection: string;
  totalAreaM2: number;
};

export class ShapefileImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShapefileImportError";
  }
}

function firstPosition(c: unknown): [number, number] | null {
  if (!Array.isArray(c)) return null;
  if (typeof c[0] === "number") return c as [number, number];
  return firstPosition(c[0]);
}

export async function readShapefileZip(file: Blob): Promise<ShapefilePlots> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(file);
  } catch {
    throw new ShapefileImportError("ไฟล์ไม่ใช่ ZIP หรือไฟล์เสียหาย");
  }
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir && !n.startsWith("__MACOSX/"));
  const shpKey = names.find((n) => n.toLowerCase().endsWith(".shp"));
  const dbfKey = names.find((n) => n.toLowerCase().endsWith(".dbf"));
  const prjKey = names.find((n) => n.toLowerCase().endsWith(".prj"));
  if (!shpKey) throw new ShapefileImportError("ไม่พบไฟล์ .shp ใน ZIP");

  const shpBuf = await zip.files[shpKey].async("arraybuffer");
  const dbfBuf = dbfKey ? await zip.files[dbfKey].async("arraybuffer") : undefined;
  const shapefile = await import("shapefile");
  const src = await shapefile.open(shpBuf, dbfBuf);
  const raw: GeoJSON.Feature[] = [];
  let r;
  while (!(r = await src.read()).done) raw.push(r.value);
  if (!raw.length) throw new ShapefileImportError("ไม่พบ Feature ในไฟล์");

  let utm: { zone: number; isNorth: boolean } | undefined;
  if (prjKey) utm = detectUtmFromPrj(await zip.files[prjKey].async("string")) ?? undefined;
  if (!utm) {
    const pos = firstPosition((raw[0]?.geometry as { coordinates?: unknown } | null)?.coordinates);
    if (pos && (Math.abs(pos[0]) > 2000 || Math.abs(pos[1]) > 2000)) {
      utm = detectUtmZoneAuto(pos[0], pos[1]) ?? undefined;
      if (!utm) {
        throw new ShapefileImportError(
          "ไม่สามารถตรวจจับระบบพิกัดได้ กรุณาใส่ไฟล์ .prj หรือแปลงเป็น WGS84 (EPSG:4326) ก่อน"
        );
      }
    }
  }
  const projection = utm ? `UTM Zone ${utm.zone}${utm.isNorth ? "N" : "S"} → WGS84` : "WGS84";

  const polys = raw
    .map((f) => validateAndFixGeoJSON(f, utm))
    .filter((f) => f.geometry?.type === "Polygon" || f.geometry?.type === "MultiPolygon");
  if (!polys.length) throw new ShapefileImportError("ไม่พบ Polygon ในไฟล์");

  const rejected: ShapefilePlots["rejected"] = [];
  const valid = polys.filter((f, i) => {
    const at = findGeometrySelfIntersection(f.geometry);
    if (at) rejected.push({ no: i + 1, at });
    return !at;
  });

  const plots: GeoJSON.Feature<GeoJSON.Polygon>[] = valid.flatMap((f) => {
    const parts =
      f.geometry.type === "Polygon"
        ? [(f.geometry as GeoJSON.Polygon).coordinates]
        : (f.geometry as GeoJSON.MultiPolygon).coordinates;
    return parts.map((coordinates) => ({
      type: "Feature" as const,
      properties: f.properties ?? {},
      geometry: { type: "Polygon" as const, coordinates },
    }));
  });

  const totalAreaM2 = plots.reduce((s, p) => s + polygonAreaM2(p.geometry.coordinates[0] as LngLat[]), 0);
  return { plots, rejected, projection, totalAreaM2 };
}
