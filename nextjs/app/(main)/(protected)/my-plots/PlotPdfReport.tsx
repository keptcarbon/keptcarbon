"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import maplibregl from "maplibre-gl";
import { FileDown, Loader2 } from "lucide-react";
import { CarbonBarChart, type BarPoint } from "@/app/components/organisms/ParcelResultsPanel/CarbonBarChart";
import { simulateEconomics, type CarbonEconomicsResponse } from "@/lib/carbon-api";
import { formatCarbon, formatCiCarbon } from "@/lib/utils";
import type { SavedPlot } from "./types";
import type { SimRowsResult } from "./simulationRequest";
import { addPlotLayers, luLegendItems, plotMapStyle, selectedLuFeatures, PLOT_MAP_ATTRIBUTION, PLOT_MAP_CENTER } from "./PlotMiniMap";
import {
  CREDITING_YEARS, SummaryTiles, defaultScenario, economicsRequest, fmt, fmtBaht, fmtCredits, roundYears, signed,
  type EconomicsScenarioInput,
} from "./EconomicSimulationPanel";
import { PlotProcessingDetails } from "./PlotProcessingDetails";
import { buildCarbonCreditRows, paginate, REPORT_MAX_AGE, type CarbonCreditRow } from "./plotReportRows";

/** A4 at 96 dpi, in CSS px. Each page is captured as one image filling a PDF page. */
const PAGE_W = 794;
const PAGE_H = 1123;
const PAD_X = 44;
const CONTENT_W = PAGE_W - PAD_X * 2;
const MAP_H = 440;
/** Table rows per page (the first table page also holds the caption). */
const ROWS_FIRST_PAGE = 36;
const ROWS_PER_PAGE = 40;
const MAP_TIMEOUT_MS = 20_000;

const INK = "#17603a";
const GAIN = "#1e7a47";
const LOSS = "#eb6834";
const MUTED = "#64748b";
const FONT = "var(--font-noto-sans-thai), 'Noto Sans Thai', sans-serif";

export type ReportInfoItem = { label: string; value: string };

type ReportProps = {
  plot: SavedPlot;
  projectName: string;
  plotLabel: string;
  /** "ข้อมูลแปลง": label/value pairs, already formatted by the page. */
  info: ReportInfoItem[];
  pts: BarPoint[];
  showAge: boolean;
  baseline?: { value: number; ci: number };
  simRows: SimRowsResult;
  /** The economics panel's settings when the PDF is made; null = the panel's defaults. */
  scenario: EconomicsScenarioInput | null;
};

// Money and credits use the economics panel's own formatters, so the PDF prints what the page shows.
/** Baht as the panel shows it; "–" for zero so quiet years stay readable. */
const baht = (v: number) => (v === 0 ? "–" : fmtBaht(v));
const tone = (v: number) => (v > 0 ? GAIN : v < 0 ? LOSS : "#334155");

/** Key-order-independent form of a scenario, to tell whether it is the panel's defaults. */
const canonical = (q: EconomicsScenarioInput) => ({
  once: [q.once.pdd, q.once.validation],
  rounds: roundYears(q.rounds).map((y) => [y, q.rounds[y].price, q.rounds[y].monitoring, q.rounds[y].verification]),
  rate: q.rate,
});

/** One capture of the map's default view (the best it has after MAP_TIMEOUT_MS); null on abort or failure. */
function snapshotMap(container: HTMLElement, plot: SavedPlot, signal: AbortSignal): Promise<string | null> {
  if (!plot.geojson) return Promise.resolve(null);
  return new Promise((resolve) => {
    const map = new maplibregl.Map({
      container,
      style: plotMapStyle(),
      center: PLOT_MAP_CENTER,
      zoom: 14,
      interactive: false,
      attributionControl: false,
      fadeDuration: 0,
      pixelRatio: 2,
      canvasContextAttributes: { preserveDrawingBuffer: true },
    });
    let done = false;
    const finish = (capture: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      let url: string | null = null;
      if (capture) {
        try { url = map.getCanvas().toDataURL("image/jpeg", 0.9); } catch { url = null; }
      }
      map.remove();
      resolve(url);
    };
    const timer = setTimeout(() => finish(true), MAP_TIMEOUT_MS);
    signal.addEventListener("abort", () => finish(false), { once: true });
    map.on("error", (e) => console.warn("PDF map:", e.error));
    map.on("load", () => {
      addPlotLayers(map, plot, selectedLuFeatures(plot), 40);
      // idle = every tile of the fitted view has loaded and rendered.
      map.once("idle", () => finish(true));
    });
  });
}

/** The report's pages, laid out off-screen; calls onReady with them once the map and economics are in. */
function PlotReport({ plot, projectName, plotLabel, info, pts, showAge, baseline, simRows, scenario, onReady }: ReportProps & {
  onReady: (pages: HTMLElement[]) => void;
}) {
  const q = scenario ?? defaultScenario();
  const usingDefaults = JSON.stringify(canonical(q)) === JSON.stringify(canonical(defaultScenario()));
  const mapHostRef = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const [mapImg, setMapImg] = useState<string | null | undefined>(undefined);
  const [econ, setEcon] = useState<CarbonEconomicsResponse | null | undefined>(undefined);
  const [econError, setEconError] = useState(false);

  // Both run once: the report only lives for one export.
  useEffect(() => {
    if (!mapHostRef.current) { setMapImg(null); return; }
    const ctrl = new AbortController();
    snapshotMap(mapHostRef.current, plot, ctrl.signal).then((u) => { if (!ctrl.signal.aborted) setMapImg(u); });
    return () => ctrl.abort();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!simRows.ok) { setEcon(null); return; }
    const ctrl = new AbortController();
    // Exactly the request the economics panel sends for its current settings,
    // so every figure matches the page (the 1/2/3/7-year comparison included).
    simulateEconomics(economicsRequest(simRows.rows, q), ctrl.signal)
      .then(setEcon)
      .catch(() => { if (!ctrl.signal.aborted) { setEconError(true); setEcon(null); } });
    return () => ctrl.abort();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const ready = mapImg !== undefined && econ !== undefined;
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    // Fonts loaded and the chart's initial year range applied (it sets it in an effect).
    document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(() => {
      if (cancelled || !pagesRef.current) return;
      onReady(Array.from(pagesRef.current.querySelectorAll<HTMLElement>("[data-pdf-page]")));
    })));
    return () => { cancelled = true; };
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps

  const r = econ?.result ?? null;
  const rows = buildCarbonCreditRows(pts, r?.schedule ?? null, showAge);
  const tablePages = paginate(rows, ROWS_FIRST_PAGE, ROWS_PER_PAGE);
  const legend = luLegendItems(selectedLuFeatures(plot));
  // Fixed at the moment the export starts, so every page shows the same time.
  const [createdAt] = useState(() => new Date());
  const created = createdAt.toLocaleDateString("th-TH", { year: "numeric", month: "long", day: "numeric" });
  const createdTime = createdAt.toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit", hour12: false });
  const totalPages = 2 + tablePages.length;

  const page = (n: number, children: React.ReactNode) => (
    <div key={n} data-pdf-page style={{
      width: PAGE_W, height: PAGE_H, background: "#fff", position: "relative", boxSizing: "border-box",
      padding: `36px ${PAD_X}px 56px`, fontFamily: FONT, color: "#1e293b", overflow: "hidden",
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", borderBottom: `2px solid ${GAIN}`, paddingBottom: 10, marginBottom: 18 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/assets/img/keptcarbon-logo.png" alt="" style={{ height: 30 }} />
          <div style={{ fontSize: 16, fontWeight: 800, color: INK }}>รายงานคาร์บอนกักเก็บรายแปลง</div>
        </div>
        <div style={{ fontSize: 11, color: MUTED, textAlign: "right" }}>
          {projectName} · {plotLabel}
        </div>
      </div>
      {children}
      <div style={{ position: "absolute", left: PAD_X, right: PAD_X, bottom: 22, display: "flex", justifyContent: "space-between", fontSize: 10, color: "#94a3b8", borderTop: "1px solid #e2e8f0", paddingTop: 6 }}>
        <span>KeptCarbon · สร้างเมื่อ {created} เวลา {createdTime} น.</span>
        <span>หน้า {n}/{totalPages}</span>
      </div>
    </div>
  );

  const sectionTitle = (t: string, sub?: string) => (
    <div style={{ display: "flex", alignItems: "baseline", gap: 8, margin: "0 0 8px" }}>
      <div style={{ fontSize: 15, fontWeight: 800, color: INK }}>{t}</div>
      {sub && <div style={{ fontSize: 11, color: MUTED }}>{sub}</div>}
    </div>
  );

  const th: React.CSSProperties = { padding: "6px 6px", fontWeight: 700, fontSize: 10, color: "#fff", background: GAIN, textAlign: "right", lineHeight: 1.3, verticalAlign: "bottom" };
  const td: React.CSSProperties = { padding: "3px 6px", fontSize: 10.5, textAlign: "right", borderBottom: "1px solid #eef2f0", whiteSpace: "nowrap", height: 20 };
  const ci: React.CSSProperties = { color: "#94a3b8", fontSize: 9, marginLeft: 3 };

  const tableRow = (row: CarbonCreditRow, i: number) => {
    if (row.kind === "total") {
      const tot: React.CSSProperties = { ...td, fontWeight: 800, background: "#edfaf3", borderTop: `1.5px solid ${GAIN}`, borderBottom: `1.5px solid ${GAIN}` };
      return (
        <tr key={`total-${i}`}>
          <td style={{ ...tot, textAlign: "left" }} colSpan={4}>รวมระยะเวลาคิดเครดิต {CREDITING_YEARS} ปี</td>
          <td style={tot}>{r ? fmtCredits(r.total_credits_tCO2e) : "–"}</td>
          <td style={tot}>{r ? baht(r.total_cost_thb) : "–"}</td>
          <td style={tot}>{r ? baht(r.total_revenue_thb) : "–"}</td>
          <td style={{ ...tot, color: r ? tone(r.net_profit_thb) : undefined }}>{r ? signed(r.net_profit_thb) : "–"}</td>
          <td style={tot} />
        </tr>
      );
    }
    const { pt, s, afterPeriod } = row;
    const isRound = !!s?.is_verification;
    const base: React.CSSProperties = { ...td, background: isRound ? "#f0fdf4" : undefined, color: afterPeriod ? "#475569" : undefined };
    const money = (v: number | undefined, f: (n: number) => string, colored = false) =>
      s && v !== undefined ? <td style={{ ...base, color: colored ? tone(v) : base.color }}>{f(v)}</td> : <td style={{ ...base, color: "#cbd5e1" }}>–</td>;
    return (
      <tr key={pt.year_at}>
        <td style={{ ...base, textAlign: "left", fontWeight: 600 }}>
          {pt.yearBE}
          {isRound && <span style={{ marginLeft: 4, fontSize: 8.5, fontWeight: 700, color: GAIN, border: `1px solid ${GAIN}`, borderRadius: 3, padding: "0 3px" }}>ทวนสอบ</span>}
        </td>
        <td style={{ ...base, textAlign: "center" }}>{showAge ? pt.age : "–"}</td>
        <td style={base}>{formatCarbon(pt.co2)}<span style={ci}>± {formatCiCarbon(pt.ci)}</span></td>
        <td style={{ ...base, color: "#0369a1" }}>{formatCarbon(pt.gainValue)}<span style={ci}>± {formatCiCarbon(pt.gainCi)}</span></td>
        {s && isRound ? <td style={{ ...base, fontWeight: 700 }}>{fmtCredits(s.credits_issued_tCO2e)}</td> : <td style={{ ...base, color: "#cbd5e1" }}>–</td>}
        {money(s?.cost_thb, baht)}
        {money(s?.revenue_thb, baht)}
        {s && s.net_thb !== 0 ? money(s.net_thb, (v) => signed(v), true) : <td style={{ ...base, color: "#cbd5e1" }}>–</td>}
        {money(s?.cumulative_net_thb, (v) => signed(v), true)}
      </tr>
    );
  };

  const scenarioLabel = usingDefaults ? "ค่าเริ่มต้น" : "ตามการจำลองของผู้ใช้";
  const mrvYears = roundYears(q.rounds);
  const roundsList = mrvYears.map((y) => q.rounds[y]);
  const sameRounds = roundsList.every((rd) => JSON.stringify(rd) === JSON.stringify(roundsList[0]));
  const roundText = (rd: (typeof roundsList)[number]) =>
    `ราคาขาย ${fmt(rd.price)} บาท/tCO₂eq, ค่ารายงานติดตามผล ${fmt(rd.monitoring)} + ค่าทวนสอบ ${fmt(rd.verification)} บาท`;
  const defaultsText = [
    mrvYears.length > 0 ? `ทวนสอบ (MRV) ${mrvYears.length} ครั้ง: ปีที่ ${mrvYears.join(", ")}` : "ไม่มีการทวนสอบ (MRV)",
    `ค่าจัดทำ PDD ${fmt(q.once.pdd)} + ค่าขึ้นทะเบียน Validation ${fmt(q.once.validation)} บาท (ครั้งเดียว)`,
    ...(mrvYears.length === 0 ? [] : sameRounds
      ? [`${roundText(roundsList[0])} ต่อรอบ`]
      : mrvYears.map((y) => `ปีที่ ${y}: ${roundText(q.rounds[y])}`)),
    `อัตราคิดลด ${fmt(q.rate, Number.isInteger(q.rate) ? 0 : 2)}%`,
  ].join(" · ");

  const econNote = !simRows.ok
    ? "ข้อมูลการประเมินไม่ครบสำหรับการจำลองความคุ้มค่า จึงแสดงเฉพาะคาร์บอน"
    : econError ? "ไม่สามารถคำนวณความคุ้มค่าโครงการได้ในขณะนี้ จึงแสดงเฉพาะคาร์บอน" : null;

  return (
    <div ref={pagesRef} style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      {/* Page 1: ข้อมูลแปลง + แผนที่แปลง */}
      {page(1, <>
        {sectionTitle("ข้อมูลแปลง")}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", columnGap: 24, rowGap: 0, marginBottom: 22, border: "1px solid #e2e8f0", borderRadius: 8, padding: "6px 14px" }}>
          {info.map((it) => (
            <div key={it.label} style={{ display: "flex", gap: 8, padding: "5px 0", borderBottom: "1px dashed #eef2f0", fontSize: 11.5 }}>
              <span style={{ color: MUTED, flex: "0 0 128px" }}>{it.label}</span>
              <span style={{ fontWeight: 700, color: "#0f172a" }}>{it.value || "—"}</span>
            </div>
          ))}
        </div>

        {sectionTitle("แผนที่แปลง", info.find((i) => i.label === "ที่ตั้ง")?.value)}
        <div style={{ position: "relative", width: CONTENT_W, height: MAP_H, borderRadius: 8, overflow: "hidden", background: "#e2e8f0", border: "1px solid #cbd5e1" }}>
          {/* The live map renders here first; its snapshot then replaces it. */}
          {mapImg === undefined && <div ref={mapHostRef} style={{ position: "absolute", inset: 0 }} />}
          {mapImg && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={mapImg} alt="" style={{ width: "100%", height: "100%", display: "block", objectFit: "cover" }} />
          )}
          {mapImg === null && (
            <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, color: MUTED }}>
              ไม่สามารถแสดงแผนที่ได้
            </div>
          )}
          {legend.length > 0 && (
            <div style={{ position: "absolute", top: 10, left: 10, background: "rgba(255,255,255,0.94)", borderRadius: 6, padding: "6px 10px", fontSize: 10, maxWidth: 260 }}>
              <div style={{ fontWeight: 800, color: INK }}>คำอธิบาย</div>
              <div style={{ color: MUTED, fontSize: 9, marginBottom: 3 }}>พื้นที่ที่เลือกใช้ในการประมวลผล</div>
              {legend.map((l) => (
                <div key={l.code} style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 2 }}>
                  <span style={{ width: 10, height: 10, borderRadius: 2, background: l.color, flex: "0 0 auto" }} />
                  <span><b>{l.code}</b> {l.label.startsWith(l.code) ? l.label.slice(l.code.length).trim() : l.label}</span>
                </div>
              ))}
            </div>
          )}
          <div style={{ position: "absolute", right: 0, bottom: 0, background: "rgba(255,255,255,0.8)", fontSize: 9, padding: "1px 6px", color: "#334155" }}>
            {PLOT_MAP_ATTRIBUTION}
          </div>
        </div>
      </>)}

      {/* Page 2: ปริมาณคาร์บอนรวม — the plot page's graph block (chart | ข้อมูลที่ใช้ในการประมวลผล)
          and the T-VER summary tiles of the economics panel. */}
      {page(2, <>
        {sectionTitle("ปริมาณคาร์บอนรวม")}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, alignItems: "stretch" }}>
          <div style={{ minWidth: 0 }}>
            <CarbonBarChart pts={pts} isMobile={false} narrowMode showAge={showAge} baseline={baseline} staticSlider />
          </div>
          <div style={{ minWidth: 0 }}>
            <PlotProcessingDetails plot={plot} staticMode />
          </div>
        </div>
        <div style={{ marginTop: 18 }}>
          {sectionTitle("สรุปความคุ้มค่าโครงการคาร์บอนเครดิต (T-VER)", `ระยะเวลาคิดเครดิต ${CREDITING_YEARS} ปี · ${scenarioLabel}`)}
          {econ ? <SummaryTiles data={econ} isMobile={false} /> : <div style={{ fontSize: 12, color: MUTED }}>{econNote}</div>}
          <div style={{ fontSize: 10, color: MUTED, marginTop: 6, lineHeight: 1.6 }}>
            เงื่อนไข: เริ่มโครงการปีนี้และไม่ตัดหรือปลูกทดแทนระหว่างโครงการ · {defaultsText}
          </div>
        </div>
      </>)}

      {/* Page 3+: ตารางสรุปคาร์บอนเครดิตรายปี */}
      {tablePages.map((chunk, pi) => page(3 + pi, <>
        {sectionTitle("ตารางสรุปคาร์บอนกักเก็บและคาร์บอนเครดิตรายปี", pi > 0 ? "(ต่อ)" : undefined)}
        {pi === 0 && (
          <div style={{ fontSize: 10, color: MUTED, marginBottom: 8, lineHeight: 1.6 }}>
            ตั้งแต่ปีปัจจุบันจนยางอายุ {REPORT_MAX_AGE} ปี · คาร์บอนสะสมและคาร์บอนกักเก็บตรงกับกราฟ (tCO₂eq, ± ช่วงความเชื่อมั่น)
            · ค่าใช้จ่าย/รายได้ (บาท) คำนวณเฉพาะระยะเวลาคิดเครดิต {CREDITING_YEARS} ปีแรก {usingDefaults ? "ด้วยค่าเริ่มต้น" : "ตามการจำลองของผู้ใช้"}
            {mrvYears.length > 0 && <> (ทวนสอบปีที่ {mrvYears.join(", ")})</>}
            {econNote && <> · <span style={{ color: LOSS }}>{econNote}</span></>}
          </div>
        )}
        <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
          <colgroup>
            <col style={{ width: 82 }} /><col style={{ width: 36 }} /><col /><col /><col style={{ width: 54 }} />
            <col style={{ width: 70 }} /><col style={{ width: 70 }} /><col style={{ width: 72 }} /><col style={{ width: 76 }} />
          </colgroup>
          <thead>
            <tr>
              <th style={{ ...th, textAlign: "left" }}>ปี (พ.ศ.)</th>
              <th style={{ ...th, textAlign: "center" }}>อายุ</th>
              <th style={th}>คาร์บอนสะสม<br />(tCO₂eq)</th>
              <th style={th}>คาร์บอนกักเก็บ<br />(tCO₂eq)</th>
              <th style={th}>เครดิต<br />(tCO₂eq)</th>
              <th style={th}>ค่าใช้จ่าย</th>
              <th style={th}>รายได้</th>
              <th style={th}>สุทธิ</th>
              <th style={th}>สุทธิสะสม</th>
            </tr>
          </thead>
          <tbody>{chunk.map(tableRow)}</tbody>
        </table>
      </>))}
    </div>
  );
}

const safeName = (s: string) => s.replace(/[\\/:*?"<>|\s]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");

/** "ดาวน์โหลดรายงาน PDF": lays the report out off-screen, captures each A4 page and saves them as one PDF. */
export function PlotPdfDownloadButton({ disabled, ...props }: ReportProps & { disabled?: boolean }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onReady = async (pages: HTMLElement[]) => {
    try {
      const [{ toJpeg }, { jsPDF }] = await Promise.all([import("html-to-image"), import("jspdf")]);
      const pdf = new jsPDF({ unit: "mm", format: "a4", orientation: "portrait", compress: true });
      for (let i = 0; i < pages.length; i++) {
        const img = await toJpeg(pages[i], { pixelRatio: 2, quality: 0.92, backgroundColor: "#ffffff", width: PAGE_W, height: PAGE_H });
        if (i > 0) pdf.addPage();
        pdf.addImage(img, "JPEG", 0, 0, 210, 297, undefined, "FAST");
      }
      const date = new Date().toISOString().slice(0, 10);
      pdf.save(`KeptCarbon_${safeName(props.projectName)}_${safeName(props.plotLabel)}_${date}.pdf`);
    } catch (e) {
      console.error("PDF export failed:", e);
      setError("ไม่สามารถสร้างไฟล์ PDF ได้ กรุณาลองใหม่อีกครั้ง");
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="flex flex-col items-center gap-2">
      <button
        type="button"
        onClick={() => { setError(null); setWorking(true); }}
        disabled={disabled || working}
        title={disabled ? "กรุณาประเมินคาร์บอนกักเก็บก่อนดาวน์โหลดรายงาน" : undefined}
        className={`flex h-11 items-center justify-center gap-2 whitespace-nowrap rounded-lg border-0 px-6 text-sm font-semibold transition-colors ${disabled || working ? "cursor-not-allowed bg-muted text-muted-foreground" : "cursor-pointer bg-primary text-primary-foreground shadow-sm hover:bg-primary/90"}`}
      >
        {working
          ? <><Loader2 className="size-4 animate-spin" aria-hidden="true" /> กำลังสร้างไฟล์ PDF...</>
          : <><FileDown className="size-4" aria-hidden="true" /> ดาวน์โหลดข้อมูลคาร์บอนแปลง (PDF)</>}
      </button>
      {error && <div className="text-xs font-medium text-destructive">{error}</div>}
      {working && typeof document !== "undefined" && createPortal(
        // Off-screen but laid out: the map needs a real size and html-to-image a rendered node.
        <div aria-hidden="true" style={{ position: "fixed", left: -20000, top: 0, width: PAGE_W, pointerEvents: "none", zIndex: -1 }}>
          <PlotReport {...props} onReady={onReady} />
        </div>,
        document.body,
      )}
    </div>
  );
}
