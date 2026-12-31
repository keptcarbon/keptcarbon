import { polygonWithHolesAreaM2, validateAndFixGeoJSON } from "@/lib/map-utils";
import { findGeometryRingProblem, findGeometrySelfIntersection } from "@/app/(main)/(map)/map-draw/utils";

/**
 * Reads a GeoPackage (.gpkg) into WGS84 plot polygons, in the browser.
 * A .gpkg is a SQLite file: sql.js (SQLite in WASM, as R&D "นำเข้าข้อมูล"
 * uses) opens it and the OGC gpkg_* system tables give the feature layers,
 * their CRS and geometry column. Rules match the old Shapefile import:
 * UTM (WGS84 datum) is reprojected, MultiPolygons become one plot per part,
 * and polygons whose edges cross are left out (the backend would reject
 * them with a TopologyException). Holes (inner rings) are kept and their
 * area subtracted; a feature whose holes cross or touch a ring, lie outside
 * the shell or inside another hole is left out too.
 */

export class GpkgImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GpkgImportError";
  }
}

export type GpkgLayer = { name: string; srsId: number; featureCount: number };
export type GpkgField = { name: string; type: string };

export type GpkgPlots = {
  /** Every feature layer in the file; `layer` is the one read. */
  layers: GpkgLayer[];
  layer: string;
  geomColumn: string;
  /** e.g. "EPSG:32647". */
  crs: string;
  /** e.g. "UTM Zone 47N → WGS84" or "WGS84". */
  projection: string;
  fields: GpkgField[];
  featureCount: number;
  /** Features with no geometry, or a geometry that isn't a (Multi)Polygon. */
  skipped: number;
  /** One Polygon feature per plot, WGS84. */
  plots: GeoJSON.Feature<GeoJSON.Polygon>[];
  /** Polygons left out because their boundary is invalid: 1-based feature number, why, and where. */
  rejected: { no: number; reason: GpkgRejectReason; at: [number, number] }[];
  /** Area of the plots, holes subtracted. */
  totalAreaM2: number;
};

/**
 * self: a ring crosses itself; cross: two rings cross or touch;
 * outside: a hole is not inside the shell; nested: a hole is inside another hole.
 */
export type GpkgRejectReason = "self" | "cross" | "outside" | "nested";


type Utm = { zone: number; isNorth: boolean };

/** Supported CRS: WGS84 (EPSG:4326) and WGS84 / UTM (EPSG:326xx north, 327xx south). */
export function crsToUtm(org: string, code: number): Utm | null | "unsupported" {
  if (org.toUpperCase() !== "EPSG") return "unsupported";
  if (code === 4326) return null;
  if (code >= 32601 && code <= 32660) return { zone: code - 32600, isNorth: true };
  if (code >= 32701 && code <= 32760) return { zone: code - 32700, isNorth: false };
  return "unsupported";
}

/**
 * GeoPackage geometry BLOB → GeoJSON. The BLOB is a header (magic "GP",
 * version, flags, srs_id, optional envelope -- OGC GeoPackage §2.1.3)
 * followed by standard WKB. Returns null for an empty geometry. Only
 * Polygon and MultiPolygon are decoded (Z/M values are dropped); any other
 * type returns { type: <name> } with no coordinates so the caller can skip it.
 */
export function gpkgGeometryToGeoJSON(
  blob: Uint8Array
): GeoJSON.Polygon | GeoJSON.MultiPolygon | { type: string } | null {
  if (blob.length < 8 || blob[0] !== 0x47 || blob[1] !== 0x50) {
    throw new GpkgImportError("geometry ไม่ใช่รูปแบบ GeoPackage Binary ที่ถูกต้อง");
  }
  const flags = blob[3];
  if (flags & 0x10) return null; // empty geometry
  const envelopeBytes = [0, 32, 48, 48, 64][(flags >> 1) & 0x07];
  if (envelopeBytes === undefined) throw new GpkgImportError("geometry มี envelope ที่ไม่รู้จัก");

  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  let off = 8 + envelopeBytes;

  const readGeom = (): GeoJSON.Polygon | GeoJSON.MultiPolygon | { type: string } => {
    const le = view.getUint8(off) === 1;
    off += 1;
    const raw = view.getUint32(off, le);
    off += 4;
    // ISO WKB (1000s = Z, 2000s = M, 3000s = ZM) and EWKB high-bit flags.
    let hasZ = (raw & 0x80000000) !== 0;
    let hasM = (raw & 0x40000000) !== 0;
    let type = raw & 0x0fffffff;
    if (type >= 1000) {
      const dim = Math.floor(type / 1000);
      type %= 1000;
      if (dim === 1 || dim === 3) hasZ = true;
      if (dim === 2 || dim === 3) hasM = true;
    }
    const stride = 2 + (hasZ ? 1 : 0) + (hasM ? 1 : 0);

    const readRing = (): GeoJSON.Position[] => {
      const n = view.getUint32(off, le);
      off += 4;
      const ring: GeoJSON.Position[] = [];
      for (let i = 0; i < n; i++) {
        ring.push([view.getFloat64(off, le), view.getFloat64(off + 8, le)]);
        off += 8 * stride;
      }
      return ring;
    };
    const readPolygonRings = (): GeoJSON.Position[][] => {
      const n = view.getUint32(off, le);
      off += 4;
      const rings: GeoJSON.Position[][] = [];
      for (let i = 0; i < n; i++) rings.push(readRing());
      return rings;
    };

    if (type === 3) return { type: "Polygon", coordinates: readPolygonRings() };
    if (type === 6) {
      const n = view.getUint32(off, le);
      off += 4;
      const polys: GeoJSON.Position[][][] = [];
      for (let i = 0; i < n; i++) {
        const part = readGeom();
        if (part.type !== "Polygon") throw new GpkgImportError("MultiPolygon มีส่วนที่ไม่ใช่ Polygon");
        polys.push((part as GeoJSON.Polygon).coordinates);
      }
      return { type: "MultiPolygon", coordinates: polys };
    }
    const names: Record<number, string> = {
      1: "Point", 2: "LineString", 4: "MultiPoint", 5: "MultiLineString", 7: "GeometryCollection",
    };
    return { type: names[type] ?? `WKB type ${type}` };
  };

  return readGeom();
}

const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;

export async function readGeoPackage(file: Blob, layerName?: string): Promise<GpkgPlots> {
  const { default: initSqlJs } = await import("sql.js");
  const SQL = await initSqlJs({ locateFile: (f: string) => `/${f}` });
  let db: InstanceType<typeof SQL.Database>;
  try {
    db = new SQL.Database(new Uint8Array(await file.arrayBuffer()));
    db.exec("SELECT 1 FROM sqlite_master LIMIT 1");
  } catch {
    throw new GpkgImportError("ไฟล์ไม่ใช่ GeoPackage (.gpkg) หรือไฟล์เสียหาย");
  }

  try {
    let contents;
    try {
      contents = db.exec("SELECT table_name, srs_id FROM gpkg_contents WHERE data_type = 'features' ORDER BY table_name");
    } catch {
      throw new GpkgImportError("ไม่พบตาราง gpkg_contents — ไฟล์นี้ไม่ใช่ GeoPackage");
    }
    const layerRows = contents[0]?.values ?? [];
    if (!layerRows.length) throw new GpkgImportError("ไม่พบเลเยอร์ประเภท features ใน GeoPackage นี้");
    const layers: GpkgLayer[] = layerRows.map(([name, srsId]) => {
      const n = db.exec(`SELECT COUNT(*) FROM ${quoteIdent(String(name))}`);
      return { name: String(name), srsId: Number(srsId), featureCount: Number(n[0]?.values?.[0]?.[0] ?? 0) };
    });
    const layer = layers.find((l) => l.name === layerName) ?? layers[0];

    const geomRes = db.exec("SELECT column_name FROM gpkg_geometry_columns WHERE table_name = ?", [layer.name]);
    const geomColumn = geomRes[0]?.values?.[0]?.[0];
    if (!geomColumn) throw new GpkgImportError(`ไม่พบคอลัมน์ geometry ของเลเยอร์ "${layer.name}"`);

    const srsRes = db.exec(
      "SELECT organization, organization_coordsys_id FROM gpkg_spatial_ref_sys WHERE srs_id = ?",
      [layer.srsId]
    );
    const srsRow = srsRes[0]?.values?.[0];
    if (!srsRow) throw new GpkgImportError(`ไม่พบระบบพิกัด (srs_id ${layer.srsId}) ของเลเยอร์นี้`);
    const crs = `${srsRow[0]}:${srsRow[1]}`;
    const utm = crsToUtm(String(srsRow[0]), Number(srsRow[1]));
    if (utm === "unsupported") {
      throw new GpkgImportError(
        `ไม่รองรับระบบพิกัด ${crs} — รองรับ WGS84 (EPSG:4326) และ WGS84 / UTM เช่น EPSG:32647, EPSG:32648`
      );
    }
    const projection = utm ? `UTM Zone ${utm.zone}${utm.isNorth ? "N" : "S"} → WGS84` : "WGS84";

    const info = db.exec(`PRAGMA table_info(${quoteIdent(layer.name)})`);
    const fields: GpkgField[] = (info[0]?.values ?? [])
      .map((r) => ({ name: String(r[1]), type: String(r[2]) }))
      .filter((f) => f.name !== String(geomColumn));

    const rows = db.exec(`SELECT ${quoteIdent(String(geomColumn))} FROM ${quoteIdent(layer.name)}`);
    let skipped = 0;
    const rejected: GpkgPlots["rejected"] = [];
    const plots: GeoJSON.Feature<GeoJSON.Polygon>[] = [];
    (rows[0]?.values ?? []).forEach(([blob], i) => {
      const geom = blob instanceof Uint8Array ? gpkgGeometryToGeoJSON(blob) : null;
      if (!geom || (geom.type !== "Polygon" && geom.type !== "MultiPolygon")) {
        skipped++;
        return;
      }
      const fixed = validateAndFixGeoJSON(
        { type: "Feature", properties: {}, geometry: geom as GeoJSON.Geometry },
        utm ?? undefined
      );
      const at = findGeometrySelfIntersection(fixed.geometry);
      if (at) {
        rejected.push({ no: i + 1, reason: "self", at });
        return;
      }
      const ringProblem = findGeometryRingProblem(fixed.geometry);
      if (ringProblem) {
        rejected.push({ no: i + 1, reason: ringProblem.reason, at: ringProblem.at });
        return;
      }
      const parts =
        fixed.geometry.type === "Polygon"
          ? [(fixed.geometry as GeoJSON.Polygon).coordinates]
          : (fixed.geometry as GeoJSON.MultiPolygon).coordinates;
      for (const coordinates of parts) {
        if (coordinates.length && coordinates[0].length >= 4) {
          plots.push({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates } });
        }
      }
    });

    const totalAreaM2 = plots.reduce((s, p) => s + polygonWithHolesAreaM2(p.geometry.coordinates), 0);
    return {
      layers, layer: layer.name, geomColumn: String(geomColumn), crs, projection, fields,
      featureCount: layer.featureCount, skipped, plots, rejected, totalAreaM2,
    };
  } finally {
    db.close();
  }
}
