"use client";

import { useEffect, useRef, useState } from "react";
import styles from "./EditPlotModal.module.css";
import { readShapefileZip, ShapefileImportError, type ShapefilePlots } from "@/lib/shapefile-import";
import { formatArea } from "@/lib/utils";

// "กำหนดขอบเขตแปลง" from a shapefile, as a popup on my-plots: read the .zip,
// check it against the caller's quota (GET /api/quota), then save it as a new
// project of boundary-only plots (POST /api/plots). Plot details and the
// carbon assessment are filled in afterwards on the project page, as for any
// unassessed plot. Shown only to roles canImportShapefile allows.

type Quota = { allowed: boolean; maxProjects: number | null; maxPlotsPerProject: number | null; projectCount: number };

const NAME_MAX = 100;
const MIN_TOTAL_RAI = 1;

export function ImportShapefileModal({
  existingNames, onClose, onImported, isMobile,
}: {
  /** Names of the caller's active projects -- a save under one of them would replace its plots. */
  existingNames: string[];
  onClose: () => void;
  onImported: (project: { id: number; name: string }) => void;
  isMobile: boolean;
}) {
  const [name, setName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [parsed, setParsed] = useState<ShapefilePlots | null>(null);
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quota, setQuota] = useState<Quota | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const readSeq = useRef(0);

  useEffect(() => {
    fetch("/api/quota", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((q) => q && setQuota(q))
      .catch(() => {});
  }, []);

  const busy = reading || saving;

  async function pickFile(f: File | undefined) {
    if (!f) return;
    if (!f.name.toLowerCase().endsWith(".zip")) {
      setError("กรุณาเลือกไฟล์ .zip ที่มี .shp .shx .dbf");
      return;
    }
    const seq = ++readSeq.current;
    setFile(f);
    setParsed(null);
    setError(null);
    if (!name.trim()) setName(f.name.replace(/\.zip$/i, "").slice(0, NAME_MAX));
    setReading(true);
    try {
      const result = await readShapefileZip(f);
      if (seq !== readSeq.current) return;
      setParsed(result);
      if (!result.plots.length) setError("ทุกรูปในไฟล์มีเส้นขอบตัดกันเอง กรุณาแก้ไขไฟล์แล้วอัปโหลดใหม่");
    } catch (e) {
      if (seq !== readSeq.current) return;
      setError(e instanceof ShapefileImportError ? e.message : "อ่านไฟล์ไม่สำเร็จ กรุณาตรวจสอบไฟล์แล้วลองใหม่");
    } finally {
      if (seq === readSeq.current) setReading(false);
    }
  }

  function validate(): string | null {
    const nm = name.trim();
    if (!nm) return "กรุณากรอกชื่อโครงการ";
    if (existingNames.some((n) => n.trim().toLowerCase() === nm.toLowerCase())) return "ชื่อนี้ถูกใช้แล้ว กรุณาใช้ชื่ออื่น";
    if (!parsed || !parsed.plots.length) return "กรุณาเลือกไฟล์ Shapefile";
    if (parsed.totalAreaM2 / 1600 < MIN_TOTAL_RAI) return `พื้นที่รวมต้องไม่น้อยกว่า ${MIN_TOTAL_RAI} ไร่`;
    if (quota) {
      if (!quota.allowed) return "บทบาทของคุณไม่สามารถสร้างโครงการได้";
      if (quota.maxProjects !== null && quota.projectCount >= quota.maxProjects)
        return `จำนวนโครงการครบตามที่กำหนดแล้ว (${quota.maxProjects} โครงการ)`;
      if (quota.maxPlotsPerProject !== null && parsed.plots.length > quota.maxPlotsPerProject)
        return `ไฟล์มี ${parsed.plots.length} แปลง เกินจำนวนสูงสุด ${quota.maxPlotsPerProject} แปลงต่อโครงการ`;
    }
    return null;
  }

  async function save() {
    const v = validate();
    if (v) { setError(v); return; }
    if (!parsed) return;
    setSaving(true);
    setError(null);
    try {
      const stamp = Date.now();
      const frontendPlots = parsed.plots.map((p, i) => ({
        id: `parcel-${i}-${stamp}`,
        name: "",
        geojson: p.geometry,
        province: "",
        plantStatus: "",
        plotNote: "",
      }));
      const res = await fetch("/api/plots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: name.trim(), frontendPlots, backendResponses: [] }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.project?.id) {
        onImported({ id: data.project.id, name: data.project.projectName ?? name.trim() });
        return;
      }
      if (res.status === 403 && data.error === "project_limit") setError(`จำนวนโครงการครบตามที่กำหนดแล้ว (${data.limit} โครงการ)`);
      else if (res.status === 403 && data.error === "plot_limit") setError(`เกินจำนวนสูงสุด ${data.limit} แปลงต่อโครงการ`);
      else if (res.status === 403) setError("บทบาทของคุณไม่สามารถสร้างโครงการได้");
      else setError("บันทึกไม่สำเร็จ กรุณาลองใหม่");
    } catch {
      setError("เกิดข้อผิดพลาดในการเชื่อมต่อ");
    } finally {
      setSaving(false);
    }
  }

  const totalRai = parsed ? parsed.totalAreaM2 / 1600 : 0;

  return (
    <div className={styles.overlay} onClick={() => !busy && onClose()}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="import-shp-title">

        <div className={`${styles.header} ${isMobile ? styles.headerMobile : ""}`}>
          <div className={styles.headerRow}>
            <div className={styles.headerIcon}>
              <i className="bi bi-file-earmark-zip" />
            </div>
            <div>
              <div id="import-shp-title" className={styles.headerTitle}>กำหนดขอบเขตแปลง</div>
              <div className={styles.headerSubtitle}>นำเข้า Shapefile เพื่อสร้างโครงการใหม่</div>
            </div>
          </div>
        </div>

        <div className={`${styles.body} ${isMobile ? styles.bodyMobile : ""}`}>
          <div className={styles.statusSection}>
            <label className={styles.fieldLabel} htmlFor="import-shp-name">
              <i className={`bi bi-folder2 ${styles.fieldLabelIcon}`} />
              <span>ชื่อโครงการ</span><span className={styles.requiredMark}>*</span>
            </label>
            <input
              id="import-shp-name"
              type="text"
              maxLength={NAME_MAX}
              value={name}
              onChange={(e) => { setName(e.target.value); setError(null); }}
              placeholder="เช่น สวนยางระยอง 2569"
              disabled={saving}
              className={styles.input}
              style={{ paddingRight: 14 }}
            />
          </div>

          <div className={styles.statusSection}>
            <label className={styles.fieldLabel}>
              <i className={`bi bi-map ${styles.fieldLabelIcon}`} />
              <span>ไฟล์ Shapefile (.zip)</span><span className={styles.requiredMark}>*</span>
            </label>
            <div
              role="button"
              tabIndex={0}
              onClick={() => !busy && inputRef.current?.click()}
              onKeyDown={(e) => { if ((e.key === "Enter" || e.key === " ") && !busy) { e.preventDefault(); inputRef.current?.click(); } }}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => { e.preventDefault(); setDragOver(false); if (!busy) pickFile(e.dataTransfer.files[0]); }}
              style={{
                border: `2px dashed ${dragOver ? "#1e7a47" : file ? "#2d9e5f" : "#cbd5e1"}`,
                background: dragOver ? "rgba(45,158,95,0.08)" : file ? "#f1f8f4" : "#f8fafc",
                borderRadius: 12, padding: "22px 16px", textAlign: "center",
                cursor: busy ? "default" : "pointer", transition: "all 0.15s",
              }}
            >
              <i className={`bi ${file ? "bi-file-zip-fill" : "bi-cloud-upload"}`} style={{ fontSize: 28, color: file ? "#1e7a47" : "#94a3b8" }} />
              <p style={{ margin: "6px 0 2px", fontWeight: 600, color: "#1a3d2b", overflowWrap: "anywhere" }}>
                {file ? file.name : "ลาก .zip มาวาง หรือคลิกเลือก"}
              </p>
              <span style={{ fontSize: 12, color: "#64748b" }}>
                ต้องมี .shp .shx .dbf ใน ZIP · WGS84 หรือ UTM (มี .prj)
              </span>
            </div>
            <input
              ref={inputRef}
              type="file"
              accept=".zip"
              style={{ display: "none" }}
              onChange={(e) => { pickFile(e.target.files?.[0]); e.target.value = ""; }}
            />

            {reading && (
              <div style={{ marginTop: 10, fontSize: 13, color: "#5a7a65" }}>
                <span className="spinner-border spinner-border-sm me-2" style={{ width: 14, height: 14 }} />กำลังอ่านไฟล์…
              </div>
            )}

            {parsed && parsed.plots.length > 0 && (
              <div style={{ marginTop: 10, padding: "10px 12px", borderRadius: 10, background: "#f1f8f4", fontSize: 13, color: "#1a3d2b", lineHeight: 1.6 }}>
                <i className="bi bi-check-circle-fill me-1" style={{ color: "#1e7a47" }} />
                พบ <strong>{parsed.plots.length}</strong> แปลง · พื้นที่รวม <strong>{formatArea(totalRai)}</strong> ไร่ · {parsed.projection}
                {quota?.maxPlotsPerProject != null && (
                  <div style={{ color: "#5a7a65", fontSize: 12 }}>สูงสุด {quota.maxPlotsPerProject} แปลงต่อโครงการ</div>
                )}
              </div>
            )}

            {parsed && parsed.rejected.length > 0 && (
              <div style={{ marginTop: 8, padding: "10px 12px", borderRadius: 10, background: "#fffbeb", fontSize: 12, color: "#92400e", lineHeight: 1.6 }}>
                <i className="bi bi-exclamation-triangle-fill me-1" />
                ไม่ได้นำเข้า {parsed.rejected.length} รูป เพราะเส้นขอบตัดกันเอง:
                <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                  {parsed.rejected.slice(0, 5).map((r) => (
                    <li key={r.no}>รูปที่ {r.no}: ตัดกันที่พิกัด {r.at[1].toFixed(4)}, {r.at[0].toFixed(4)}</li>
                  ))}
                  {parsed.rejected.length > 5 && <li>และอีก {parsed.rejected.length - 5} รูป</li>}
                </ul>
              </div>
            )}

            {error && (
              <div className={styles.statusWarning} style={{ marginTop: 10 }}>
                <i className="bi bi-exclamation-circle-fill" /> {error}
              </div>
            )}

            <p style={{ margin: "12px 0 0", fontSize: 12, color: "#64748b", lineHeight: 1.6 }}>
              <i className="bi bi-info-circle me-1" />
              หลังนำเข้า ให้เปิดโครงการเพื่อกรอกข้อมูลแปลงและประเมินคาร์บอนกักเก็บ
            </p>
          </div>
        </div>

        <div className={`${styles.footer} ${isMobile ? styles.footerMobile : ""}`}>
          <button
            onClick={onClose}
            disabled={busy}
            className={`${styles.btnCancel} ${busy ? styles.btnDisabled : ""}`}
          >ยกเลิก</button>
          <button
            onClick={save}
            disabled={busy || !parsed || !parsed.plots.length}
            className={`${styles.btnSave} ${busy || !parsed || !parsed.plots.length ? styles.btnDisabled : ""}`}
          >
            {saving ? (
              <><i className={`bi bi-arrow-repeat ${styles.spinIcon}`} /> กำลังนำเข้า...</>
            ) : (
              <><i className="bi bi-upload" /> นำเข้าโครงการ</>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
