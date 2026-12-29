"use client";

import { useEffect, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import { CarbonBarChart, CHART_DEFAULT_BARS, type BarPoint } from "@/app/components/organisms/ParcelResultsPanel/CarbonBarChart";
import type { SavedPlot } from "./types";
import type { SimRowsResult } from "./simulationRequest";
import { addPlotLayers, luLegendItems, plotMapStyle, selectedLuFeatures, PLOT_MAP_ATTRIBUTION, PLOT_MAP_CENTER } from "./PlotMiniMap";
import type { EconomicsScenarioInput } from "./EconomicSimulationPanel";
import { PlotProcessingDetails } from "./PlotProcessingDetails";
import { buildCarbonCreditRows, paginate, REPORT_MAX_AGE } from "./plotReportRows";
import { formatPlotCoordinate } from "./plotLocation";
import {
  CONTENT_W, CREDIT_ROWS_FIRST_PAGE, CREDIT_ROWS_PER_PAGE, INK, MUTED,
  CarbonCreditTable, InfoGrid, PdfDownloadButton, ReportPage, SectionTitle, TverSummarySection,
  safeFileName, useCreatedAt, useReportEconomics, useReportReady, type ReportInfoItem,
} from "./pdfReportKit";

export type { ReportInfoItem } from "./pdfReportKit";

const MAP_H = 440;
const MAP_TIMEOUT_MS = 20_000;
const TITLE = "รายงานคาร์บอนกักเก็บรายแปลง";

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

/** The plot report's pages, laid out off-screen; calls onReady once the map and economics are in. */
function PlotReport({ plot, projectName, plotLabel, info, pts, showAge, baseline, simRows, scenario, onReady }: ReportProps & {
  onReady: (pages: HTMLElement[]) => void;
}) {
  const mapHostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [mapImg, setMapImg] = useState<string | null | undefined>(undefined);
  const { econ, failed } = useReportEconomics(simRows.ok ? simRows.rows : null, scenario);
  const created = useCreatedAt();

  // Runs once: the report only lives for one export.
  useEffect(() => {
    if (!mapHostRef.current) { setMapImg(null); return; }
    const ctrl = new AbortController();
    snapshotMap(mapHostRef.current, plot, ctrl.signal).then((u) => { if (!ctrl.signal.aborted) setMapImg(u); });
    return () => ctrl.abort();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useReportReady(mapImg !== undefined && econ !== undefined, rootRef, onReady);

  const rows = buildCarbonCreditRows(pts, econ?.result.schedule ?? null, showAge);
  const tablePages = paginate(rows, CREDIT_ROWS_FIRST_PAGE, CREDIT_ROWS_PER_PAGE);
  const legend = luLegendItems(selectedLuFeatures(plot));
  const total = 2 + tablePages.length;
  const frame = { title: TITLE, subject: `${projectName} · ${plotLabel}`, total, created };

  const econNote = !simRows.ok
    ? "ข้อมูลการประเมินไม่ครบสำหรับการจำลองความคุ้มค่า จึงแสดงเฉพาะคาร์บอน"
    : failed ? "ไม่สามารถคำนวณความคุ้มค่าโครงการได้ในขณะนี้ จึงแสดงเฉพาะคาร์บอน" : null;

  return (
    <div ref={rootRef} style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      {/* Page 1: ข้อมูลแปลง + แผนที่แปลง */}
      <ReportPage {...frame} n={1}>
        <SectionTitle title="ข้อมูลแปลง" />
        <InfoGrid items={info} />

        <SectionTitle title="แผนที่แปลง" sub={info.find((i) => i.label === "ที่ตั้ง")?.value} />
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
          {formatPlotCoordinate(plot) && (
            <div style={{ position: "absolute", left: 10, bottom: 10, background: "rgba(255,255,255,0.94)", borderRadius: 6, padding: "3px 8px", fontSize: 11, fontWeight: 700, color: INK, fontVariantNumeric: "tabular-nums" }}>
              พิกัด (lat, lon): {formatPlotCoordinate(plot)}
            </div>
          )}
          <div style={{ position: "absolute", right: 0, bottom: 0, background: "rgba(255,255,255,0.8)", fontSize: 9, padding: "1px 6px", color: "#334155" }}>
            {PLOT_MAP_ATTRIBUTION}
          </div>
        </div>
      </ReportPage>

      {/* Page 2: ปริมาณคาร์บอนรวม — the plot page's graph block (chart | ข้อมูลที่ใช้ในการประมวลผล)
          and the T-VER summary tiles of the economics panel. */}
      <ReportPage {...frame} n={2}>
        <SectionTitle title="ปริมาณคาร์บอนรวม" />
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, alignItems: "stretch" }}>
          <div style={{ minWidth: 0 }}>
            <CarbonBarChart pts={pts} isMobile={false} narrowMode showAge={showAge} baseline={baseline} staticSlider initialBars={CHART_DEFAULT_BARS} />
          </div>
          <div style={{ minWidth: 0 }}>
            <PlotProcessingDetails plot={plot} staticMode />
          </div>
        </div>
        <TverSummarySection econ={econ} note={econNote} scenario={scenario} />
      </ReportPage>

      {/* Page 3+: ตารางสรุปคาร์บอนกักเก็บและคาร์บอนเครดิตรายปี */}
      {tablePages.map((chunk, pi) => (
        <ReportPage key={pi} {...frame} n={3 + pi}>
          <CarbonCreditTable rows={chunk} first={pi === 0} econ={econ} showAge={showAge} note={econNote} scenario={scenario}
            rangeText={showAge ? `ตั้งแต่ปีปัจจุบันจนยางอายุ ${REPORT_MAX_AGE} ปี` : "ตั้งแต่ปีปัจจุบันถึงปีสุดท้ายของกราฟ"} />
        </ReportPage>
      ))}
    </div>
  );
}

/** "ดาวน์โหลดข้อมูลคาร์บอนแปลง (PDF)". */
export function PlotPdfDownloadButton({ disabled, ...props }: ReportProps & { disabled?: boolean }) {
  return (
    <PdfDownloadButton
      label="ดาวน์โหลดข้อมูลคาร์บอนแปลง (PDF)"
      fileName={`KeptCarbon_${safeFileName(props.projectName)}_${safeFileName(props.plotLabel)}_${new Date().toISOString().slice(0, 10)}`}
      disabled={disabled}
      disabledTitle="กรุณาประเมินคาร์บอนกักเก็บก่อนดาวน์โหลดรายงาน"
      renderReport={(onReady) => <PlotReport {...props} onReady={onReady} />}
    />
  );
}
