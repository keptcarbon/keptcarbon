"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import { readGeoPackage, GpkgImportError, type GpkgPlots, type GpkgRejectReason } from "@/lib/gpkg-import";
import { canImportGeoPackage } from "@/lib/role-meta";
import { formatArea } from "@/lib/utils";
import { ProjectLimitPopup } from "@/app/(main)/(map)/map-draw/components/ProjectLimitPopup";

// /my-plots/import-gpkg -- "กำหนดขอบเขตแปลง" from a GeoPackage, a full page
// (not a popup, so the 3 steps fit small screens). Same step-by-step look as
// R&D "นำเข้าข้อมูล" (rnd/data-management): choose the file → review what was
// read → confirm. The .gpkg is read in the browser (lib/gpkg-import.ts),
// checked against the caller's quota (GET /api/quota), then saved as a new
// project of boundary-only plots (POST /api/plots); on success it goes back
// to /my-plots?imported=<id>, which shows and highlights the new project.
// Plot details and the carbon assessment are filled in afterwards on the
// project page, as for any unassessed plot. canImportGeoPackage roles only.

type Quota = { allowed: boolean; maxProjects: number | null; maxPlotsPerProject: number | null; projectCount: number };
type Step = 1 | 2 | 3;

const STEPS: { step: Step; label: string }[] = [
  { step: 1, label: "เลือกไฟล์" },
  { step: 2, label: "ตรวจสอบข้อมูล" },
  { step: 3, label: "ยืนยันการนำเข้า" },
];

const NAME_MAX = 100;

const REJECT_REASON: Record<GpkgRejectReason, string> = {
  self: "เส้นขอบตัดกันเอง",
  cross: "รูภายในแปลงตัดหรือแตะเส้นขอบอื่น",
  outside: "รูภายในอยู่นอกขอบเขตแปลง",
  nested: "รูภายในซ้อนอยู่ในรูอื่น",
};
const MIN_TOTAL_RAI = 1;

const TH_STYLE: React.CSSProperties = {
  fontWeight: 700, fontSize: 12, textTransform: "uppercase", letterSpacing: "0.5px", color: "#5a7a65",
};
const LABEL_STYLE: React.CSSProperties = { fontSize: 13.5, fontWeight: 600, color: "#5a7a65", marginBottom: 4 };
const CARD_STYLE = (isMobile: boolean): React.CSSProperties => ({
  background: "#fff", border: "1px solid #e6f0ea", borderRadius: 16,
  padding: isMobile ? "22px 18px" : "32px 40px",
});
const NAV_BTN: React.CSSProperties = {
  border: "none", borderRadius: 10, padding: "9px 20px", fontWeight: 600, fontSize: "0.85rem",
  display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
};

export default function ImportGeoPackagePage() {
  const { user, ready } = useAuth();
  const router = useRouter();
  const allowed = canImportGeoPackage(user?.role);
  const [isMobile, setIsMobile] = useState(false);
  // Names of the caller's active projects -- a save under one of them would replace its plots.
  const [existingNames, setExistingNames] = useState<string[]>([]);
  // At the project limit on arrival (e.g. opened by URL): offer ProjectLimitPopup.
  const [limitPopup, setLimitPopup] = useState(false);
  const [step, setStep] = useState<Step>(1);
  const [name, setName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [parsed, setParsed] = useState<GpkgPlots | null>(null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [quota, setQuota] = useState<Quota | null>(null);
  const readSeq = useRef(0);

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 640);
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, []);

  /** Re-reads quota + project names; returns whether the caller is at the project limit. */
  const loadQuota = useCallback(async (): Promise<boolean> => {
    const [q, list] = await Promise.all([
      fetch("/api/quota", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch("/api/plots?summary=true", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (q) setQuota(q);
    if (Array.isArray(list?.projects)) setExistingNames(list.projects.map((p: { projectName: string }) => p.projectName));
    return !!q && q.maxProjects !== null && q.projectCount >= q.maxProjects;
  }, []);

  useEffect(() => {
    if (!ready || !allowed) return;
    void loadQuota().then((atLimit) => setLimitPopup(atLimit));
  }, [ready, allowed, loadQuota]);

  const goBack = () => router.push("/my-plots");

  async function read(f: File, layer?: string) {
    const seq = ++readSeq.current;
    setParsed(null);
    setReadError(null);
    setReading(true);
    try {
      const result = await readGeoPackage(f, layer);
      if (seq === readSeq.current) setParsed(result);
    } catch (e) {
      if (seq !== readSeq.current) return;
      setReadError(
        e instanceof GpkgImportError || e instanceof Error ? e.message : "อ่านไฟล์ไม่สำเร็จ กรุณาตรวจสอบไฟล์แล้วลองใหม่"
      );
    } finally {
      if (seq === readSeq.current) setReading(false);
    }
  }

  function pickFile(f: File | undefined) {
    if (!f) return;
    setSaveError(null);
    if (!f.name.toLowerCase().endsWith(".gpkg")) {
      setFile(null);
      setParsed(null);
      setReadError("กรุณาเลือกไฟล์ GeoPackage (.gpkg)");
      return;
    }
    setFile(f);
    if (!name.trim()) setName(f.name.replace(/\.gpkg$/i, "").slice(0, NAME_MAX));
    void read(f);
  }

  // ── Checks ────────────────────────────────────────────────────────────
  const nm = name.trim();
  const nameError = !nm
    ? "กรุณากรอกชื่อโครงการ"
    : existingNames.some((n) => n.trim().toLowerCase() === nm.toLowerCase())
      ? "ชื่อนี้ถูกใช้แล้ว กรุณาใช้ชื่ออื่น"
      : null;
  const totalRai = parsed ? parsed.totalAreaM2 / 1600 : 0;

  /** Problems that block the import, found once the file is read (step 2). */
  const blockers: string[] = [];
  if (parsed) {
    if (!parsed.plots.length) blockers.push("ไม่พบ Polygon ที่นำเข้าได้ในเลเยอร์นี้");
    else if (totalRai < MIN_TOTAL_RAI) blockers.push(`พื้นที่รวมต้องไม่น้อยกว่า ${MIN_TOTAL_RAI} ไร่`);
    if (quota && !quota.allowed) blockers.push("บทบาทของคุณไม่สามารถสร้างโครงการได้");
    if (quota?.maxProjects != null && quota.projectCount >= quota.maxProjects)
      blockers.push(`จำนวนโครงการครบตามที่กำหนดแล้ว (${quota.maxProjects} โครงการ)`);
    if (quota?.maxPlotsPerProject != null && parsed.plots.length > quota.maxPlotsPerProject)
      blockers.push(`ไฟล์มี ${parsed.plots.length} แปลง เกินจำนวนสูงสุด ${quota.maxPlotsPerProject} แปลงต่อโครงการ`);
  }

  const busy = reading || saving;
  const nextDisabled =
    busy ||
    (step === 1 && (!!nameError || !file || !parsed || !!readError)) ||
    (step === 2 && blockers.length > 0);

  async function save() {
    if (!parsed || nameError || blockers.length) return;
    setSaving(true);
    setSaveError(null);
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
        body: JSON.stringify({ projectId: nm, frontendPlots, backendResponses: [] }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.project?.id) {
        // Back to the list, which jumps to and highlights the new project.
        router.push(`/my-plots?imported=${data.project.id}`);
        return;
      }
      if (res.status === 403 && data.error === "project_limit") setSaveError(`จำนวนโครงการครบตามที่กำหนดแล้ว (${data.limit} โครงการ)`);
      else if (res.status === 403 && data.error === "plot_limit") setSaveError(`เกินจำนวนสูงสุด ${data.limit} แปลงต่อโครงการ`);
      else if (res.status === 403) setSaveError("บทบาทของคุณไม่สามารถสร้างโครงการได้");
      else setSaveError("นำเข้าไม่สำเร็จ กรุณาลองใหม่");
    } catch {
      setSaveError("เกิดข้อผิดพลาดในการเชื่อมต่อ");
    } finally {
      setSaving(false);
    }
  }

  const reviewRows: { label: string; value: string; warn?: boolean }[] = parsed && file
    ? [
      { label: "ชื่อโครงการ", value: nm },
      { label: "ไฟล์", value: file.name },
      { label: "เลเยอร์", value: parsed.layer },
      { label: "ระบบพิกัด", value: `${parsed.crs} (${parsed.projection})` },
      { label: "จำนวน Feature", value: parsed.featureCount.toLocaleString("th-TH") },
      {
        label: "จำนวนแปลงที่นำเข้า",
        value: `${parsed.plots.length.toLocaleString("th-TH")} แปลง${quota?.maxPlotsPerProject != null ? ` (สูงสุด ${quota.maxPlotsPerProject})` : ""}`,
        warn: quota?.maxPlotsPerProject != null && parsed.plots.length > quota.maxPlotsPerProject,
      },
      { label: "พื้นที่รวม", value: `${formatArea(totalRai)} ไร่`, warn: totalRai < MIN_TOTAL_RAI },
      ...(parsed.skipped > 0
        ? [{ label: "ข้าม (ไม่มี geometry หรือไม่ใช่ Polygon)", value: `${parsed.skipped} Feature`, warn: true }]
        : []),
      ...(parsed.rejected.length > 0
        ? [{ label: "ข้าม (ขอบเขตแปลงไม่ถูกต้อง)", value: `${parsed.rejected.length} Feature`, warn: true }]
        : []),
    ]
    : [];

  if (!ready) return null;

  if (!allowed) {
    return (
      <div className="kc-tw min-h-screen bg-muted/30 pt-[108px] pb-16">
        <div className="mx-auto w-full max-w-[57.6rem] px-4 sm:px-6">
          <div style={CARD_STYLE(isMobile)} className="text-center">
            <i className="bi bi-shield-lock" style={{ fontSize: 30, color: "#94a3b8" }} />
            <h1 className="fw-bold mt-2 mb-2" style={{ fontSize: 18, color: "#1a3d2b" }}>ไม่มีสิทธิ์นำเข้า GeoPackage</h1>
            <p style={{ fontSize: 14, color: "#5a7a65" }}>บทบาทของคุณไม่สามารถนำเข้าโครงการจาก GeoPackage ได้</p>
            <Link href="/my-plots" className="btn" style={{ ...NAV_BTN, display: "inline-flex", background: "#1e7a47", color: "#fff" }}>
              กลับไปหน้าแปลงของฉัน
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="kc-tw min-h-screen bg-muted/30 pt-[108px] pb-16">
      <div className="mx-auto w-full max-w-[57.6rem] px-4 sm:px-6">
        {/* Back to project list -- same button as the project page (my-plots/[projectId]) */}
        <Link
          href="/my-plots"
          className="mb-4 flex h-10 w-fit items-center gap-1.5 whitespace-nowrap rounded-lg border border-primary/25 bg-primary/5 px-4 text-sm font-semibold text-primary no-underline transition-colors hover:bg-primary/10"
        >
          <ChevronLeft className="size-4" aria-hidden="true" /> กลับไปดูรายการโครงการ
        </Link>

        {/* Page header */}
        <div className="d-flex align-items-center gap-3 mb-4">
          <div style={{ width: 42, height: 42, borderRadius: 12, background: "#1e7a47", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 19, flexShrink: 0 }}>
            <i className="bi bi-layers" />
          </div>
          <div>
            <h1 className="m-0 fw-bold" style={{ fontSize: isMobile ? 20 : 24, color: "#1a3d2b", letterSpacing: "-0.01em" }}>นำเข้า GeoPackage</h1>
            <p className="m-0" style={{ fontSize: 13.5, color: "#5a7a65" }}>สร้างโครงการใหม่จากไฟล์ GeoPackage</p>
          </div>
        </div>

        <div style={CARD_STYLE(isMobile)}>
          {/* ── Step indicator (as R&D นำเข้าข้อมูล) ── */}
          {!isMobile ? (
            <div className="d-flex align-items-start justify-content-center mb-4">
              {STEPS.map((s, i) => (
                <div key={s.step} className="d-flex align-items-start">
                  <div className="d-flex flex-column align-items-center" style={{ minWidth: 100 }}>
                    <div style={{
                      width: 34, height: 34, borderRadius: "50%",
                      display: "flex", alignItems: "center", justifyContent: "center",
                      fontWeight: 700, fontSize: 14,
                      background: step >= s.step ? "#1e7a47" : "#f1f6f3",
                      color: step >= s.step ? "#fff" : "#5a7a65",
                      boxShadow: step === s.step ? "0 0 0 4px #d7f0e1" : "none",
                      transition: "all 0.15s ease",
                    }}>
                      {step > s.step ? <i className="bi bi-check-lg" /> : s.step}
                    </div>
                    <div style={{ fontSize: 12, marginTop: 6, fontWeight: 600, textAlign: "center", color: step >= s.step ? "#1a3d2b" : "#94a3b8" }}>
                      {s.label}
                    </div>
                  </div>
                  {i < STEPS.length - 1 && (
                    <div style={{ width: 48, height: 2, background: step > s.step ? "#1e7a47" : "#e6f0ea", marginTop: 16 }} />
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="d-flex flex-column align-items-center mb-4">
              <div style={{
                width: 38, height: 38, borderRadius: "50%",
                display: "flex", alignItems: "center", justifyContent: "center",
                fontWeight: 700, fontSize: 16, background: "#1e7a47", color: "#fff", boxShadow: "0 0 0 4px #d7f0e1",
              }}>
                {step}
              </div>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: "#5a7a65", marginTop: 4 }}>
                ขั้นตอนที่ {step} จาก {STEPS.length}
              </div>
              <div style={{ fontSize: 14, fontWeight: 700, color: "#1a3d2b" }}>{STEPS[step - 1].label}</div>
            </div>
          )}

          {/* ── Step 1: name + file ── */}
          {step === 1 && (
            <div>
              <div className="mb-3">
                <div style={LABEL_STYLE}>ชื่อโครงการ <span style={{ color: "#dc2626" }}>*</span></div>
                <input
                  type="text"
                  maxLength={NAME_MAX}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="เช่น สวนยาง 2569"
                  className="form-control"
                  style={{ borderRadius: 10, border: "1px solid #e6f0ea", fontSize: 14, color: "#1a3d2b", padding: "9px 12px" }}
                />
                {name && nameError && (
                  <div style={{ fontSize: 12, color: "#c53030", marginTop: 4 }}>{nameError}</div>
                )}
              </div>

              {parsed && parsed.layers.length > 1 && (
                <div className="mb-3">
                  <div style={LABEL_STYLE}>เลเยอร์</div>
                  <select
                    value={parsed.layer}
                    onChange={(e) => file && read(file, e.target.value)}
                    disabled={reading}
                    className="form-select"
                    style={{ borderRadius: 10, border: "1px solid #e6f0ea", fontSize: 14, color: "#1a3d2b", padding: "9px 12px" }}
                  >
                    {parsed.layers.map((l) => (
                      <option key={l.name} value={l.name}>{l.name} ({l.featureCount.toLocaleString("th-TH")} Feature)</option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <div style={LABEL_STYLE}>ไฟล์ข้อมูล <span style={{ color: "#dc2626" }}>*</span></div>
                <label
                  htmlFor="import-gpkg-input"
                  onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => { e.preventDefault(); setDragOver(false); if (!busy) pickFile(e.dataTransfer.files[0]); }}
                  style={{
                    display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
                    gap: 6, padding: "28px 16px", borderRadius: 12,
                    border: `1.5px dashed ${dragOver ? "#1e7a47" : "#cfe4d8"}`,
                    background: dragOver ? "#edfaf3" : "#f8fbf9",
                    cursor: "pointer", textAlign: "center", width: "100%", overflow: "hidden",
                  }}
                >
                  <i className="bi bi-cloud-arrow-up" style={{ fontSize: 26, color: "#1e7a47" }} />
                  {file ? (
                    <>
                      <span style={{ fontSize: 13.5, fontWeight: 600, color: "#1a3d2b", wordBreak: "break-all" }}>{file.name}</span>
                      <span style={{ fontSize: 12, color: readError ? "#c53030" : "#94a3b8" }}>
                        {reading ? "กำลังอ่านข้อมูลจากไฟล์…" : readError ? readError : parsed ? `อ่านไฟล์สำเร็จ — พบ ${parsed.plots.length} แปลง` : ""}
                      </span>
                    </>
                  ) : (
                    <>
                      <span style={{ fontSize: 14, fontWeight: 600, color: "#1a3d2b" }}>คลิกเพื่อเลือกไฟล์ หรือวางไฟล์ที่นี่</span>
                      <span style={{ fontSize: 13.5, color: "#94a3b8" }}>รองรับ .gpkg · WGS84 (EPSG:4326) หรือ UTM (EPSG:32647, 32648)</span>
                      {readError && <span style={{ fontSize: 12, color: "#c53030" }}>{readError}</span>}
                    </>
                  )}
                  <input
                    id="import-gpkg-input"
                    type="file"
                    accept=".gpkg"
                    disabled={busy}
                    onChange={(e) => { pickFile(e.target.files?.[0]); e.target.value = ""; }}
                    style={{ display: "none" }}
                  />
                </label>
              </div>
            </div>
          )}

          {/* ── Step 2: review ── */}
          {step === 2 && parsed && (
            <div>
              <div style={{ fontSize: 14, color: "#5a7a65", marginBottom: 16 }}>ตรวจสอบข้อมูลก่อนนำเข้าสู่ระบบ</div>
              <div style={{ border: "1px solid #f1f5f9", borderRadius: 12, overflow: "hidden" }}>
                {reviewRows.map((row, i) => (
                  <div
                    key={row.label}
                    className="d-flex flex-column flex-sm-row justify-content-sm-between align-items-start align-items-sm-center"
                    style={{ padding: "12px 16px", borderTop: i === 0 ? "none" : "1px solid #f1f5f9", gap: 4 }}
                  >
                    <span style={{ fontSize: 13, color: "#5a7a65", flexShrink: 0 }}>{row.label}</span>
                    <span
                      className="text-sm-end"
                      style={{ fontSize: 13, fontWeight: 600, color: row.warn ? "#b45309" : "#1a3d2b", wordBreak: "break-all" }}
                    >
                      {row.value}
                    </span>
                  </div>
                ))}
              </div>

              {parsed.rejected.length > 0 && (
                <div className="mt-3" style={{ padding: "10px 14px", borderRadius: 10, background: "#fffbeb", fontSize: 12.5, color: "#92400e", lineHeight: 1.6 }}>
                  <i className="bi bi-exclamation-triangle-fill me-1" />
                  Feature ที่ขอบเขตแปลงไม่ถูกต้องจะไม่ถูกนำเข้า:
                  <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                    {parsed.rejected.slice(0, 5).map((r) => (
                      <li key={r.no}>Feature ที่ {r.no}: {REJECT_REASON[r.reason]} ที่พิกัด {r.at[1].toFixed(4)}, {r.at[0].toFixed(4)}</li>
                    ))}
                    {parsed.rejected.length > 5 && <li>และอีก {parsed.rejected.length - 5} Feature</li>}
                  </ul>
                </div>
              )}

              {parsed.fields.length > 0 && (
                <div className="mt-3">
                  <div style={{ fontSize: 12.5, fontWeight: 600, color: "#5a7a65", marginBottom: 6 }}>Fields</div>
                  <div style={{ border: "1px solid #f1f5f9", borderRadius: 12, overflow: "hidden" }}>
                    <div className="table-responsive" style={{ maxHeight: 200, overflowY: "auto" }}>
                      <table className="table table-sm mb-0" style={{ fontSize: 12.5 }}>
                        <thead style={{ background: "#f8fbf9" }}>
                          <tr>
                            <th className="px-3 py-2" style={TH_STYLE}>ชื่อฟิลด์</th>
                            <th className="px-3 py-2" style={TH_STYLE}>ชนิดข้อมูล</th>
                          </tr>
                        </thead>
                        <tbody>
                          {parsed.fields.map((f) => (
                            <tr key={f.name}>
                              <td className="px-3 py-2" style={{ color: "#1a3d2b", fontWeight: 500 }}>{f.name}</td>
                              <td className="px-3 py-2" style={{ color: "#5a7a65", fontFamily: "monospace" }}>{f.type}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                  <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 6 }}>
                    นำเข้าเฉพาะขอบเขตแปลง — ข้อมูลในฟิลด์ไม่ถูกนำเข้า
                  </div>
                </div>
              )}

              {blockers.length > 0 && (
                <div className="mt-3" style={{ padding: "10px 14px", borderRadius: 10, background: "#fef2f2", fontSize: 13, color: "#b91c1c", lineHeight: 1.6 }}>
                  <i className="bi bi-x-octagon-fill me-1" />
                  นำเข้าไม่ได้:
                  <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                    {blockers.map((b) => <li key={b}>{b}</li>)}
                  </ul>
                </div>
              )}
            </div>
          )}

          {/* ── Step 3: confirm ── */}
          {step === 3 && parsed && (
            <div className="text-center">
              <div style={{
                width: 52, height: 52, borderRadius: "50%", margin: "0 auto 16px",
                background: "#edfaf3", display: "flex", alignItems: "center", justifyContent: "center",
                color: "#1e7a47", fontSize: 24,
              }}>
                <i className="bi bi-upload" />
              </div>
              <h3 className="fw-bold mb-2" style={{ fontSize: 18, color: "#1a3d2b", wordBreak: "break-all" }}>
                พร้อมนำเข้า &ldquo;{nm}&rdquo;
              </h3>
              <p className="mb-0" style={{ fontSize: 14, color: "#5a7a65", lineHeight: 1.7 }}>
                สร้างโครงการใหม่ <strong>{parsed.plots.length}</strong> แปลง · พื้นที่รวม <strong>{formatArea(totalRai)}</strong> ไร่
                <br />
                หลังนำเข้า ให้เปิดโครงการเพื่อกรอกข้อมูลแปลงและประเมินคาร์บอนกักเก็บ
              </p>
              {saveError && (
                <div className="mt-3" style={{ padding: "10px 14px", borderRadius: 10, background: "#fef2f2", fontSize: 13, color: "#b91c1c" }}>
                  <i className="bi bi-exclamation-circle-fill me-1" />{saveError}
                </div>
              )}
            </div>
          )}

          {/* ── Step navigation ── */}
          <div className="d-flex justify-content-between gap-3 mt-4">
            <button
              onClick={() => { setSaveError(null); if (step > 1) setStep((s) => (s - 1) as Step); else goBack(); }}
              disabled={busy}
              className="btn"
              style={{ ...NAV_BTN, background: "#f1f5f9", color: "#334155", opacity: busy ? 0.5 : 1 }}
            >
              {step === 1 ? "ยกเลิก" : "ย้อนกลับ"}
            </button>
            {step < 3 ? (
              <button
                onClick={() => setStep((s) => (s + 1) as Step)}
                disabled={nextDisabled}
                className="btn"
                style={{ ...NAV_BTN, background: "#1e7a47", color: "#fff", opacity: nextDisabled ? 0.5 : 1 }}
              >
                {reading && <span className="spinner-border spinner-border-sm" style={{ width: 12, height: 12 }} />}
                {reading ? "กำลังอ่านไฟล์…" : "ถัดไป"}
              </button>
            ) : (
              <button
                onClick={save}
                disabled={busy}
                className="btn"
                style={{ ...NAV_BTN, background: "#1e7a47", color: "#fff", opacity: busy ? 0.5 : 1 }}
              >
                {saving
                  ? <><span className="spinner-border spinner-border-sm" style={{ width: 14, height: 14 }} />กำลังนำเข้า…</>
                  : "นำเข้าข้อมูล"}
              </button>
            )}
          </div>
        </div>
      </div>

      <ProjectLimitPopup
        open={limitPopup}
        limit={quota?.maxProjects ?? null}
        onClose={() => setLimitPopup(false)}
        onFreed={() => {
          setLimitPopup(false);
          void loadQuota().then((atLimit) => setLimitPopup(atLimit));
        }}
      />
    </div>
  );
}
