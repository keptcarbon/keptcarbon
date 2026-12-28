"use client";

import { useState } from "react";
import { LayoutGrid } from "lucide-react";
import { ClickTooltip } from "@/components/ui/tooltip";
import { formatArea } from "@/lib/utils";
import type { SavedPlot } from "./types";
import { plotDisplayArea, AREA_LABEL_ASSESSED, AREA_LABEL_PLOT } from "./plotArea";
import { GROWTH_MODEL_OPTIONS, ALLOMETRY_OPTIONS } from "./EditPlotModal";
import plotStyles from "./PlotCard.module.css";

const getSourceText = (source?: string | null, isFromUserFallback?: boolean) => {
  if (!source) return isFromUserFallback ? "" : "(คำนวณจากระบบ)";
  if (source.includes("default")) return "(ค่าเริ่มต้น)";
  if (source.includes("user input") || source.includes("user_input")) return "";
  return "(คำนวณจากระบบ)";
};

// Backend returns codes (e.g. "chapman_richards"); show the same labels as the edit modal, raw code otherwise.
const optionLabel = (options: { label: string; value: string }[], value: string) =>
  options.find(o => o.value === value)?.label || value;

const convertYearNoteToBE = (note: string) => note.replace(/^(\d{4})/, (_, y) => String(parseInt(y) + 543));

/** What the plot's assessment used: planting years, clone, spacing, trees, models — and where each came from. */
export function plotProcessingInfo(plot: SavedPlot) {
  const backendData = plot.backendData || {};
  const form = backendData.form;
  const ep = backendData.ep;

  // What the assessment actually used, not the form: the form can say a year
  // while the stored assessment came from the raster (e.g. the year was cleared,
  // or edited without re-processing) -- labelling that "ผู้ใช้ระบุ" was wrong.
  const epYearSource = ep?.year_of_planting?.source;
  const userEnteredYear = ep?.year_of_planting
    ? typeof ep.year_of_planting.value === "number" && /user/i.test(epYearSource ?? "")
    : !!form?.plantYear;
  const yearParam = ep?.year_of_planting;
  const rawNotes: string[] = yearParam?.notes ?? yearParam?.note ?? [];
  // year_of_planting.note stores every year found in the plot (incl. NA and
  // years > MAX_TREE_AGE that the model drops). It's only a hint for users who
  // don't know their planting year, so show just the top 5 by % share.
  const notePct = (n: string) => parseFloat(n.match(/\(([\d.]+)%\)/)?.[1] ?? "0");
  const yearNotes = [...rawNotes].sort((a, b) => notePct(b) - notePct(a)).slice(0, 5);

  let yearBoxItems: Array<{ label: string; pct: number; yearBE: number }> = [];
  let displayYearBE: number | null = null;

  if (yearParam) {
    if (typeof yearParam.value === "number" && yearParam.value > 0) {
      displayYearBE = yearParam.value + 543;
      yearBoxItems = [{ label: `พ.ศ. ${displayYearBE}`, pct: 0, yearBE: displayYearBE as number }];
    } else if (Array.isArray(yearParam.value) && yearParam.value.length > 0) {
      const parsed = (yearParam.value as string[]).map(s => {
        const yearMatch = s.match(/^(\d{4})/);
        const pctMatch = s.match(/([\d.]+)%/);
        const yearCE = yearMatch ? parseInt(yearMatch[1]) : null;
        const yearBE = yearCE !== null ? yearCE + 543 : null;
        const pct = pctMatch ? parseFloat(pctMatch[1]) : 0;
        return { label: yearBE ? `พ.ศ. ${yearBE}` : s, pct, yearBE };
      }).filter((x): x is { label: string; pct: number; yearBE: number } => x.yearBE !== null);
      parsed.sort((a, b) => b.pct - a.pct);
      yearBoxItems = parsed;
      if (parsed.length > 0) displayYearBE = parsed[0].yearBE;
    }
  }
  if (!displayYearBE && plot.plantYearBE && plot.plantYearBE > 0) displayYearBE = plot.plantYearBE;

  // Shares of the years used are % of the whole plot, so when the system mixes
  // several years they don't add up to 100%: NA pixels and implausibly old
  // years (> MAX_TREE_AGE = 29 in the backend) are excluded from the calculation.
  const usedYearsPctSum = yearBoxItems.reduce((sum, y) => sum + y.pct, 0);
  const showPctSumNote = !userEnteredYear && yearBoxItems.length > 1 && usedYearsPctSum > 0 && usedYearsPctSum < 99.95;

  const displayVariety = ep?.rubber_clone?.value ? String(ep.rubber_clone.value) : (form?.variety || plot.variety || "");
  const displaySpacing = ep?.spacing_system?.value ? String(ep.spacing_system.value).replace(/\s*\([^)]*\)/, "").trim() : (form?.spacing || plot.spacing || "");
  const displayTreeCount: number = (ep?.tree_count && typeof ep.tree_count.value === "number")
    ? ep.tree_count.value
    : (parseInt(form?.treeCount || "0") || plot.trees || 0);

  const varietyDesc = getSourceText(ep?.rubber_clone?.source, !!form?.variety);
  // rubber_clone.value is the clone the model used (region default); the clone the
  // user entered is kept in note (older assessments: "default…" text there, so fall back to the form).
  const cloneNote = typeof ep?.rubber_clone?.note === "string" && !/^default/i.test(ep.rubber_clone.note) ? ep.rubber_clone.note : "";
  const userClone = cloneNote || form?.variety || "";
  const showUserClone = !!userClone && userClone !== displayVariety;
  // Assessments saved before the backend fix always report spacing as "user input";
  // an empty spacing field in the plot's form means the default was applied.
  const spacingDesc = form && !form.spacing ? "(ค่าเริ่มต้น)" : getSourceText(ep?.spacing_system?.source, !!form?.spacing);
  const treeCountDesc = getSourceText(ep?.tree_count?.source, !!form?.treeCount);

  const growthModelValue = ep?.growth_model?.value ? String(ep.growth_model.value) : (form?.growthModel || "");
  const allometryValue = ep?.allometry?.value ? String(ep.allometry.value) : (form?.allometry || "");
  const displayGrowthModel = growthModelValue ? optionLabel(GROWTH_MODEL_OPTIONS, growthModelValue) : "";
  const displayAllometry = allometryValue ? optionLabel(ALLOMETRY_OPTIONS, allometryValue) : "";
  const growthModelDesc = getSourceText(ep?.growth_model?.source, !!form?.growthModel);
  const allometryDesc = getSourceText(ep?.allometry?.source, !!form?.allometry);

  return {
    userEnteredYear, yearNotes, yearBoxItems, displayYearBE, usedYearsPctSum, showPctSumNote,
    displayVariety, varietyDesc, userClone, showUserClone,
    displaySpacing, spacingDesc, displayTreeCount, treeCountDesc,
    displayGrowthModel, growthModelDesc, displayAllometry, allometryDesc,
  };
}

const pctSumText = (sum: number) => <>
  สัดส่วน (%) คิดจากพื้นที่ทั้งแปลง รวมเป็น {sum.toFixed(1)}% เนื่องจากไม่นำพื้นที่ที่ระบุปีปลูกไม่ได้ (NA)
  และพื้นที่ที่มีอายุเกิน 29 ปี (คาดว่าเป็นค่าคลาดเคลื่อนจากภาพถ่าย) มาใช้ในการคำนวณ
  หากทราบปีที่ปลูกจริง แนะนำให้แก้ไขข้อมูลแปลงเพื่อผลการประเมินที่แม่นยำขึ้น
</>;

/**
 * "ข้อมูลที่ใช้ในการประมวลผล" card of the plot page. staticMode (PDF) shows
 * every year without the expand buttons and turns the % tooltip into a footnote.
 */
export function PlotProcessingDetails({ plot, staticMode = false }: { plot: SavedPlot; staticMode?: boolean }) {
  const [expandYears, setExpandYears] = useState(staticMode);
  const [expandNotes, setExpandNotes] = useState(staticMode);
  const displayArea = plotDisplayArea(plot);
  const {
    userEnteredYear, yearNotes, yearBoxItems, displayYearBE, usedYearsPctSum, showPctSumNote,
    displayVariety, varietyDesc, userClone, showUserClone,
    displaySpacing, spacingDesc, displayTreeCount, treeCountDesc,
    displayGrowthModel, growthModelDesc, displayAllometry, allometryDesc,
  } = plotProcessingInfo(plot);

  return (
    <div className={plotStyles.detailsPanel}>
      <div className={plotStyles.detailsCard}>
        {/* Header Section */}
        <div className={plotStyles.detailsHeader}>
          <span className={plotStyles.detailsHeaderLabel}>
            <i className="bi bi-layers-fill" /> ข้อมูลที่ใช้ในการประมวลผล
          </span>
          {displayArea.rai > 0 && (
            <div className={plotStyles.detailsAreaText}>
              <LayoutGrid size={14} color="#1e7a47" aria-hidden="true" style={{ display: "inline-block", verticalAlign: "-2px", marginRight: 6 }} />
              {displayArea.assessed ? AREA_LABEL_ASSESSED : AREA_LABEL_PLOT}: <strong className={plotStyles.strongDark}>{formatArea(displayArea.rai)}</strong> ไร่
            </div>
          )}
        </div>

        {/* Main Year Info (from user or value) */}
        <div className={yearNotes.length > 0 ? plotStyles.yearSectionWithNotes : plotStyles.yearSection}>
          <div className={plotStyles.yearLabel}>
            <i className="bi bi-calendar-event" style={{ color: "#1e7a47", marginRight: 6 }} aria-hidden="true" />
            ปีเริ่มปลูกที่ใช้ในการคำนวณ{" "}
            {userEnteredYear ? (
              <span className={plotStyles.yearLabelHighlight}>
                (1 ปี: ข้อมูลที่ผู้ใช้ระบุ)
              </span>
            ) : yearBoxItems.length > 0 ? (
              <span className={plotStyles.yearLabelHighlight}>
                ({yearBoxItems.length} ปี: ข้อมูลอ้างอิงจากระบบ)
              </span>
            ) : (
              <span className={plotStyles.yearLabelHighlight}>
                (ข้อมูลอ้างอิงจากระบบ)
              </span>
            )}
            {showPctSumNote && !staticMode && (
              <ClickTooltip
                className="max-w-[300px] whitespace-normal py-2 font-medium leading-relaxed"
                content={pctSumText(usedYearsPctSum)}
              >
                <span
                  tabIndex={0}
                  aria-label="ทำไมสัดส่วนรวมไม่ถึง 100%"
                  style={{ marginLeft: 6, color: "#1e7a47", cursor: "pointer", outline: "none" }}
                >
                  <i className="bi bi-info-circle" aria-hidden="true" />
                </span>
              </ClickTooltip>
            )}
          </div>
          <div className={plotStyles.yearBoxRow}>
            {userEnteredYear ? (
              <div className={plotStyles.yearBox}>
                {displayYearBE ? `${displayYearBE}` : "—"}
              </div>
            ) : yearBoxItems.length > 0 ? (
              <>
                {yearBoxItems.slice(0, expandYears ? yearBoxItems.length : 3).map((box, bi) => (
                  <div key={bi} className={plotStyles.yearBox}>
                    {box.label.replace(/พ\.ศ\.\s*/g, '')}{box.pct > 0 ? ` (${box.pct}%)` : ""}
                  </div>
                ))}
                {yearBoxItems.length > 3 && !staticMode && (
                  <button
                    onClick={() => setExpandYears(!expandYears)}
                    className={`${plotStyles.expandBtn} ${plotStyles.expandBtnLg} ${expandYears ? plotStyles.expandBtnOn : plotStyles.expandBtnOff}`}
                    title={expandYears ? "แสดงน้อยลง" : "แสดงทั้งหมด"}
                  >
                    <i className={`bi bi-${expandYears ? "dash" : "plus"} ${plotStyles.expandIconLg}`} />
                  </button>
                )}
              </>
            ) : (
              <div className={plotStyles.emptyText}>—</div>
            )}
          </div>
          {showPctSumNote && staticMode && (
            <div style={{ fontSize: 10, color: "#64748b", marginTop: 6, lineHeight: 1.5 }}>* {pctSumText(usedYearsPctSum)}</div>
          )}
        </div>

        {/* Inner Box for yearNotes (สัดส่วนปีที่ปลูกที่ตรวจพบในแปลง) */}
        {yearNotes.length > 0 && (
          <div className={plotStyles.notesBox}>
            <div className={plotStyles.notesBoxLabel}>
              <i className={`bi bi-pie-chart-fill ${plotStyles.notesBoxIcon}`} /> ปีเริ่มปลูก 5 ปีแรกเรียงตามสัดส่วนที่ตรวจพบในแปลง:
            </div>
            <div className={plotStyles.yearBoxRow}>
              {yearNotes.slice(0, expandNotes ? yearNotes.length : 3).map((note, ni) => {
                const beNote = convertYearNoteToBE(note);
                return (
                  <div key={ni} className={plotStyles.noteBox}>
                    {beNote.replace(/พ\.ศ\.\s*/g, '')}
                  </div>
                );
              })}
              {yearNotes.length > 3 && !staticMode && (
                <button
                  onClick={() => setExpandNotes(!expandNotes)}
                  className={`${plotStyles.expandBtn} ${plotStyles.expandBtnSm} ${expandNotes ? plotStyles.expandBtnOn : plotStyles.expandBtnOff}`}
                  title={expandNotes ? "แสดงน้อยลง" : "แสดงทั้งหมด"}
                >
                  <i className={`bi bi-${expandNotes ? "dash" : "plus"} ${plotStyles.expandIconSm}`} />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Common params: variety, spacing, tree count, growth model, allometry.
            Icons match the field labels in EditPlotModal. */}
        <div className={plotStyles.paramsSection}>
          {displayVariety && <div><i className="bi bi-tags" style={{ color: "#1e7a47", marginRight: 6 }} aria-hidden="true" />พันธุ์ยาง: <strong className={plotStyles.strongDark}>{displayVariety}</strong> {varietyDesc && <span className={plotStyles.paramSource}>{varietyDesc}</span>} {showUserClone && <span className={plotStyles.paramSource}>(ผู้ใช้ระบุ: {userClone})</span>}</div>}
          {displaySpacing && <div><i className="bi bi-arrows-fullscreen" style={{ color: "#1e7a47", marginRight: 6 }} aria-hidden="true" />ระยะปลูก: <strong className={plotStyles.strongDark}>{displaySpacing}</strong> {spacingDesc && <span className={plotStyles.paramSource}>{spacingDesc}</span>}</div>}
          {displayTreeCount > 0 && <div><i className="bi bi-tree-fill" style={{ color: "#1e7a47", marginRight: 6 }} aria-hidden="true" />จำนวนต้น: <strong className={plotStyles.strongDark}>{displayTreeCount.toLocaleString("th-TH")}</strong> ต้น {treeCountDesc && <span className={plotStyles.paramSource}>{treeCountDesc}</span>}</div>}
          {displayGrowthModel && <div><i className="bi bi-graph-up" style={{ color: "#1e7a47", marginRight: 6 }} aria-hidden="true" />Growth Model: <strong className={plotStyles.strongDark}>{displayGrowthModel}</strong> {growthModelDesc && <span className={plotStyles.paramSource}>{growthModelDesc}</span>}</div>}
          {displayAllometry && <div><i className="bi bi-superscript" style={{ color: "#1e7a47", marginRight: 6 }} aria-hidden="true" />สมการ Allometry: <strong className={plotStyles.strongDark}>{displayAllometry}</strong> {allometryDesc && <span className={plotStyles.paramSource}>{allometryDesc}</span>}</div>}
        </div>
      </div>
    </div>
  );
}
