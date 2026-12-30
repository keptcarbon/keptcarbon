"use client";

import { useEffect, useMemo, useState } from "react";
import { DrawVertexTable, type DrawVertex } from "@/app/components/molecules/DrawVertexTable/DrawVertexTable";
import { getPlotsInfo } from "@/lib/carbon-api";
import { polygonAreaM2, sanitizePolygonForApi } from "@/lib/map-utils";
import { countApiRingPoints, findSelfIntersection } from "@/app/(main)/(map)/map-draw/utils";
import { formatArea } from "@/lib/utils";
import { PlotMiniMap } from "./PlotMiniMap";
import type { SavedPlot } from "./types";
import modalStyles from "./EditPlotModal.module.css";

/** Same limit as drawing a plot on map-draw. */
const MAX_RAI = 500;

/** The outer ring's corners of a single-ring Polygon, without the closing point; null for anything else (MultiPolygon, holes). */
export function editableRing(geojson: unknown): DrawVertex[] | null {
  const g = geojson as GeoJSON.Geometry | null | undefined;
  if (!g || g.type !== "Polygon" || g.coordinates.length !== 1) return null;
  const ring = g.coordinates[0].map((c) => [c[0], c[1]] as DrawVertex);
  if (ring.length > 1) {
    const [a, b] = [ring[0], ring[ring.length - 1]];
    if (a[0] === b[0] && a[1] === b[1]) ring.pop();
  }
  return ring;
}

/** Why these corners cannot be saved as the boundary, or null when they can. */
export function boundaryProblem(verts: DrawVertex[]): string | null {
  if (verts.length < 3 || countApiRingPoints(verts) < 3) return "แปลงต้องมีจุดที่ไม่ซ้ำกันอย่างน้อย 3 จุด";
  if (findSelfIntersection(verts)) return "ขอบเขตแปลงตัดกันเอง กรุณาแก้ไขลำดับหรือพิกัดของจุด";
  const rai = polygonAreaM2([...verts, verts[0]]) / 1600;
  if (rai > MAX_RAI) return `พื้นที่แปลง ${formatArea(rai)} ไร่ เกินกำหนด ${MAX_RAI} ไร่`;
  return null;
}

const sameRing = (a: DrawVertex[], b: DrawVertex[]) =>
  a.length === b.length && a.every((v, i) => v[0] === b[i][0] && v[1] === b[i][1]);

/**
 * "แผนที่แปลง" with the boundary's corners numbered on the map and listed
 * underneath, editable (add / edit / delete) and saved as the plot's new
 * boundary. Saving re-reads the land-use parts for the new shape; the plot's
 * carbon results are then out of date: "บันทึก" marks the plot for
 * re-assessment, "บันทึกและประมวลผล" re-assesses it at once (the buttons of
 * "แก้ไขข้อมูลแปลง").
 */
export function PlotBoundaryEditor({ plot, isMobile, index, canEdit, processing, onSave, onSaveAndProcess }: {
  plot: SavedPlot;
  isMobile: boolean;
  index: number;
  /** The viewer may save changes to this plot. */
  canEdit: boolean;
  /** The page is assessing carbon (from here or elsewhere). */
  processing?: boolean;
  /** Persists the plot with its new boundary; rejects with a message to show. */
  onSave: (updated: SavedPlot) => Promise<void>;
  /** Assesses the plot with its new boundary, then persists both; rejects with a message to show. */
  onSaveAndProcess?: (updated: SavedPlot) => Promise<void>;
}) {
  const saved = useMemo(() => editableRing(plot.geojson), [plot.geojson]);
  const [verts, setVerts] = useState<DrawVertex[]>(saved ?? []);
  const [action, setAction] = useState<"save" | "process" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A new saved boundary (after a save or a reload) replaces the draft.
  useEffect(() => { setVerts(saved ?? []); setError(null); }, [saved]);

  const busy = action !== null || !!processing;
  const dirty = !!saved && !sameRing(verts, saved);
  const problem = dirty ? boundaryProblem(verts) : null;
  const rai = verts.length >= 3 ? polygonAreaM2([...verts, verts[0]]) / 1600 : 0;
  const editable = canEdit && !!saved && !busy;
  const canSubmit = dirty && !problem && !busy;

  const change = (next: DrawVertex[] | ((cur: DrawVertex[]) => DrawVertex[])) => { setVerts(next); setError(null); };

  const save = async (mode: "save" | "process") => {
    if (!saved || boundaryProblem(verts)) return;
    const persist = mode === "process" ? onSaveAndProcess : onSave;
    if (!persist) return;
    setAction(mode);
    setError(null);
    try {
      const geometry: GeoJSON.Polygon = { type: "Polygon", coordinates: [[...verts, verts[0]]] };
      // The land-use parts were cut from the old boundary: fetch them for the new one.
      const info = await getPlotsInfo({
        id: plot.id,
        geometry: sanitizePolygonForApi(geometry),
        project_type: plot.plantStatus || null,
        output_crs: "EPSG:4326",
      });
      if (info.status?.status === "error") {
        throw new Error(info.status.message || "พื้นที่นี้อยู่นอกเขตที่ระบบให้บริการ");
      }
      const luPolygon: GeoJSON.Feature[] = (info.lu_polygon ?? []).map((lu) => ({
        type: "Feature",
        geometry: lu.geometry,
        properties: {
          lu_class: lu.lu_class,
          lu_class_desc_th: lu.lu_class_desc_th,
          area_m2: lu.area_m2,
          area_percent: lu.area_percent,
          lu_year: lu.lu_year ?? null,
        },
      }));
      await persist({
        ...plot,
        geojson: geometry,
        areaRai: rai,
        assessmentGeojson: null,
        processed: false,
        backendData: { ...(plot.backendData ?? {}), lu_polygon: luPolygon },
      });
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "ไม่สามารถบันทึกขอบเขตแปลงได้ กรุณาลองใหม่อีกครั้ง");
    } finally {
      setAction(null);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <PlotMiniMap plot={plot} isMobile={isMobile} index={index} vertices={saved ? verts : undefined}
        onVertexMove={editable ? (i, v) => change((cur) => cur.map((x, k) => (k === i ? v : x))) : undefined}
        onVertexInsert={editable ? (i, v) => change((cur) => [...cur.slice(0, i), v, ...cur.slice(i)]) : undefined} />

      {saved ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: "#0f172a" }}>
              <i className="bi bi-geo-alt" style={{ color: "#dc2626", marginRight: 6 }} />
              พิกัดจุดขอบเขตแปลง
            </div>
            <div style={{ fontSize: 13, color: "#64748b" }}>
              {verts.length} จุด{rai > 0 && <> · พื้นที่ประมาณ {formatArea(rai)} ไร่</>} · ละติจูด/ลองจิจูด (WGS84)
            </div>
          </div>

          {editable && (
            <div style={{ fontSize: 13, color: "#94a3b8", fontStyle: "italic" }}>
              <i className="bi bi-info-circle" /> ลากจุดบนแผนที่ คลิกจุดกึ่งกลางขอบเพื่อเพิ่มจุด หรือแก้ไขพิกัดในตาราง แล้วกด &ldquo;บันทึก&rdquo; หรือ &ldquo;บันทึกและประมวลผล&rdquo; เพื่อบันทึกการเปลี่ยนแปลง
            </div>
          )}
          {editable ? (
            <DrawVertexTable
              vertices={verts}
              onChange={(i, v) => change(verts.map((x, k) => (k === i ? v : x)))}
              onAdd={(v) => change([...verts, v])}
              onRemove={(i) => change(verts.filter((_, k) => k !== i))}
            />
          ) : (
            <ReadOnlyVertexTable vertices={verts} />
          )}

          {problem && <div style={{ fontSize: 12, color: "#dc2626" }}><i className="bi bi-exclamation-circle" /> {problem}</div>}
          {error && <div style={{ fontSize: 12, color: "#dc2626" }}><i className="bi bi-exclamation-triangle" /> {error}</div>}

          {canEdit && dirty && (
            <div style={{ fontSize: 12, color: "#c2410c", background: "rgba(249,115,22,0.06)", border: "1px solid rgba(249,115,22,0.3)", borderRadius: 8, padding: "8px 10px" }}>
              <i className="bi bi-exclamation-circle-fill" /> การเปลี่ยนขอบเขตแปลงจะคำนวณพื้นที่และชั้นข้อมูลการใช้ประโยชน์ที่ดินใหม่
              {plot.processed !== false && <> · &ldquo;บันทึก&rdquo; จะล้างผลการประเมินคาร์บอนเดิม (ต้องประเมินใหม่) · &ldquo;บันทึกและประมวลผล&rdquo; จะประเมินคาร์บอนใหม่ทันที</>}
            </div>
          )}

          {/* The buttons of "แก้ไขข้อมูลแปลง" (EditPlotModal), same styles and order. */}
          {canEdit && (
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => change(saved)}
                disabled={!dirty || busy}
                className={`${modalStyles.btnCancel} ${!dirty || busy ? modalStyles.btnDisabled : ""}`}
                title="ยกเลิกการแก้ไข กลับไปใช้ขอบเขตเดิม"
              >ยกเลิก</button>
              <button
                type="button"
                onClick={() => save("save")}
                disabled={!canSubmit}
                className={`${modalStyles.btnSave} ${!canSubmit ? modalStyles.btnDisabled : ""}`}
                title="บันทึกขอบเขตแปลง โดยยังไม่ประมวลผลคาร์บอนใหม่"
              >
                {action === "save"
                  ? <><i className={`bi bi-arrow-repeat ${modalStyles.spinIcon}`} /> กำลังบันทึก...</>
                  : <><i className="bi bi-floppy-disk" /> บันทึก</>}
              </button>
              {onSaveAndProcess && (
                <button
                  type="button"
                  onClick={() => save("process")}
                  disabled={!canSubmit}
                  className={`${modalStyles.btnSaveProcess} ${!canSubmit ? modalStyles.btnDisabled : ""}`}
                  title="บันทึกขอบเขตแปลงและประมวลผลคาร์บอนใหม่ทันที"
                >
                  {action === "process"
                    ? <><i className={`bi bi-arrow-repeat ${modalStyles.spinIcon}`} /> กำลังประมวลผล...</>
                    : <><i className="bi bi-lightning-charge-fill" /> บันทึกและประมวลผล</>}
                </button>
              )}
            </div>
          )}
        </div>
      ) : plot.geojson ? (
        <div style={{ fontSize: 12, color: "#64748b" }}>
          <i className="bi bi-info-circle" /> แปลงนี้มีหลายส่วนหรือมีช่องว่างภายใน จึงแก้ไขพิกัดจุดที่หน้านี้ไม่ได้ กรุณาใช้ &ldquo;แก้ไขขอบเขตแปลง&rdquo;
        </div>
      ) : null}
    </div>
  );
}

/** The node list for viewers who cannot edit the plot. */
function ReadOnlyVertexTable({ vertices }: { vertices: DrawVertex[] }) {
  const cell: React.CSSProperties = { padding: "3px 8px", fontSize: 13, fontVariantNumeric: "tabular-nums", borderBottom: "1px solid #eef2f0" };
  return (
    <div style={{ maxHeight: 220, overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: 10 }}>
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead>
          <tr style={{ background: "#f8fafc", color: "#64748b", fontSize: 13 }}>
            <th style={{ ...cell, textAlign: "center", width: 40 }}>จุด</th>
            <th style={{ ...cell, textAlign: "right" }}>ละติจูด</th>
            <th style={{ ...cell, textAlign: "right" }}>ลองจิจูด</th>
          </tr>
        </thead>
        <tbody>
          {vertices.map((v, i) => (
            <tr key={i}>
              <td style={{ ...cell, textAlign: "center", fontWeight: 700, color: "#dc2626" }}>{i + 1}</td>
              <td style={{ ...cell, textAlign: "right" }}>{v[1].toFixed(6)}</td>
              <td style={{ ...cell, textAlign: "right" }}>{v[0].toFixed(6)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
