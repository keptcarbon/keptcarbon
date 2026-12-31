import { describe, it, expect, vi } from "vitest";
import path from "node:path";
import initSqlJs from "sql.js";
import { gpkgGeometryToGeoJSON, crsToUtm, readGeoPackage, GpkgImportError } from "@/lib/gpkg-import";
import { geometryAreaM2, polygonAreaM2, polygonWithHolesAreaM2 } from "@/lib/map-utils";

// GeoPackage Binary header: "GP", version 0, flags, srs_id (4 bytes), envelope.
function gpkgBlob(wkb: number[], opts: { envelope?: number; empty?: boolean } = {}): Uint8Array {
  const envelopeCode = opts.envelope ?? 0;
  const envelopeBytes = [0, 32, 48, 48, 64][envelopeCode];
  const flags = (envelopeCode << 1) | 0x01 | (opts.empty ? 0x10 : 0);
  return new Uint8Array([0x47, 0x50, 0x00, flags, 0xe6, 0x10, 0x00, 0x00, ...new Array(envelopeBytes).fill(0), ...wkb]);
}

const u32 = (n: number) => { const b = new DataView(new ArrayBuffer(4)); b.setUint32(0, n, true); return [...new Uint8Array(b.buffer)]; };
const f64 = (n: number) => { const b = new DataView(new ArrayBuffer(8)); b.setFloat64(0, n, true); return [...new Uint8Array(b.buffer)]; };

const square: [number, number][] = [[100, 13], [100.01, 13], [100.01, 13.01], [100, 13.01], [100, 13]];

function polygonWkb(ring: [number, number][], type = 3, zValue?: number): number[] {
  return [
    0x01, ...u32(type), ...u32(1), ...u32(ring.length),
    ...ring.flatMap(([x, y]) => [...f64(x), ...f64(y), ...(zValue !== undefined ? f64(zValue) : [])]),
  ];
}

type Ring = [number, number][];

function polygonRingsWkb(rings: Ring[]): number[] {
  return [
    0x01, ...u32(3), ...u32(rings.length),
    ...rings.flatMap((ring) => [...u32(ring.length), ...ring.flatMap(([x, y]) => [...f64(x), ...f64(y)])]),
  ];
}

// Holes inside `square` (100..100.01, 13..13.01).
const hole: Ring = [[100.002, 13.002], [100.002, 13.004], [100.004, 13.004], [100.004, 13.002], [100.002, 13.002]];
const hole2: Ring = [[100.006, 13.006], [100.006, 13.008], [100.008, 13.008], [100.008, 13.006], [100.006, 13.006]];

describe("gpkgGeometryToGeoJSON", () => {
  it("decodes a Polygon with a hole", () => {
    expect(gpkgGeometryToGeoJSON(gpkgBlob(polygonRingsWkb([square, hole])))).toEqual({ type: "Polygon", coordinates: [square, hole] });
  });

  it("decodes a Polygon", () => {
    expect(gpkgGeometryToGeoJSON(gpkgBlob(polygonWkb(square)))).toEqual({ type: "Polygon", coordinates: [square] });
  });

  it("skips the envelope", () => {
    expect(gpkgGeometryToGeoJSON(gpkgBlob(polygonWkb(square), { envelope: 1 }))).toEqual({ type: "Polygon", coordinates: [square] });
  });

  it("drops Z values (ISO type 1003)", () => {
    expect(gpkgGeometryToGeoJSON(gpkgBlob(polygonWkb(square, 1003, 5)))).toEqual({ type: "Polygon", coordinates: [square] });
  });

  it("decodes a MultiPolygon", () => {
    const wkb = [0x01, ...u32(6), ...u32(2), ...polygonWkb(square), ...polygonWkb(square)];
    expect(gpkgGeometryToGeoJSON(gpkgBlob(wkb))).toEqual({ type: "MultiPolygon", coordinates: [[square], [square]] });
  });

  it("returns null for an empty geometry", () => {
    expect(gpkgGeometryToGeoJSON(gpkgBlob([], { empty: true }))).toBeNull();
  });

  it("names other geometry types without decoding them", () => {
    expect(gpkgGeometryToGeoJSON(gpkgBlob([0x01, ...u32(1), ...f64(100), ...f64(13)]))).toEqual({ type: "Point" });
  });

  it("rejects a BLOB without the GP magic", () => {
    expect(() => gpkgGeometryToGeoJSON(new Uint8Array(polygonWkb(square)))).toThrow(GpkgImportError);
  });
});

describe("crsToUtm", () => {
  it("maps WGS84 and WGS84 / UTM codes", () => {
    expect(crsToUtm("EPSG", 4326)).toBeNull();
    expect(crsToUtm("epsg", 32647)).toEqual({ zone: 47, isNorth: true });
    expect(crsToUtm("EPSG", 32648)).toEqual({ zone: 48, isNorth: true });
    expect(crsToUtm("EPSG", 32747)).toEqual({ zone: 47, isNorth: false });
  });

  it("refuses other datums (e.g. Indian 1975 / UTM 47N)", () => {
    expect(crsToUtm("EPSG", 24047)).toBe("unsupported");
    expect(crsToUtm("ESRI", 102100)).toBe("unsupported");
  });
});

// ── readGeoPackage: a real .gpkg built in memory with sql.js ────────────────


vi.mock("sql.js", async (importOriginal) => {
  const mod = (await importOriginal()) as { default: (cfg?: object) => Promise<unknown> };
  const dist = path.resolve(__dirname, "../node_modules/sql.js/dist");
  // The app serves the .wasm from /public; in Node read it from the package.
  return { default: () => mod.default({ locateFile: (f: string) => path.join(dist, f) }) };
});


/** Each feature is one ring (a plain polygon) or a list of rings (shell + holes). */
async function buildGpkg(srs: number, features: (Ring | Ring[])[]): Promise<Blob> {
  const SQL = await (initSqlJs as unknown as () => Promise<{ Database: new () => { run: (s: string, p?: unknown[]) => void; export: () => Uint8Array } }>)();
  const db = new SQL.Database();
  db.run("CREATE TABLE gpkg_spatial_ref_sys (srs_name TEXT, srs_id INTEGER PRIMARY KEY, organization TEXT, organization_coordsys_id INTEGER, definition TEXT)");
  db.run("INSERT INTO gpkg_spatial_ref_sys VALUES ('x', ?, 'EPSG', ?, '')", [srs, srs]);
  db.run("CREATE TABLE gpkg_contents (table_name TEXT PRIMARY KEY, data_type TEXT, srs_id INTEGER)");
  db.run("INSERT INTO gpkg_contents VALUES ('plots', 'features', ?)", [srs]);
  db.run("CREATE TABLE gpkg_geometry_columns (table_name TEXT, column_name TEXT)");
  db.run("INSERT INTO gpkg_geometry_columns VALUES ('plots', 'geom')");
  db.run("CREATE TABLE plots (fid INTEGER PRIMARY KEY, geom BLOB, owner TEXT)");
  for (const f of features) {
    const rings = typeof f[0][0] === "number" ? [f as Ring] : (f as Ring[]);
    db.run("INSERT INTO plots (geom, owner) VALUES (?, 'a')", [gpkgBlob(polygonRingsWkb(rings))]);
  }
  db.run("INSERT INTO plots (geom, owner) VALUES (NULL, 'no geometry')");
  return new Blob([db.export() as BlobPart]);
}

describe("readGeoPackage", () => {
  it("reads WGS84 polygons and skips features without geometry", async () => {
    const r = await readGeoPackage(await buildGpkg(4326, [square]));
    expect(r.layer).toBe("plots");
    expect(r.crs).toBe("EPSG:4326");
    expect(r.featureCount).toBe(2);
    expect(r.skipped).toBe(1);
    expect(r.plots).toHaveLength(1);
    expect(r.plots[0].geometry.coordinates[0]).toEqual(square);
    expect(r.fields.map((f) => f.name)).toEqual(["fid", "owner"]);
    expect(r.totalAreaM2).toBeGreaterThan(1_000_000);
  });

  it("reprojects UTM 47N to WGS84", async () => {
    const utmSquare: [number, number][] = [[700000, 1500000], [700200, 1500000], [700200, 1500200], [700000, 1500200], [700000, 1500000]];
    const r = await readGeoPackage(await buildGpkg(32647, [utmSquare]));
    expect(r.projection).toBe("UTM Zone 47N → WGS84");
    const [lng, lat] = r.plots[0].geometry.coordinates[0][0];
    expect(lng).toBeGreaterThan(100.8);
    expect(lng).toBeLessThan(100.9);
    expect(lat).toBeGreaterThan(13.5);
    expect(lat).toBeLessThan(13.6);
    expect(r.totalAreaM2).toBeGreaterThan(39_000);
    expect(r.totalAreaM2).toBeLessThan(41_000);
  });

  it("leaves out a self-intersecting polygon", async () => {
    const bowtie: [number, number][] = [[100, 13], [100.01, 13.01], [100.01, 13], [100, 13.01], [100, 13]];
    const r = await readGeoPackage(await buildGpkg(4326, [square, bowtie]));
    expect(r.plots).toHaveLength(1);
    expect(r.rejected.map((x) => x.no)).toEqual([2]);
  });

  it("keeps holes and subtracts their area", async () => {
    const r = await readGeoPackage(await buildGpkg(4326, [[square, hole, hole2]]));
    expect(r.rejected).toEqual([]);
    expect(r.plots[0].geometry.coordinates).toEqual([square, hole, hole2]);
    const expected = polygonAreaM2(square) - polygonAreaM2(hole) - polygonAreaM2(hole2);
    expect(r.totalAreaM2).toBeCloseTo(expected, 3);
    expect(r.totalAreaM2).toBeLessThan(polygonAreaM2(square));
  });

  it("leaves out polygons with invalid holes", async () => {
    const crossing: Ring = [[100.008, 13.002], [100.008, 13.004], [100.012, 13.004], [100.012, 13.002], [100.008, 13.002]];
    const outside: Ring = [[100.02, 13.02], [100.02, 13.03], [100.03, 13.03], [100.03, 13.02], [100.02, 13.02]];
    const inner: Ring = [[100.0025, 13.0025], [100.0025, 13.0035], [100.0035, 13.0035], [100.0035, 13.0025], [100.0025, 13.0025]];
    const touching: Ring = [[100, 13.002], [100.002, 13.002], [100.002, 13.004], [100, 13.004], [100, 13.002]];
    const r = await readGeoPackage(await buildGpkg(4326, [
      [square, hole], [square, crossing], [square, outside], [square, hole, inner], [square, touching],
    ]));
    expect(r.plots).toHaveLength(1);
    expect(r.rejected.map((x) => [x.no, x.reason])).toEqual([[2, "cross"], [3, "outside"], [4, "nested"], [5, "cross"]]);
  });

  it("polygonWithHolesAreaM2 never goes below zero", () => {
    expect(polygonWithHolesAreaM2([hole, square])).toBe(0);
    expect(polygonWithHolesAreaM2([])).toBe(0);
  });

  it("geometryAreaM2 subtracts holes in Polygons and MultiPolygons", () => {
    const one = polygonAreaM2(square) - polygonAreaM2(hole);
    expect(geometryAreaM2({ type: "Polygon", coordinates: [square, hole] })).toBeCloseTo(one, 6);
    expect(geometryAreaM2({ type: "MultiPolygon", coordinates: [[square, hole], [square]] }))
      .toBeCloseTo(one + polygonAreaM2(square), 6);
    expect(geometryAreaM2({ type: "Point", coordinates: [100, 13] })).toBe(0);
  });

  it("refuses an unsupported CRS", async () => {
    await expect(readGeoPackage(await buildGpkg(24047, [square]))).rejects.toThrow(/ไม่รองรับระบบพิกัด EPSG:24047/);
  });

  it("refuses a file that isn't a GeoPackage", async () => {
    await expect(readGeoPackage(new Blob(["not a database"]))).rejects.toThrow(GpkgImportError);
  });
});
