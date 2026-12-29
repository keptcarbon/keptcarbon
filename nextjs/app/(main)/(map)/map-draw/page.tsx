"use client";

import { useCallback, useEffect, useMemo, useRef, useState, Suspense } from "react";
import maplibregl, { type Map as MLMap } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import JSZip from "jszip";
import { useAuth } from "@/lib/auth-context";
import {
  emptyFC,
  isMobile,
  polygonAreaM2,
  type LngLat,
  validateAndFixGeoJSON,
  detectUtmFromPrj,
  detectUtmZoneAuto,
  sanitizePolygonForApi,
  generatePolygonId,
  MAP_DRAW_ANIMATION_DURATION,
} from "@/lib/map-utils";
import { getPlotsInfo, getPlotsLocate } from "@/lib/carbon-api";
import { ParcelResultsPanel } from "@/app/components/organisms";
import { DrawVertexTable, type DrawVertex } from "@/app/components/molecules";
import type { PlotFormData } from "@/app/components/organisms/ParcelResultsPanel/utils";
import { useSearchParams, useRouter } from "next/navigation";
import {
  type Tab,
  zoomToGeoJSONFeatures,
  zoomToThailand,
  AMPHOE_DATA,
  utmToLatLng,
  cursorAddNode,
  findSelfIntersection,
  findGeometrySelfIntersection,
  countApiRingPoints,
  SNAP_PX,
} from "./utils";
import { useMapInit } from "./useMapInit";

/** GET /api/service-provinces row: a province with a tbl_region_config row. */
type ServiceProvince = { pCode: string; provinceTh: string; regionTh: string; luVersion?: number | null };
import { useBoundarySelection } from "./useBoundarySelection";
import { useLocationTour, boundsToPolygon } from "./useLocationTour";
import { NodeWarningPopup } from "./components/NodeWarningPopup";
import { AreaErrorPopup } from "./components/AreaErrorPopup";
import { ErrorPopup } from "./components/ErrorPopup";
import { StepWarningPopup } from "./components/StepWarningPopup";
import { GuestLimitPopup } from "./components/GuestLimitPopup";
import { PlotLimitPopup } from "./components/PlotLimitPopup";
import { ProjectLimitPopup } from "./components/ProjectLimitPopup";
import { ClaimSuccessPopup } from "./components/ClaimSuccessPopup";
import { setPostAuthRedirect } from "@/lib/post-auth-redirect";
import { formatArea } from "@/lib/utils";

/** Guest plot cap used only until GET /api/quota answers (tbl_role_quota is the real source). */
const GUEST_PLOT_LIMIT_FALLBACK = 5;

/** GET /api/quota response. Limits null = unlimited. */
type QuotaInfo = {
  role: string;
  allowed: boolean;
  maxProjects: number | null;
  maxPlotsPerProject: number | null;
  projectCount: number;
};

/** sessionStorage key holding a guest's drawn plots across the auth flow. */
const MAP_DRAW_RESUME_KEY = "mapDrawResume";

/** Clicks closer than this (screen px) to the previous drawn point are ignored. */
const MIN_NODE_GAP_PX = 6;
// A stashed snapshot older than this is treated as an abandoned auth flow, so
// its "skip the default province auto-select" flag no longer applies. OAuth
// redirects return in seconds; this only guards against never-consumed keys.
const MAP_DRAW_RESUME_TTL_MS = 5 * 60 * 1000;

function MapDrawContent() {
  const { user, openLogin, openRegister, modal } = useAuth();

  const [locationMethod, setLocationMethod] = useState<"area" | "coord">("area");
  const [coordMode, setCoordMode] = useState<"latlng" | "utm">("latlng");
  const [coordLat, setCoordLat] = useState("");
  const [coordLng, setCoordLng] = useState("");
  // Single "lat, lng" box in the map's ค้นหาจากพิกัด card
  const [coordLatLngText, setCoordLatLngText] = useState("");
  const [coordUtmZone, setCoordUtmZone] = useState<47 | 48>(47);
  const [coordE, setCoordE] = useState("");
  const [coordN, setCoordN] = useState("");
  const [navSearching, setNavSearching] = useState(false);
  const [navError, setNavError] = useState<string | null>(null);
  const navMarkerRef = useRef<maplibregl.Marker | null>(null);
  const boundaryAnimRef = useRef<number>(0);

  useEffect(() => {
    document.body.classList.add("map-draw-active");
    return () => document.body.classList.remove("map-draw-active");
  }, []);

  // Map refs / state
  const mapContainerRef = useRef<HTMLDivElement>(null);
  // Lat/lon readout that follows the crosshair cursor while drawing.
  // Updated imperatively in the mousemove handler to avoid re-renders.
  const cursorCoordRef = useRef<HTMLDivElement>(null);
  /** Show "lat, lon" (4 dp) for `coord` ([lng, lat]) next to the mouse pointer. */
  const showCoordTip = (coord: GeoJSON.Position, ev: MouseEvent) => {
    const tip = cursorCoordRef.current;
    if (!tip) return;
    tip.textContent = `${coord[1].toFixed(4)}, ${coord[0].toFixed(4)}`;
    tip.style.left = `${ev.clientX + 14}px`;
    tip.style.top = `${ev.clientY + 14}px`;
    tip.style.display = "block";
  };
  const hideCoordTip = () => {
    if (cursorCoordRef.current) cursorCoordRef.current.style.display = "none";
  };
  const mapRef = useRef<MLMap | null>(null);
  const mapLoadedRef = useRef(false);
  // While a guest snapshot is being restored we re-apply the saved region/province
  // so step 1 shows them again — but their boundary layers must NOT hijack the
  // camera away from the zoom-to-restored-plots fit. Held true only for that
  // restore window; cleared once the user touches a selector.
  const suppressBoundaryZoomRef = useRef(false);
  const searchAbortRef = useRef<AbortController | null>(null);
  const refPlotsLoadedRef = useRef(false);

  const searchParams = useSearchParams();
  const router = useRouter();

  // Read the query only from useSearchParams. Don't fall back to
  // window.location.search: after router.replace() the new searchParams render
  // runs before Next commits the history update, so window.location still holds
  // the old ?plotId= and the stale value would get memoized.
  const projNameParam = useMemo(() => searchParams?.get("project") || "", [searchParams]);

  const isEditingPlotParam = useMemo(() => !!searchParams?.get("plotId"), [searchParams]);

  const handleExitProject = useCallback(() => {
    window.location.href = "/map-draw";
  }, []);

  // Draw state
  const [drawing, setDrawing] = useState(false);
  useEffect(() => {
    if (!drawing && cursorCoordRef.current) cursorCoordRef.current.style.display = "none";
  }, [drawing]);
  const drawingRef = useRef(false);
  const vertsRef = useRef<LngLat[]>([]);
  const [vertCount, setVertCount] = useState(0);
  // A copy of vertsRef for the node table; synced once per frame (drags move nodes on every mousemove).
  const [drawVerts, setDrawVerts] = useState<LngLat[]>([]);
  const drawVertsRafRef = useRef<number | null>(null);
  const syncDrawVerts = useCallback(() => {
    if (drawVertsRafRef.current != null) return;
    drawVertsRafRef.current = requestAnimationFrame(() => {
      drawVertsRafRef.current = null;
      setDrawVerts([...vertsRef.current]);
    });
  }, []);
  const finalGJRef = useRef<GeoJSON.Feature | null>(null);
  const [drawDone, setDrawDone] = useState(false);
  const [drawPreview, setDrawPreview] = useState("—");

  // Tab + UI
  const [tab, setTab] = useState<Tab>("draw");
  const [basemapOpen, setBasemapOpen] = useState(false);
  const [areaPickerOpen, setAreaPickerOpen] = useState(false);
  const [coordPickerOpen, setCoordPickerOpen] = useState(false);
  const [basemap, setBasemap] = useState<"hybrid" | "sat" | "groad" | "gterrain" | "street" | "topo">("hybrid");
  const [status, setStatus] = useState("🇹🇭 แผนที่ประเทศไทย — เลือกภาค จังหวัด อำเภอ หรือตำบล แล้วกด \"เริ่มวาดแปลง\"");
  const [mapLoaded, setMapLoaded] = useState(false);

  const {
    selectedRegion, setSelectedRegion,
    selectedProvince, setSelectedProvince,
    selectedAmphoe, setSelectedAmphoe,
    selectedTambon, setSelectedTambon,
    amphoesFromDb,
    tambonsFromDb,
    tambonsLoading,
  } = useBoundarySelection({ mapRef, mapLoadedRef, mapLoaded, suppressAutoZoomRef: suppressBoundaryZoomRef });

  // Staged zoom (province → district → plot/point) for the
  // my-plots deep links and lat/long search.
  const { startTour, playTour, cancelTour } = useLocationTour({
    mapRef,
    suppressAutoZoomRef: suppressBoundaryZoomRef,
    selection: { province: selectedProvince, amphoe: selectedAmphoe, tambon: selectedTambon },
    setSelectedRegion,
    setSelectedProvince,
    setSelectedAmphoe,
    setSelectedTambon,
  });

  // A manual pick from the เลือกพื้นที่ dropdowns: stop any running location tour and
  // re-enable the boundary fit-to-bounds zoom (a tour, coordinate search or guest
  // restore leaves it suppressed), so every level zooms to the chosen area.
  const beginAreaPick = useCallback(() => {
    cancelTour();
    suppressBoundaryZoomRef.current = false;
  }, [cancelTour]);

  // SHP state
  const [shpFile, setShpFile] = useState<File | null>(null);
  const [shpStatus, setShpStatus] = useState<{ msg: string; ok?: boolean } | null>(null);

  // Parcel DB search state (auto-runs ST_Intersects after geometry is set)
  const [hasGeom, setHasGeom] = useState(false);
  const [searchRunning, setSearchRunning] = useState(false);
  const [searchCount, setSearchCount] = useState<number | null>(null);
  const [searchErr, setSearchErr] = useState<string | null>(null);
  const [errorPopup, setErrorPopup] = useState<{ title: string; desc: string; } | null>(null);
  /** Popup for a polygon whose edges cross / touch (checked before anything is sent to the backend). */
  const showSelfIntersectionPopup = (at: GeoJSON.Position | null, action: "draw" | "edit" | "delete-node") => {
    const where = at ? ` ที่พิกัด ${at[1].toFixed(4)}, ${at[0].toFixed(4)}` : "";
    const desc =
      action === "draw"
        ? `เส้นขอบของแปลงตัดกันหรือแตะกันเอง${where}\nกรุณาลากจุดให้เส้นขอบไม่ไขว้กัน แล้วปิดแปลงอีกครั้ง (คลิกขวา หรือ Double-click)`
        : action === "edit"
          ? `การแก้ไขนี้ทำให้เส้นขอบของแปลงตัดกันหรือแตะกันเอง${where}\nระบบคืนรูปแปลงเป็นแบบเดิมแล้ว`
          : `การลบจุดนี้จะทำให้เส้นขอบของแปลงตัดกันหรือแตะกันเอง${where}\nระบบจึงไม่ลบจุดนี้`;
    setErrorPopup({ title: "รูปแปลงมีเส้นขอบตัดกันเอง", desc });
  };
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [rawPlantationInfo, setRawPlantationInfo] = useState<any[]>([]);
  const [parcelFeatures, setParcelFeatures] = useState<GeoJSON.Feature[]>([]);
  const [dragOver, setDragOver] = useState(false);

  // Search
  const [searchValue, setSearchValue] = useState("");
  const [searchResults, setSearchResults] = useState<{ display_name: string; lon: string; lat: string }[] | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);

  // Toast
  const [toast, setToast] = useState<string | null>(null);
  const toastTimeRef = useRef<number>(0);

  // Minimum-points warning popup
  const [nodeWarningPopup, setNodeWarningPopup] = useState(false);

  // Auto-dismiss success toast after 2.5 s
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2500);
    return () => clearTimeout(t);
  }, [toast]);

  // Stepper state
  const [currentStep, setCurrentStep] = useState<1 | 2 | 3>(1);

  // Panel toggle state
  const [isPanelOpen, setIsPanelOpen] = useState(false);
  // Mobile bottom-sheet: expanded = panel covers full height over the map
  const [panelExpanded, setPanelExpanded] = useState(false);
  const [dragMapH, setDragMapH] = useState<number | null>(null); // live map-side height (px) while dragging
  const shellRef = useRef<HTMLDivElement>(null);
  const mapSideRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const dragStartYRef = useRef(0);
  const mapHStartRef = useRef(0);
  const shellHRef = useRef(0);
  const dragMapHRef = useRef(0);
  const [showWelcomeHint, setShowWelcomeHint] = useState(false);
  useEffect(() => {
    if (!localStorage.getItem("mapDrawWelcomeHintSeen")) setShowWelcomeHint(true);
  }, []);
  const dismissWelcomeHint = () => {
    setShowWelcomeHint(false);
    localStorage.setItem("mapDrawWelcomeHintSeen", "1");
  };

  // Collapse the bottom-sheet whenever the panel is closed so it reopens at normal height
  useEffect(() => {
    if (!isPanelOpen) setPanelExpanded(false);
  }, [isPanelOpen]);

  // ── Mobile bottom-sheet drag (pointer-follow, works with mouse + touch) ──
  const onSheetPointerDown = (e: React.PointerEvent) => {
    const shellH = shellRef.current?.getBoundingClientRect().height ?? window.innerHeight;
    const mapH = mapSideRef.current?.getBoundingClientRect().height ?? shellH * 0.42;
    dragStartYRef.current = e.clientY;
    mapHStartRef.current = mapH;
    shellHRef.current = shellH;
    dragMapHRef.current = mapH;
    draggingRef.current = true;
    setDragMapH(mapH);
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* noop */ }
  };
  const onSheetPointerMove = (e: React.PointerEvent) => {
    if (!draggingRef.current) return;
    const delta = e.clientY - dragStartYRef.current;
    // map-side height follows the finger: drag up → smaller map → bigger panel
    const o = Math.max(0, Math.min(shellHRef.current, mapHStartRef.current + delta));
    dragMapHRef.current = o;
    setDragMapH(o);
  };
  const onSheetPointerUp = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const o = dragMapHRef.current;
    const mapStart = mapHStartRef.current;
    const shellH = shellHRef.current;
    const upThreshold = mapStart * 0.5;                          // dragged up past half → full height
    const downThreshold = mapStart + (shellH - mapStart) * 0.5;  // dragged down past half → close
    setDragMapH(null);
    if (o <= upThreshold) {
      setPanelExpanded(true);
    } else if (o >= downThreshold) {
      setPanelExpanded(false);
      setIsPanelOpen(false);
    } else {
      setPanelExpanded(false);
    }
  };

  // Served provinces (GET /api/service-provinces = tbl_region_config) -- the
  // only ภาค / จังหวัด the เลือกพื้นที่ dropdowns offer. null = still loading.
  const [serviceProvinces, setServiceProvinces] = useState<ServiceProvince[] | null>(null);
  const serviceProvincesRef = useRef<ServiceProvince[] | null>(null);
  const serviceRegions = useMemo(
    () => Array.from(new Set((serviceProvinces ?? []).map((p) => p.regionTh))),
    [serviceProvinces]
  );
  // p_code -> active LU dataset year (B.E.), for saved plots' LU heading.
  const luVersionByProvince = useMemo(() => {
    const m: Record<string, number> = {};
    (serviceProvinces ?? []).forEach((p) => { if (p.luVersion) m[p.pCode] = p.luVersion; });
    return m;
  }, [serviceProvinces]);

  // Default area selection (the first served province, e.g. Eastern region →
  // Rayong), staggered so the map zooms to the region first and then the
  // province. Used on first load and again when the user starts a new area
  // from step 2. Requested before the province list has loaded -> deferred.
  const defaultAreaTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const defaultAreaPendingRef = useRef(false);
  const clearDefaultAreaTimers = useCallback(() => {
    defaultAreaTimersRef.current.forEach(clearTimeout);
    defaultAreaTimersRef.current = [];
  }, []);
  const selectDefaultArea = useCallback(() => {
    clearDefaultAreaTimers();
    const list = serviceProvincesRef.current;
    if (list === null) {
      defaultAreaPendingRef.current = true;
      return;
    }
    defaultAreaPendingRef.current = false;
    const first = list[0];
    if (!first) return;
    defaultAreaTimersRef.current = [
      setTimeout(() => setSelectedRegion(first.regionTh), 250),
      setTimeout(() => setSelectedProvince(first.provinceTh), 250 + MAP_DRAW_ANIMATION_DURATION + 250),
    ];
  }, [clearDefaultAreaTimers, setSelectedRegion, setSelectedProvince]);
  useEffect(() => clearDefaultAreaTimers, [clearDefaultAreaTimers]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/service-provinces/")
      .then((res) => (res.ok ? res.json() : Promise.reject(res)))
      .then((data) => data.provinces ?? [])
      .catch(() => [])
      .then((list: ServiceProvince[]) => {
        if (cancelled) return;
        serviceProvincesRef.current = list;
        setServiceProvinces(list);
        if (defaultAreaPendingRef.current) selectDefaultArea();
      });
    return () => { cancelled = true; };
  }, [selectDefaultArea]);

  useEffect(() => {
    if (projNameParam || isEditingPlotParam) return;
    // Returning from the guest-limit auth flow: the restore effect will zoom
    // to the stashed plots — skip the default province auto-select, whose
    // delayed boundary zoom (default province) would override that fit.
    //
    // Only skip for a *fresh* stash. A real OAuth round-trip lands back here in
    // seconds; if the guest tapped login/register but then abandoned auth, the
    // key is never consumed (the restore effect needs a logged-in user) and
    // would otherwise disable the default province auto-select for the
    // rest of the tab session. Treat a stale key as abandoned: clear it and
    // fall through to the default.
    try {
      const raw = sessionStorage.getItem(MAP_DRAW_RESUME_KEY);
      if (raw) {
        let ts = 0;
        try { ts = JSON.parse(raw)?.ts ?? 0; } catch { /* legacy/no ts — treat as stale */ }
        if (ts && Date.now() - ts < MAP_DRAW_RESUME_TTL_MS) return;
        sessionStorage.removeItem(MAP_DRAW_RESUME_KEY);
      }
    } catch { /* storage unavailable — fall through to default */ }
    selectDefaultArea();
    return clearDefaultAreaTimers;
  }, []);

  // Area Validation State
  const [areaError, setAreaError] = useState<{ rai: number; sqm: number; tooSmall?: boolean } | null>(null);

  // Drawn boundary geometry (set when search is confirmed)
  const [drawnGeometry, setDrawnGeometry] = useState<GeoJSON.Geometry | null>(null);
  const [selectedPlotIndex, setSelectedPlotIndex] = useState<number | "total">("total");
  const [projectType, setProjectType] = useState<"replanting" | "existing" | null>(null);
  const [projectName, setProjectName] = useState(projNameParam || "");
  const [stepWarningPopup, setStepWarningPopup] = useState<boolean>(false);
  const [guestLimitPopup, setGuestLimitPopup] = useState<false | "plots" | "projects">(false);
  const [plotLimitPopup, setPlotLimitPopup] = useState<boolean>(false);
  const [projectLimitPopup, setProjectLimitPopup] = useState<boolean>(false);
  const [claimSuccessPopup, setClaimSuccessPopup] = useState<boolean>(false);
  const [plotsSaved, setPlotsSaved] = useState(false);
  // Tracks the currently active DB project for this drawing session (set once
  // the guest's first assessment/save writes a row), so it can be soft-deleted
  // if the guest discards it by starting a new area.
  const [activeDbProjectId, setActiveDbProjectId] = useState<number | null>(null);
  const [activeGuestKey, setActiveGuestKey] = useState<string | null>(null);
  const [resetProjectToken, setResetProjectToken] = useState(0);

  const [hiddenProjectPlots, setHiddenProjectPlots] = useState<GeoJSON.Feature[]>([]);
  // Bumped when an existing project's plots are loaded for "add plot" so the
  // panel shows every plot card collapsed.
  const [collapsePlotsToken, setCollapsePlotsToken] = useState(0);
  const [existingProjectPlots, setExistingProjectPlots] = useState<any[]>([]);
  const [editingPlotId, setEditingPlotId] = useState<string | null>(null);
  const [autoProcessTrigger, setAutoProcessTrigger] = useState(0);

  // Duplicate-name detection now lives entirely in step 2 (ParcelResultsPanel),
  // which validates against the user's saved plots when processing/saving.

  const handleStepClick = (n: number) => {
    if (n === currentStep) return;

    if (n === 1) {
      if (drawnParcels.length > 0) {
        setStepWarningPopup(true);
      } else {
        setCurrentStep(1);
      }
    } else if (n === 2) {
      if (currentStep === 3) {
        setCurrentStep(2);
      } else if (currentStep === 1) {
        // Name is collected in step 2, so a drawn plot is enough to advance.
        if (drawnParcels.length > 0) {
          setCurrentStep(2);
        }
      }
    } else if (n === 3) {
      // Step 3 can only be reached via processing button in Step 2.
    }
  };

  const handleConfirmStep1 = () => {
    setStepWarningPopup(false);
    // Guest discarding a drawn/assessed area to start over → soft-delete the
    // project row already written to the DB so it doesn't linger as "active".
    if (!user && activeDbProjectId) {
      const guestParam = activeGuestKey
        ? `?guest_user_id=${encodeURIComponent(activeGuestKey)}`
        : "";
      fetch(`/api/plots/${activeDbProjectId}${guestParam}`, { method: "DELETE" }).catch(console.error);
    }
    setActiveDbProjectId(null);
    setActiveGuestKey(null);
    setResetProjectToken(t => t + 1);
    resetProjectHome();
    cancelTour();
    setExistingProjectPlots([]);
    setHiddenProjectPlots([]);
    setEditingPlotId(null);
    refPlotsLoadedRef.current = false;
    clearDraw();
    setCurrentStep(1);
    setProjectName("");
    // Arrived via a deep-link (?project=…&action=calc&plotId=…, e.g. "แก้ไขขอบเขต"
    // from my-plots): drop it, otherwise isEditingPlotParam stays true and keeps
    // "เริ่มวาดแปลง" disabled for the new area.
    if (searchParams?.get("project") || searchParams?.get("action") || searchParams?.get("plotId")) {
      router.replace("/map-draw");
    }
    // Start over like a fresh page load: clear the area selection (the map was
    // parked on the previous plot, and an unchanged province wouldn't re-zoom),
    // then replay the default province selection.
    suppressBoundaryZoomRef.current = false;
    setSelectedTambon("");
    setSelectedAmphoe("");
    setSelectedProvince("");
    setSelectedRegion("");
    selectDefaultArea();
  };

  // Multi-parcel support
  const [drawnParcels, setDrawnParcels] = useState<GeoJSON.Feature[]>([]);

  // ===== QUOTA (tbl_role_quota via GET /api/quota) =====
  // The server enforces every limit on save (lib/quota.ts); these checks only
  // stop the user before they draw work that couldn't be saved.
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  // Guest key whose claim was refused for lack of a project slot -- retried
  // once the user deletes a project in ProjectLimitPopup.
  const pendingClaimKeyRef = useRef<string | null>(null);

  const fetchQuota = useCallback(async (): Promise<QuotaInfo | null> => {
    let guestId: string | null = null;
    if (!user) {
      try { guestId = localStorage.getItem("guest_user_id"); } catch { /* unavailable */ }
    }
    try {
      const res = await fetch(
        guestId ? `/api/quota?guest_user_id=${encodeURIComponent(guestId)}` : "/api/quota",
        { cache: "no-store" }
      );
      if (!res.ok) return null;
      const q: QuotaInfo = await res.json();
      setQuota(q);
      return q;
    } catch {
      return null;
    }
  }, [user]);

  useEffect(() => { void fetchQuota(); }, [fetchQuota]);

  // Until /api/quota answers, guests keep the old cap; users are left to the server.
  const plotLimit: number | null = quota ? quota.maxPlotsPerProject : (user ? null : GUEST_PLOT_LIMIT_FALLBACK);

  /** Shows the right popup and returns true when a project of `count` plots is over the plot limit. */
  const blockPlotCount = (count: number): boolean => {
    if (plotLimit === null || count <= plotLimit) return false;
    if (user) setPlotLimitPopup(true); else setGuestLimitPopup("plots");
    return true;
  };

  /**
   * When this drawing would start a NEW project (nothing drawn or loaded
   * yet), re-reads the quota and returns true (with the right popup) if the
   * caller already holds their maximum number of projects. Re-read rather
   * than cached: a guest's "start over" soft-deletes their project moments
   * before.
   */
  const blockNewProject = async (retry?: () => void): Promise<boolean> => {
    const isNewProject =
      !searchParams?.get("project") && !activeDbProjectId &&
      drawnParcels.length === 0 && hiddenProjectPlots.length === 0;
    if (!isNewProject) return false;
    const q = await fetchQuota();
    if (!q || q.maxProjects === null || q.projectCount < q.maxProjects) return false;
    guestStartOverRetryRef.current = retry ?? null;
    if (user) setProjectLimitPopup(true); else setGuestLimitPopup("projects");
    return true;
  };

  // What blockNewProject blocked, re-run once a guest discards their old
  // project via GuestLimitPopup's "start over" (null = nothing to resume).
  const guestStartOverRetryRef = useRef<(() => void) | null>(null);

  /**
   * GuestLimitPopup "start over": soft-deletes every active project of this
   * browser's guest_user_id (DELETE /api/plots), which is otherwise stuck --
   * the key survives in localStorage across visits, and guests have no
   * my-plots to delete the old project from.
   */
  const handleGuestStartOver = async () => {
    let guestId: string | null = null;
    try { guestId = localStorage.getItem("guest_user_id"); } catch { /* unavailable */ }
    if (guestId) {
      try {
        const res = await fetch(`/api/plots?guest_user_id=${encodeURIComponent(guestId)}`, { method: "DELETE" });
        if (!res.ok) return;
      } catch {
        return;
      }
    }
    await fetchQuota();
    setGuestLimitPopup(false);
    const retry = guestStartOverRetryRef.current;
    guestStartOverRetryRef.current = null;
    retry?.();
  };

  /** A save/claim came back 403 from lib/quota.ts -- show what blocked it. */
  const handleQuotaError = (code: string) => {
    void fetchQuota();
    if (code === "project_limit") {
      if (user) setProjectLimitPopup(true); else setGuestLimitPopup("projects");
    } else if (code === "plot_limit") {
      if (user) setPlotLimitPopup(true); else setGuestLimitPopup("plots");
    }
  };
  const drawnParcelsRef = useRef<GeoJSON.Feature[]>([]);
  // Mirrors ParcelResultsPanel's plotForms (plantStatus/"ปลูกมาแล้ว" etc.) — that
  // state lives entirely in the child and never writes back into drawnParcels,
  // so we track it here to fold into the guest-session snapshot on auth redirect.
  const plotFormsRef = useRef<PlotFormData[]>([]);

  const findSnapTarget = useCallback((
    screenPt: { x: number; y: number },
    excludePIdx: number
  ): [number, number] | null => {
    const map = mapRef.current;
    if (!map) return null;
    let bestDist = SNAP_PX;
    let snapCoord: [number, number] | null = null;
    drawnParcelsRef.current.forEach((parcel, pIdx) => {
      if (excludePIdx !== -1 && pIdx === excludePIdx) return;
      if (parcel.geometry.type !== "Polygon") return;
      const coords = parcel.geometry.coordinates[0];
      for (let i = 0; i < coords.length - 1; i++) {
        const sp = map.project(coords[i] as [number, number]);
        const d = Math.hypot(screenPt.x - sp.x, screenPt.y - sp.y);
        if (d < bestDist) { bestDist = d; snapCoord = coords[i] as [number, number]; }
      }
    });
    return snapCoord;
  }, []);

  const setSnapIndicator = useCallback((coord: [number, number] | null) => {
    const map = mapRef.current;
    if (!map) return;
    const src = map.getSource("snap-indicator") as maplibregl.GeoJSONSource | undefined;
    if (!src) return;
    src.setData(coord
      ? { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "Point", coordinates: coord }, properties: {} }] }
      : { type: "FeatureCollection", features: [] });
  }, []);

  const getVertFeatures = useCallback((parcels: GeoJSON.Feature[]) => {
    const vertFeatures: GeoJSON.Feature[] = [];
    parcels.forEach((p, pIdx) => {
      if (p.geometry.type === "Polygon") {
        const coords = p.geometry.coordinates[0];
        coords.slice(0, -1).forEach((c, vIdx) => {
          // Real node
          vertFeatures.push({
            type: "Feature",
            id: pIdx * 1000 + vIdx * 2,
            geometry: { type: "Point", coordinates: c as [number, number] },
            properties: { pIdx, vIdx, isMid: false }
          });
          // Midpoint node (ghost)
          const nextC = coords[vIdx + 1];
          if (nextC) {
            vertFeatures.push({
              type: "Feature",
              id: pIdx * 1000 + vIdx * 2 + 1,
              geometry: { type: "Point", coordinates: [(c[0] + nextC[0]) / 2, (c[1] + nextC[1]) / 2] },
              properties: { pIdx, vIdx, isMid: true }
            });
          }
        });
      }
    });
    return vertFeatures;
  }, []);

  useEffect(() => {
    drawnParcelsRef.current = drawnParcels;
    const map = mapRef.current;
    if (map && mapLoadedRef.current) {
      // Sync plot layer (fills and outlines)
      const plotSrc = map.getSource("plot") as maplibregl.GeoJSONSource | undefined;
      if (plotSrc) {
        plotSrc.setData({
          type: "FeatureCollection",
          features: drawnParcels,
        });
      }

      // Sync plot vertices (nodes)
      const src = map.getSource("plot-verts") as maplibregl.GeoJSONSource | undefined;
      if (src) {
        src.setData({ type: "FeatureCollection", features: getVertFeatures(drawnParcels) });
      }
    }
  }, [drawnParcels, getVertFeatures]);

  // Preserve the guest's drawn plots across the auth flow. The plots only live
  // in React state, and OAuth logins do a full-page redirect that wipes it —
  // so stash them in sessionStorage (survives same-tab redirects) and mark
  // where to return with a post-auth redirect.
  const stashGuestDrawSnapshot = () => {
    try {
      // Fold in plotForms (plantStatus/"ปลูกมาแล้ว" etc.) using the same
      // backendData.form / plantStatus shape ParcelResultsPanel already
      // restores plots from when reloading a previously-saved project — so no
      // changes are needed on the restore side.
      const parcelsWithForms = drawnParcels.map((feat, i) => {
        const form = plotFormsRef.current[i];
        if (!form) return feat;
        return {
          ...feat,
          properties: {
            ...(feat.properties as any),
            plantStatus: form.plantStatus,
            backendData: { ...((feat.properties as any)?.backendData), form },
          },
        };
      });
      sessionStorage.setItem(MAP_DRAW_RESUME_KEY, JSON.stringify({
        ts: Date.now(),
        parcels: parcelsWithForms,
        // Land-use polygons from plantation-info (A302 etc.) — shown in the
        // panel as luFeatures; without them the restore says "ไม่พบข้อมูล" (No data found)
        luFeatures: parcelFeatures,
        // Per-parcel plantation-info the post-login auto-save needs (mainly
        // province_code, which isn't on the luFeatures above). Geometry is
        // dropped — it's already in parcels/luFeatures — to stay well under the
        // sessionStorage quota.
        rawPlantationInfo: (Array.isArray(rawPlantationInfo) ? rawPlantationInfo : []).map((r: any) => ({
          polygon_id: r?.polygon_id,
          province_code: r?.province_code,
          area_m2: r?.area_m2,
          total_area_m2: r?.total_area_m2,
          status: r?.status,
        })),
        // The guest's region/province/district/subdistrict picks. The OAuth redirect reloads the
        // page and wipes this React state, so without stashing it the dropdowns
        // come back empty when the user steps back to step 1 after logging in.
        region: selectedRegion,
        province: selectedProvince,
        amphoe: selectedAmphoe,
        tambon: selectedTambon,
      }));
    } catch { /* storage unavailable — plots are lost, but auth still works */ }
    setPostAuthRedirect("/map-draw");
  };

  // GuestLimitPopup's onLogin/onRegister call stashGuestDrawSnapshot()
  // directly, but that's only reachable at the >GUEST_PLOT_LIMIT wall. A
  // guest under the limit who opens the header's plain "เข้าสู่ระบบ"/
  // "สมัครสมาชิก" button (openLogin/openRegister with no stash) had their
  // plots silently dropped by the OAuth full-page redirect — this modal-open
  // watcher stashes for that case too, so ANY login/register while plots are
  // drawn on this page is covered, not just the limit-triggered one.
  useEffect(() => {
    if (!user && (modal === "login" || modal === "register") && drawnParcels.length > 0) {
      stashGuestDrawSnapshot();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modal]);

  // Reconcile a guest's work into the account, once, after login on this page.
  //  - Path A (guest clicked "ประมวลผล" before logging in → a guest_uuid
  //    project row is already in the DB, flagged by localStorage guest_user_id):
  //    flip it to this account IN PLACE via /api/plots/claim (no clone, no
  //    soft-delete), then load it fresh via ?project= — no forced re-assess.
  //  - Path B (guest only drew, never assessed → nothing in the DB, just the
  //    sessionStorage snapshot): restore the plots into step 2 and auto-save
  //    them as a real user-owned project so they survive leaving the page.
  // auth-context skips its own claim while we're on /map-draw, so this is the
  // sole reconcile here.
  const reconcileRanRef = useRef(false);

  // Path A's claim. A 403 project_limit (no free project slot in the account)
  // leaves the guest rows and guest_user_id as they are and opens
  // ProjectLimitPopup; deleting a project there retries this claim.
  const claimGuestDraft = async (guestKey: string) => {
    try {
      const res = await fetch("/api/plots/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ guestKey }),
      });
      if (res.ok) {
        pendingClaimKeyRef.current = null;
        // Claimed — drop the key so auth-context doesn't re-claim off-page.
        try { localStorage.removeItem("guest_user_id"); } catch { /* unavailable */ }
        void fetchQuota();
        const d = await res.json();
        const name: string | undefined = d.projects?.[0]?.projectName;
        if (name) {
          setProjectName(name);
          setClaimSuccessPopup(true);
          router.replace(`/map-draw?project=${encodeURIComponent(name)}`);
        }
      } else if (res.status === 403) {
        const d = await res.json().catch(() => ({}));
        if (d.error === "project_limit") pendingClaimKeyRef.current = guestKey;
        handleQuotaError(d.error);
      }
      // On other failures, guest_user_id stays put: auth-context retries it
      // on the next page it loads on.
    } catch { /* non-fatal */ }
  };

  useEffect(() => {
    if (!mapLoaded || !user || reconcileRanRef.current) return;

    let guestKey: string | null = null;
    let snapRaw: string | null = null;
    try { guestKey = localStorage.getItem("guest_user_id"); } catch { /* unavailable */ }
    try { snapRaw = sessionStorage.getItem(MAP_DRAW_RESUME_KEY); } catch { /* unavailable */ }
    if (!guestKey && !snapRaw) return;

    reconcileRanRef.current = true;
    try { sessionStorage.removeItem(MAP_DRAW_RESUME_KEY); } catch { /* unavailable */ }

    // ── Path A ──────────────────────────────────────────────────────────────
    if (guestKey) {
      void claimGuestDraft(guestKey);
      return;
    }

    // ── Path B ──────────────────────────────────────────────────────────────
    let data: any;
    try { data = JSON.parse(snapRaw as string); } catch { return; }
    const feats: GeoJSON.Feature[] = Array.isArray(data?.parcels) ? data.parcels : [];
    if (feats.length === 0) return;
    const luFeats: GeoJSON.Feature[] = Array.isArray(data?.luFeatures) ? data.luFeatures : [];

    setDrawnParcels(feats);
    setCurrentStep(2);
    setIsPanelOpen(true);
    setSearchCount(feats.length);
    setStatus("เข้าสู่ระบบสำเร็จ — แปลงที่วาดไว้ถูกกู้คืนแล้ว");
    if (Array.isArray(data?.rawPlantationInfo)) setRawPlantationInfo(data.rawPlantationInfo);

    // Re-apply the guest's region/province/district/subdistrict so stepping back to step 1
    // shows them again. Suppress the boundary hook's auto-zoom for this window
    // so it doesn't pull the camera off the zoom-to-plots fit below.
    if (data?.region) {
      suppressBoundaryZoomRef.current = true;
      setSelectedRegion(data.region);
      if (data?.province) setSelectedProvince(data.province);
      if (data?.amphoe) setSelectedAmphoe(data.amphoe);
      if (data?.tambon) setSelectedTambon(data.tambon);
    }

    // Zoom to the restored plots (not the default province view)
    const map = mapRef.current;
    if (luFeats.length > 0) {
      setParcelFeatures(luFeats);
      const luSrc = map?.getSource("matched-parcels") as maplibregl.GeoJSONSource | undefined;
      if (luSrc) luSrc.setData({ type: "FeatureCollection", features: luFeats });
    }
    if (map) {
      const bounds = new maplibregl.LngLatBounds();
      feats.forEach(f => {
        const geom = f.geometry as any;
        const coords = geom.type === 'Polygon'
          ? geom.coordinates[0]
          : geom.coordinates[0][0];
        coords.forEach((coord: any) => bounds.extend(coord));
      });
      if (!bounds.isEmpty()) {
        window.setTimeout(() => {
          map.resize();
          const isMob = typeof window !== "undefined" && window.innerWidth < 768;
          const pad = isMob
            ? { top: 50, bottom: 320, left: 50, right: 50 }
            : { top: 56, bottom: 56, left: 90, right: 390 };
          try {
            map.fitBounds(bounds, { padding: pad, duration: MAP_DRAW_ANIMATION_DURATION, maxZoom: 17, essential: true });
          } catch {
            map.fitBounds(bounds, { padding: 60, duration: MAP_DRAW_ANIMATION_DURATION, maxZoom: 17, essential: true });
          }
        }, 450);
      }
    }

    // Persist as a user-owned project directly from the snapshot (POST /api/plots
    // with the auth cookie → owned by user_uuid, server-generated name). Doing
    // it here rather than driving the panel's save avoids depending on the
    // panel having mounted and its plotForms having synced.
    (async () => {
      try {
        const polygonsPayload = feats.map((f) => {
          const props = (f.properties || {}) as any;
          const form = props.backendData?.form || {};
          const beYear = form.plantYear ? parseInt(String(form.plantYear), 10) : 0;
          return {
            id: props.id,
            geometry: f.geometry,
            year_of_planting: beYear > 0 ? beYear - 543 : null,
            rubber_clone: form.variety || null,
            tree_count: form.treeCount ? (parseInt(String(form.treeCount), 10) || null) : null,
            spacing_system: form.spacing || null,
            project_type: props.plantStatus || form.plantStatus || null,
            selected_lu_classes: [] as string[],
          };
        });
        const rpi: any[] = Array.isArray(data?.rawPlantationInfo) ? data.rawPlantationInfo : [];
        const plantationInfo = feats.map((f, i) => {
          const props = (f.properties || {}) as any;
          const info = rpi[i] || {};
          return {
            polygon_id: props.id,
            province_code: info.province_code || props.province || null,
            area_m2: info.area_m2 ?? info.total_area_m2 ?? (props.rai ? props.rai * 1600 : null),
            geometry: f.geometry,
            status: info.status || { status: "success", status_code: "S02", message: "" },
            lu_polygon: [] as any[],
          };
        });
        const frontendPlots = feats.map((f, i) => {
          const props = (f.properties || {}) as any;
          return {
            id: props.id,
            name: "",
            geojson: f.geometry,
            province: plantationInfo[i].province_code || "",
            plantStatus: props.plantStatus || "",
            plotNote: props.plotNote || props.backendData?.form?.plotNote || "",
          };
        });

        const res = await fetch("/api/plots", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ frontendPlots, polygonsPayload, plantationInfo, backendResponses: [] }),
        });
        if (res.ok) {
          const d = await res.json();
          const name: string | undefined = d.project?.projectName;
          if (d.project?.id) setActiveDbProjectId(d.project.id);
          if (name) {
            setProjectName(name);
            // Converge on the same "load the user-owned project by name" path as
            // Path A so the panel picks up its dbProjectId for later saves.
            router.replace(`/map-draw?project=${encodeURIComponent(name)}`);
          }
          setClaimSuccessPopup(true);
          void fetchQuota();
        } else if (res.status === 403) {
          // At the project limit: the plots stay restored in step 2, so after
          // deleting a project in the popup the user can Save them.
          const d = await res.json().catch(() => ({}));
          handleQuotaError(d.error);
        }
      } catch { /* non-fatal — the user can still Save manually */ }
    })();
  }, [user, mapLoaded]);

  // Hide vertex nodes when not on step 1 (not editable at step 2/3)
  // Also hide existing polygon vertices while drawing to prevent accidental snapping
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoadedRef.current) return;
    const vis = currentStep >= 3 ? "none" : "visible";
    const plotVertsVis = (currentStep >= 3 || drawing) ? "none" : "visible";
    if (map.getLayer("plot-verts-l")) map.setLayoutProperty("plot-verts-l", "visibility", plotVertsVis);
    if (map.getLayer("draw-verts-l")) map.setLayoutProperty("draw-verts-l", "visibility", vis);
  }, [currentStep, drawing]);

  const totalDrawnArea = useMemo(() => {
    return drawnParcels.reduce((acc, p) => {
      if (p.geometry.type === "Polygon") {
        return acc + polygonAreaM2(p.geometry.coordinates[0] as LngLat[]);
      }
      return acc;
    }, 0);
  }, [drawnParcels]);

  const runPlantationInfoRef = useRef<(projType?: string | null) => void>(() => { });
  const needsPlantationSearchRef = useRef(false);
  // Set when the user edits a polygon's vertices or finishes drawing a plot:
  // the follow-up plantation search keeps the current view instead of
  // auto-fitting all plots. Cleared on shapefile import / clear.
  const keepViewOnSearchRef = useRef(false);
  // Bounds of the project loaded via ?project=, for the "Home" button.
  const projectHomeBoundsRef = useRef<maplibregl.LngLatBounds | null>(null);
  const [hasProjectHome, setHasProjectHome] = useState(false);
  const resetProjectHome = useCallback(() => {
    projectHomeBoundsRef.current = null;
    setHasProjectHome(false);
  }, []);
  // Grow the Home view to include newly drawn / imported plot coordinates,
  // so a new project gets a Home view from its first plot.
  const extendProjectHome = useCallback((coords: GeoJSON.Position[]) => {
    if (!coords.length) return;
    const bounds = projectHomeBoundsRef.current
      ? new maplibregl.LngLatBounds(projectHomeBoundsRef.current.getSouthWest(), projectHomeBoundsRef.current.getNorthEast())
      : new maplibregl.LngLatBounds();
    coords.forEach((c) => bounds.extend(c as [number, number]));
    if (bounds.isEmpty()) return;
    projectHomeBoundsRef.current = bounds;
    setHasProjectHome(true);
  }, []);

  // Editable polygon logic
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;

    let activePIdx = -1;
    let activeVIdx = -1;
    // Ring of the plot being edited, copied before the drag / node insert, so
    // an edit that makes the edges cross can be reverted on release.
    let dragOrigRing: GeoJSON.Position[] | null = null;
    const snapshotRing = (pIdx: number) => {
      const g = drawnParcelsRef.current[pIdx]?.geometry;
      dragOrigRing = g && g.type === "Polygon" ? g.coordinates[0].map(c => [...c]) : null;
    };
    /**
     * On drag release: if the edited ring now crosses itself, put the
     * original ring back and tell the user. Returns true when reverted.
     */
    const revertIfSelfIntersecting = (pIdx: number): boolean => {
      const parcels = drawnParcelsRef.current;
      const parcel = parcels[pIdx];
      if (!parcel || parcel.geometry.type !== "Polygon") return false;
      const crossAt = findSelfIntersection(parcel.geometry.coordinates[0]);
      if (!crossAt) return false;
      const next = [...parcels];
      if (dragOrigRing) {
        next[pIdx] = {
          ...parcel,
          geometry: { type: "Polygon", coordinates: [dragOrigRing] },
          properties: { ...(parcel.properties || {}), rai: polygonAreaM2(dragOrigRing as LngLat[]) / 1600 },
        };
      }
      drawnParcelsRef.current = next;
      (map.getSource("plot") as maplibregl.GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: next });
      (map.getSource("plot-verts") as maplibregl.GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: getVertFeatures(next) });
      setDrawnParcels(next);
      showSelfIntersectionPopup(crossAt, "edit");
      return true;
    };

    function onVertsTouchStart(e: maplibregl.MapTouchEvent) {
      const map = mapRef.current;
      if (!map || drawingRef.current) return;

      // Use manual proximity check with large finger-friendly hit radius
      const TOUCH_RADIUS = 30;
      const touchPt = e.point;
      let bestDist = TOUCH_RADIUS;
      let bestPIdx = -1;
      let bestVIdx = -1;
      let bestIsMid = false;

      const vertFeats = getVertFeatures(drawnParcelsRef.current);
      for (const vf of vertFeats) {
        if (vf.geometry.type !== "Point") continue;
        const screenPt = map.project(vf.geometry.coordinates as [number, number]);
        const d = Math.hypot(touchPt.x - screenPt.x, touchPt.y - screenPt.y);
        if (d < bestDist && vf.properties) {
          bestDist = d;
          bestPIdx = vf.properties.pIdx;
          bestVIdx = vf.properties.vIdx;
          bestIsMid = vf.properties.isMid;
        }
      }

      if (bestPIdx === -1) return;

      e.preventDefault();
      const pIdx = bestPIdx;
      const vIdx = bestVIdx;
      const isMid = bestIsMid;
      snapshotRing(pIdx);
      const touch = (e.lngLats && e.lngLats.length > 0) ? e.lngLats[0] : e.lngLat;

      if (isMid) {
        const parcels = [...drawnParcelsRef.current];
        const parcel = { ...parcels[pIdx] };
        if (parcel.geometry.type === "Polygon") {
          const coords = [...parcel.geometry.coordinates[0]];
          coords.splice(vIdx + 1, 0, [touch.lng, touch.lat]);
          parcel.geometry.coordinates[0] = coords;
          parcels[pIdx] = parcel;
          setDrawnParcels(parcels);
          drawnParcelsRef.current = parcels;
          activePIdx = pIdx;
          activeVIdx = vIdx + 1;
        }
      } else {
        activePIdx = pIdx;
        activeVIdx = vIdx;
      }

      map.dragPan.disable();

      map.on('touchmove', onVertsTouchMove);
      map.on('touchend', onVertsTouchEnd);
    }

    function onVertsTouchMove(e: maplibregl.MapTouchEvent) {
      const map = mapRef.current;
      if (!map || activePIdx === -1) return;
      const touch = (e.lngLats && e.lngLats.length > 0) ? e.lngLats[0] : e.lngLat;
      if (!touch) return;
      const parcels = [...drawnParcelsRef.current];
      const parcel = parcels[activePIdx];
      if (parcel && parcel.geometry.type === "Polygon") {
        const coords = [...parcel.geometry.coordinates[0]];
        const screenPt = map.project([touch.lng, touch.lat] as [number, number]);
        const snapCoord = findSnapTarget(screenPt, activePIdx);
        const newCoord: [number, number] = snapCoord ?? [touch.lng, touch.lat];

        const testCoords = [...coords];
        testCoords[activeVIdx] = newCoord;
        if (activeVIdx === 0) {
          testCoords[testCoords.length - 1] = newCoord;
        }
        const oldRai = polygonAreaM2(coords as LngLat[]) / 1600;
        const newRai = polygonAreaM2(testCoords as LngLat[]) / 1600;
        if (newRai > 500 && newRai > oldRai) {
          setAreaError({ rai: newRai, sqm: newRai * 1600 });
          onVertsTouchEnd();
          return;
        }

        setSnapIndicator(snapCoord);
        coords[activeVIdx] = newCoord;
        if (activeVIdx === 0) {
          coords[coords.length - 1] = newCoord;
        }
        parcel.geometry.coordinates[0] = coords;

        const srcPlot = map.getSource("plot") as maplibregl.GeoJSONSource | undefined;
        if (srcPlot) {
          srcPlot.setData({ type: "FeatureCollection", features: parcels });
        }

        const srcVerts = map.getSource("plot-verts") as maplibregl.GeoJSONSource | undefined;
        if (srcVerts) {
          srcVerts.setData({ type: "FeatureCollection", features: getVertFeatures(parcels) });
        }
      }
    }

    function onVertsTouchEnd() {
      const map = mapRef.current;
      if (!map || activePIdx === -1) return;
      map.off('touchmove', onVertsTouchMove);
      map.off('touchend', onVertsTouchEnd);

      map.dragPan.enable();
      setSnapIndicator(null);

      if (revertIfSelfIntersecting(activePIdx)) {
        activePIdx = -1;
        return;
      }

      const parcels = [...drawnParcelsRef.current];
      const parcel = parcels[activePIdx];
      if (parcel && parcel.geometry.type === "Polygon") {
        parcel.properties = parcel.properties || {};
        parcel.properties.rai = polygonAreaM2(parcel.geometry.coordinates[0] as LngLat[]) / 1600;
      }
      setDrawnParcels(parcels);
      needsPlantationSearchRef.current = true;
      keepViewOnSearchRef.current = true;
      if (runPlantationInfoRef.current) runPlantationInfoRef.current();
      activePIdx = -1;
    }

    const onVertsDown = (e: maplibregl.MapMouseEvent) => {
      if (drawingRef.current) return;

      // Detect Right-Click (button === 2) -> Delete Node
      if (e.originalEvent && e.originalEvent.button === 2) {
        e.preventDefault();
        const bbox: [maplibregl.PointLike, maplibregl.PointLike] = [
          [e.point.x - 15, e.point.y - 15],
          [e.point.x + 15, e.point.y + 15]
        ];
        const features = map.queryRenderedFeatures(bbox, { layers: ['plot-verts-l'] });
        if (!features.length) return;
        const pIdx = features[0].properties.pIdx;
        const vIdx = features[0].properties.vIdx;

        const parcels = [...drawnParcelsRef.current];
        const parcel = parcels[pIdx];
        if (parcel && parcel.geometry.type === "Polygon") {
          const coords = parcel.geometry.coordinates[0];
          if (coords.length <= 4) {
            setNodeWarningPopup(true);
            return;
          }

          const activeVerts = coords.slice(0, -1);
          activeVerts.splice(vIdx, 1);
          const newCoords = [...activeVerts, activeVerts[0]];
          const crossAt = findSelfIntersection(newCoords);
          if (crossAt) {
            showSelfIntersectionPopup(crossAt, "delete-node");
            return;
          }

          parcel.geometry.coordinates[0] = newCoords;
          parcel.properties = parcel.properties || {};
          parcel.properties.rai = polygonAreaM2(newCoords as LngLat[]) / 1600;

          setDrawnParcels(parcels);
          needsPlantationSearchRef.current = true;
          keepViewOnSearchRef.current = true;
          if (runPlantationInfoRef.current) runPlantationInfoRef.current();
        }
        return;
      }

      // Only allow Left-Click (button === 0) for dragging
      if (e.originalEvent && e.originalEvent.button !== 0) return;

      e.preventDefault();
      const features = map.queryRenderedFeatures(e.point, { layers: ['plot-verts-l'] });
      if (!features.length) return;
      const f = features[0];
      const { pIdx, vIdx, isMid } = f.properties;
      snapshotRing(pIdx);

      if (isMid) {
        const parcels = [...drawnParcelsRef.current];
        const parcel = { ...parcels[pIdx] };
        if (parcel.geometry.type === "Polygon") {
          const coords = [...parcel.geometry.coordinates[0]];
          coords.splice(vIdx + 1, 0, [e.lngLat.lng, e.lngLat.lat]);
          parcel.geometry.coordinates[0] = coords;
          parcels[pIdx] = parcel;
          setDrawnParcels(parcels);
          drawnParcelsRef.current = parcels;
          activePIdx = pIdx;
          activeVIdx = vIdx + 1;
        }
      } else {
        activePIdx = pIdx;
        activeVIdx = vIdx;
      }

      map.getCanvas().style.cursor = 'grabbing';
      map.on('mousemove', onVertsMove);
      map.on('mouseup', onVertsUp);
    };

    const onVertsMove = (e: maplibregl.MapMouseEvent) => {
      if (activePIdx === -1) return;
      const parcels = [...drawnParcelsRef.current];
      const originalParcel = parcels[activePIdx];
      if (originalParcel && originalParcel.geometry.type === "Polygon") {
        const parcel = { ...originalParcel };
        const geom = parcel.geometry as GeoJSON.Polygon;
        const coords = [...geom.coordinates[0]];
        const snapCoord = findSnapTarget(e.point, activePIdx);
        const newCoord: [number, number] = snapCoord ?? [e.lngLat.lng, e.lngLat.lat];

        const testCoords = [...coords];
        testCoords[activeVIdx] = newCoord;
        if (activeVIdx === 0) {
          testCoords[testCoords.length - 1] = newCoord;
        }
        const oldRai = polygonAreaM2(coords as LngLat[]) / 1600;
        const newRai = polygonAreaM2(testCoords as LngLat[]) / 1600;
        if (newRai > 500 && newRai > oldRai) {
          setAreaError({ rai: newRai, sqm: newRai * 1600 });
          onVertsUp();
          return;
        }

        setSnapIndicator(snapCoord);
        showCoordTip(newCoord, e.originalEvent);
        coords[activeVIdx] = newCoord;
        if (activeVIdx === 0) {
          coords[coords.length - 1] = newCoord;
        }
        parcel.geometry = { ...geom, type: "Polygon", coordinates: [coords] };
        parcel.properties = { ...parcel.properties };
        parcel.properties.rai = polygonAreaM2(coords as LngLat[]) / 1600;

        parcels[activePIdx] = parcel;

        const srcPlot = map.getSource("plot") as maplibregl.GeoJSONSource | undefined;
        if (srcPlot) {
          srcPlot.setData({ type: "FeatureCollection", features: parcels });
        }

        const srcVerts = map.getSource("plot-verts") as maplibregl.GeoJSONSource | undefined;
        if (srcVerts) {
          srcVerts.setData({ type: "FeatureCollection", features: getVertFeatures(parcels) });
        }

        // Keep the ref current so the release handler checks the final shape.
        drawnParcelsRef.current = parcels;
        setDrawnParcels(parcels);
      }
    };

    const onVertsUp = () => {
      hideCoordTip();
      if (activePIdx !== -1) {
        map.getCanvas().style.cursor = 'grab';
        map.off('mousemove', onVertsMove);
        map.off('mouseup', onVertsUp);
        setSnapIndicator(null);
        if (revertIfSelfIntersecting(activePIdx)) {
          activePIdx = -1;
          return;
        }
        const parcels = [...drawnParcelsRef.current];
        const parcel = parcels[activePIdx];
        if (parcel && parcel.geometry.type === "Polygon") {
          parcel.properties = parcel.properties || {};
          parcel.properties.rai = polygonAreaM2(parcel.geometry.coordinates[0] as LngLat[]) / 1600;
        }
        setDrawnParcels(parcels);
        needsPlantationSearchRef.current = true;
        keepViewOnSearchRef.current = true;
        if (runPlantationInfoRef.current) runPlantationInfoRef.current();
        activePIdx = -1;
      }
    };

    const onLineDown = (e: maplibregl.MapMouseEvent) => {
      if (drawingRef.current) return;

      // If clicked on a vertex, ignore to let onVertsDown handle it
      const vertsHit = map.queryRenderedFeatures(e.point, { layers: ['plot-verts-l'] });
      if (vertsHit.length > 0) return;

      // Only handle Left-Click for adding + dragging
      if (e.originalEvent && e.originalEvent.button !== 0) return;

      const clickPt = [e.lngLat.lng, e.lngLat.lat];
      let minD = Infinity;
      let bestPIdx = -1;
      let bestSIdx = -1;
      const p = map.project(clickPt as [number, number]);

      drawnParcelsRef.current.forEach((parcel, pIdx) => {
        if (parcel.geometry.type === "Polygon") {
          const coords = parcel.geometry.coordinates[0];
          for (let i = 0; i < coords.length - 1; i++) {
            const p1 = map.project(coords[i] as [number, number]);
            const p2 = map.project(coords[i + 1] as [number, number]);
            const l2 = (p1.x - p2.x) ** 2 + (p1.y - p2.y) ** 2;
            let t = 0;
            if (l2 !== 0) {
              t = Math.max(0, Math.min(1, ((p.x - p1.x) * (p2.x - p1.x) + (p.y - p1.y) * (p2.y - p1.y)) / l2));
            }
            const proj = { x: p1.x + t * (p2.x - p1.x), y: p1.y + t * (p2.y - p1.y) };
            const d = Math.hypot(p.x - proj.x, p.y - proj.y);
            if (d < minD) {
              minD = d;
              bestPIdx = pIdx;
              bestSIdx = i;
            }
          }
        }
      });

      if (minD < 15 && bestPIdx !== -1) {
        e.preventDefault();
        snapshotRing(bestPIdx);
        const newParcels = [...drawnParcelsRef.current];
        const parcel = { ...newParcels[bestPIdx] };
        if (parcel.geometry.type === "Polygon") {
          const coords = [...parcel.geometry.coordinates[0]];
          coords.splice(bestSIdx + 1, 0, clickPt);
          parcel.geometry.coordinates[0] = coords;
          parcel.properties = parcel.properties || {};
          parcel.properties.rai = polygonAreaM2(coords as LngLat[]) / 1600;
          newParcels[bestPIdx] = parcel;

          setDrawnParcels(newParcels);
          drawnParcelsRef.current = newParcels;

          // Set index of the new vertex for immediate dragging!
          activePIdx = bestPIdx;
          activeVIdx = bestSIdx + 1;

          map.getCanvas().style.cursor = 'grabbing';
          map.on('mousemove', onVertsMove);
          map.on('mouseup', onVertsUp);
        }
      }
    };

    const onLineTouchStart = (e: maplibregl.MapTouchEvent) => {
      if (drawingRef.current) return;
      e.preventDefault();
      const vertsHit = map.queryRenderedFeatures(e.point, { layers: ['plot-verts-l'] });
      if (vertsHit.length > 0) return;

      const clickPt = [e.lngLat.lng, e.lngLat.lat];
      let minD = Infinity;
      let bestPIdx = -1;
      let bestSIdx = -1;
      const p = map.project(clickPt as [number, number]);

      drawnParcelsRef.current.forEach((parcel, pIdx) => {
        if (parcel.geometry.type === "Polygon") {
          const coords = parcel.geometry.coordinates[0];
          for (let i = 0; i < coords.length - 1; i++) {
            const p1 = map.project(coords[i] as [number, number]);
            const p2 = map.project(coords[i + 1] as [number, number]);
            const l2 = (p1.x - p2.x) ** 2 + (p1.y - p2.y) ** 2;
            let t = 0;
            if (l2 !== 0) {
              t = Math.max(0, Math.min(1, ((p.x - p1.x) * (p2.x - p1.x) + (p.y - p1.y) * (p2.y - p1.y)) / l2));
            }
            const proj = { x: p1.x + t * (p2.x - p1.x), y: p1.y + t * (p2.y - p1.y) };
            const d = Math.hypot(p.x - proj.x, p.y - proj.y);
            if (d < minD) {
              minD = d;
              bestPIdx = pIdx;
              bestSIdx = i;
            }
          }
        }
      });

      if (minD < 30 && bestPIdx !== -1) {
        snapshotRing(bestPIdx);
        const newParcels = [...drawnParcelsRef.current];
        const parcel = { ...newParcels[bestPIdx] };
        if (parcel.geometry.type === "Polygon") {
          const coords = [...parcel.geometry.coordinates[0]];
          coords.splice(bestSIdx + 1, 0, clickPt);
          parcel.geometry.coordinates[0] = coords;
          parcel.properties = parcel.properties || {};
          parcel.properties.rai = polygonAreaM2(coords as LngLat[]) / 1600;
          newParcels[bestPIdx] = parcel;

          setDrawnParcels(newParcels);
          drawnParcelsRef.current = newParcels;

          activePIdx = bestPIdx;
          activeVIdx = bestSIdx + 1;

          map.on('touchmove', onVertsTouchMove);
          map.on('touchend', onVertsTouchEnd);
        }
      }
    };

    const onVertsContextMenu = (e: maplibregl.MapMouseEvent) => {
      if (drawingRef.current) return;
      e.preventDefault();
      const bbox: [maplibregl.PointLike, maplibregl.PointLike] = [
        [e.point.x - 15, e.point.y - 15],
        [e.point.x + 15, e.point.y + 15]
      ];
      const features = map.queryRenderedFeatures(bbox, { layers: ['plot-verts-l'] });
      if (!features.length) return;
      const pIdx = features[0].properties.pIdx;
      const vIdx = features[0].properties.vIdx;

      const parcels = [...drawnParcelsRef.current];
      const parcel = parcels[pIdx];
      if (parcel && parcel.geometry.type === "Polygon") {
        const coords = parcel.geometry.coordinates[0];
        if (coords.length <= 4) {
          setNodeWarningPopup(true);
          return;
        }

        const activeVerts = coords.slice(0, -1);
        activeVerts.splice(vIdx, 1);
        const newCoords = [...activeVerts, activeVerts[0]];
        const crossAt = findSelfIntersection(newCoords);
        if (crossAt) {
          showSelfIntersectionPopup(crossAt, "delete-node");
          return;
        }

        parcel.geometry.coordinates[0] = newCoords;
        parcel.properties = parcel.properties || {};
        parcel.properties.rai = polygonAreaM2(newCoords as LngLat[]) / 1600;

        setDrawnParcels(parcels);
        needsPlantationSearchRef.current = true;
        keepViewOnSearchRef.current = true;
        if (runPlantationInfoRef.current) runPlantationInfoRef.current();
      }
    };

    let hoveredVertId: number | null = null;

    const mouseEnterVerts = (e: maplibregl.MapMouseEvent) => {
      if (!drawingRef.current) {
        const features = map.queryRenderedFeatures(e.point, { layers: ['plot-verts-l'] });
        if (features.length) {
          const f = features[0];
          const isMid = f.properties?.isMid;
          if (isMid) {
            map.getCanvas().style.cursor = cursorAddNode;
          } else {
            map.getCanvas().style.cursor = 'grab';
          }

          if (f.id !== undefined) {
            if (hoveredVertId !== null) {
              map.setFeatureState({ source: 'plot-verts', id: hoveredVertId }, { hover: false });
            }
            hoveredVertId = f.id as number;
            map.setFeatureState({ source: 'plot-verts', id: hoveredVertId }, { hover: true });
          }
        }
      }
    };

    const mouseMoveVerts = (e: maplibregl.MapMouseEvent) => {
      if (drawingRef.current) return;
      const features = map.queryRenderedFeatures(e.point, { layers: ['plot-verts-l'] });
      if (features.length) {
        const f = features[0];
        const isMid = f.properties?.isMid;
        if (isMid) {
          map.getCanvas().style.cursor = cursorAddNode;
          if (activePIdx === -1) hideCoordTip();
        } else {
          map.getCanvas().style.cursor = 'grab';
          if (activePIdx === -1 && f.geometry.type === "Point") showCoordTip(f.geometry.coordinates, e.originalEvent);
        }

        if (f.id !== undefined && f.id !== hoveredVertId) {
          if (hoveredVertId !== null) {
            map.setFeatureState({ source: 'plot-verts', id: hoveredVertId }, { hover: false });
          }
          hoveredVertId = f.id as number;
          map.setFeatureState({ source: 'plot-verts', id: hoveredVertId }, { hover: true });
        }
      }
    };

    const mouseLeaveVerts = () => {
      if (activePIdx === -1) hideCoordTip();
      if (!drawingRef.current) {
        map.getCanvas().style.cursor = '';
        if (hoveredVertId !== null) {
          map.setFeatureState({ source: 'plot-verts', id: hoveredVertId }, { hover: false });
          hoveredVertId = null;
        }
      }
    };

    const mouseEnterLine = () => {
      if (!drawingRef.current) {
        map.getCanvas().style.cursor = cursorAddNode;
      }
    };

    const mouseLeaveLine = () => {
      if (!drawingRef.current) {
        map.getCanvas().style.cursor = '';
      }
    };

    map.on('mousedown', 'plot-verts-l', onVertsDown);
    map.on('touchstart', onVertsTouchStart);
    map.on('contextmenu', 'plot-verts-l', onVertsContextMenu);
    map.on('mouseenter', 'plot-verts-l', mouseEnterVerts);
    map.on('mousemove', 'plot-verts-l', mouseMoveVerts);
    map.on('mouseleave', 'plot-verts-l', mouseLeaveVerts);

    map.on('mousedown', 'plot-line', onLineDown);
    map.on('touchstart', 'plot-line', onLineTouchStart);
    map.on('mouseenter', 'plot-line', mouseEnterLine);
    map.on('mouseleave', 'plot-line', mouseLeaveLine);

    return () => {
      map.dragPan.enable();
      map.off('touchmove', onVertsTouchMove);
      map.off('touchend', onVertsTouchEnd);

      map.off('mousedown', 'plot-verts-l', onVertsDown);
      map.off('touchstart', onVertsTouchStart);
      map.off('contextmenu', 'plot-verts-l', onVertsContextMenu);
      map.off('mouseenter', 'plot-verts-l', mouseEnterVerts);
      map.off('mousemove', 'plot-verts-l', mouseMoveVerts);
      map.off('mouseleave', 'plot-verts-l', mouseLeaveVerts);
      map.off('mousedown', 'plot-line', onLineDown);
      map.off('touchstart', 'plot-line', onLineTouchStart);
      map.off('mouseenter', 'plot-line', mouseEnterLine);
      map.off('mouseleave', 'plot-line', mouseLeaveLine);
    };
  }, [mapLoaded]);

  // Per-plot LU checked state ref — updated by the panel via onLandUseChange
  const allPlotsCheckedRef = useRef<Record<number, Record<string, boolean>>>({});

  const handleLandUseChange = useCallback((allPlotsChecked: Record<number, Record<string, boolean>>, focusedPlotIdx?: number | null) => {
    allPlotsCheckedRef.current = allPlotsChecked;
    const map = mapRef.current;
    if (!map || !mapLoadedRef.current) return;

    // Define fill colors for all LU type groups (opacity expression controls visibility)
    const fillColorMap = [
      "case",
      ["==", ["to-string", ["coalesce", ["get", "lu_class"], ""]], "A302"], "#84cc16",
      ["==", ["slice", ["coalesce", ["get", "lu_class"], ""], 0, 1], "F"], "#166534",
      ["==", ["slice", ["coalesce", ["get", "lu_class"], ""], 0, 1], "W"], "#3b82f6",
      ["==", ["slice", ["coalesce", ["get", "lu_class"], ""], 0, 1], "M"], "#9ca3af",
      ["==", ["slice", ["coalesce", ["get", "lu_class"], ""], 0, 1], "U"], "#ef4444",
      ["==", ["slice", ["coalesce", ["get", "lu_class"], ""], 0, 1], "A"], "#84cc16",
      "rgba(0,0,0,0)"
    ] as unknown as maplibregl.ExpressionSpecification;

    const lineColorMap = "#334155" as unknown as maplibregl.ExpressionSpecification;

    map.setPaintProperty("matched-parcels-fill", "fill-color", fillColorMap);
    map.setPaintProperty("matched-parcels-line", "line-color", lineColorMap);
    map.setPaintProperty("matched-parcels-line", "line-width", 1.5);

    // Always show ALL plots' checked LU polygons so previously checked data
    // remains visible when switching between plots in the panel.
    const keysToProcess = Object.keys(allPlotsChecked);

    const plotConditions: unknown[] = [];
    for (const plotIdxStr of keysToProcess) {
      const checked = allPlotsChecked[parseInt(plotIdxStr)];
      if (!checked) continue;
      const checkedClasses = Object.entries(checked).filter(([, on]) => on).map(([cls]) => cls);
      if (checkedClasses.length === 0) continue;
      plotConditions.push([
        "all",
        ["==", ["get", "plot_index"], String(parseInt(plotIdxStr, 10) + 1)],
        ["match", ["coalesce", ["get", "lu_class"], ""], checkedClasses, true, false]
      ]);
    }

    // Line: always visible for all detected polygons (shows boundaries without color)
    map.setPaintProperty("matched-parcels-line", "line-opacity", 1);

    // Fill: only the checked classes (A302 included -- it is checked by
    // default, but unchecking it must clear its fill like any other class).
    if (plotConditions.length > 0) {
      const checkedExpr = plotConditions.length === 1 ? plotConditions[0] : ["any", ...plotConditions];
      map.setPaintProperty("matched-parcels-fill", "fill-opacity",
        ["case", checkedExpr, 0.65, 0] as unknown as maplibregl.ExpressionSpecification);
    } else {
      map.setPaintProperty("matched-parcels-fill", "fill-opacity", 0);
    }
  }, []);

  // Re-apply LU fills when new parcel data arrives
  useEffect(() => {
    handleLandUseChange(allPlotsCheckedRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parcelFeatures, handleLandUseChange]);

  // ===== MAP INIT =====
  useMapInit({
    mapContainerRef,
    mapRef,
    mapLoadedRef,
    setMapLoaded,
    boundaryAnimRef,
    drawingRef,
    setSelectedPlotIndex,
  });

  // ===== AUTO-LOAD EXISTING PROJECT FOR CALCULATION =====
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded || !user) return;

    const projName = searchParams?.get("project");
    const action = searchParams?.get("action");
    const plotId = searchParams?.get("plotId");

    // Add-plot mode: project specified but no action/plotId — load existing plots into step 2
    if (projName && !action && !plotId && !refPlotsLoadedRef.current) {
      refPlotsLoadedRef.current = true;
      const loadForDisplay = async () => {
        try {
          const apiRes = await fetch(`/api/plots?name=${encodeURIComponent(projName!)}`);
          const apiData = apiRes.ok ? await apiRes.json() : { plots: [] };
          // Filter client-side by project name as safety net
          const allProjectPlots: any[] = (Array.isArray(apiData.plots) ? apiData.plots : [])
            .filter((p: any) => String(p.name || "").toLowerCase() === String(projName).toLowerCase());
          if (allProjectPlots.length > 0) {
            // Load with full properties so form data (plantStatus, plantYear, etc.) is pre-populated
            const feats: GeoJSON.Feature[] = allProjectPlots.map((p: any, i: number) => ({
              type: "Feature",
              geometry: p.geojson,
              properties: {
                ...p,
                plot_index: String(i + 1),
                grow_area: p.areaRai,
                grow_year: p.plantYearBE,
                province: p.province,
                // Snapshot of the saved boundary (a string, so the vertex
                // editors' in-place edits of geometry can't change it): the
                // panel compares against it to tell an edited boundary on save.
                savedGeometryKey: JSON.stringify(p.geojson ?? null),
              },
            }));

            // Load into drawnParcels → existing plots appear in step 2 with form data intact
            setDrawnParcels(feats);
            setCollapsePlotsToken(t => t + 1);
            setCurrentStep(2);
            setIsPanelOpen(true);
            setSearchCount(feats.length);
            setStatus(`เตรียมประมวลผลคาร์บอนสำหรับโครงการ: ${projName}`);

            const hasExistingLuData = allProjectPlots.some(p =>
              Array.isArray(p.backendData?.lu_polygon) && p.backendData.lu_polygon.length > 0
            );

            const initialParcelFeatures: GeoJSON.Feature[] = [];
            allProjectPlots.forEach((p: any, i: number) => {
              const luPolys = p.backendData?.lu_polygon;
              if (Array.isArray(luPolys) && luPolys.length > 0) {
                luPolys.forEach((lf: any) => {
                  if (lf && lf.geometry) {
                    initialParcelFeatures.push({
                      type: "Feature",
                      geometry: lf.geometry,
                      properties: { ...(lf.properties || {}), plot_index: String(i + 1) },
                    });
                  }
                });
              } else {
                initialParcelFeatures.push(feats[i]);
              }
            });

            if (hasExistingLuData) {
              const initialChecked: Record<number, Record<string, boolean>> = {};
              allProjectPlots.forEach((_: any, idx: number) => {
                const savedLU = allProjectPlots[idx]?.luChecked;
                initialChecked[idx] = (savedLU && typeof savedLU === "object" && !Array.isArray(savedLU) && Object.keys(savedLU).length > 0)
                  ? savedLU
                  : { A: true, A302: true };
              });
              allPlotsCheckedRef.current = initialChecked;
              handleLandUseChange(initialChecked);
            } else {
              needsPlantationSearchRef.current = true;
            }

            setParcelFeatures(initialParcelFeatures);

            const refMap = mapRef.current;
            if (refMap) {
              if (refMap.getSource("matched-parcels")) {
                const sourceFeats = hasExistingLuData ? initialParcelFeatures : feats;
                (refMap.getSource("matched-parcels") as maplibregl.GeoJSONSource).setData({
                  type: "FeatureCollection",
                  features: sourceFeats,
                });
              }

              const bounds = new maplibregl.LngLatBounds();
              feats.forEach(f => {
                const geom = f.geometry as any;
                const coords = geom.type === "Polygon" ? geom.coordinates[0] : geom.coordinates[0][0];
                coords.forEach((coord: any) => bounds.extend(coord));
              });
              if (!bounds.isEmpty()) {
                projectHomeBoundsRef.current = bounds;
                setHasProjectHome(true);
                startTour(boundsToPolygon(bounds), { kind: "bounds", bounds });
              }
            }
          }
        } catch (err) {
          console.error("Failed to load project plots for add-plot mode", err);
        }
      };
      loadForDisplay();
    }

    if (projName && (action || plotId) && drawnParcels.length === 0) {
      const load = async () => {
        try {
          const apiUrl = `/api/plots?name=${encodeURIComponent(projName!)}`;
          const apiRes = await fetch(apiUrl);
          const apiData = apiRes.ok ? await apiRes.json() : { plots: [] };
          // Filter client-side by project name as safety net
          const allProjectPlots: any[] = (Array.isArray(apiData.plots) ? apiData.plots : [])
            .filter((p: any) => String(p.name || "").toLowerCase() === String(projName).toLowerCase());
          const projectPlots = allProjectPlots;

          if (projectPlots.length > 0) {
            const feats: GeoJSON.Feature[] = projectPlots.map((p: any, i: number) => ({
              type: "Feature",
              geometry: p.geojson,
              properties: {
                ...p,
                plot_index: String(i + 1),
                grow_area: p.areaRai,
                grow_year: p.plantYearBE,
                province: p.province,
                // See savedGeometryKey above.
                savedGeometryKey: JSON.stringify(p.geojson ?? null),
              }
            }));

            let visibleFeats = feats;
            let hiddenFeats: GeoJSON.Feature[] = [];

            if (plotId) {
              // Try to find by exact id match first
              let editedPlot = feats.find(f => (f.properties as any).id === plotId);
              // Fallback: try matching by string comparison
              if (!editedPlot) {
                editedPlot = feats.find(f => String((f.properties as any).id) === String(plotId));
              }
              if (editedPlot) {
                visibleFeats = [editedPlot];
                hiddenFeats = feats.filter(f => (f.properties as any).id !== (editedPlot as GeoJSON.Feature).properties?.id);
                // Store original project plots so save can merge only the edited one
                const rawPlots = allProjectPlots.map(({ dbProjectId: _ignore, ...rest }: any) => rest);
                setExistingProjectPlots(rawPlots);
                setEditingPlotId(plotId);
              } else {
                // plotId specified but no match found — show only first plot to avoid showing all
                console.warn("[AUTO-LOAD] plotId not found in project plots, showing first plot. plotId:", plotId, "available ids:", feats.map(f => (f.properties as any).id));
                visibleFeats = feats.slice(0, 1);
                hiddenFeats = feats.slice(1);
                const rawPlots = allProjectPlots.map(({ dbProjectId: _ignore, ...rest }: any) => rest);
                setExistingProjectPlots(rawPlots);
                const firstId = (feats[0]?.properties as any)?.id ?? null;
                setEditingPlotId(firstId);
              }
            }

            setDrawnParcels(visibleFeats);

            const hasExistingLuData = visibleFeats.some(f => {
              const luPolys = (f.properties as any)?.backendData?.lu_polygon;
              return Array.isArray(luPolys) && luPolys.length > 0;
            });

            // Saved LU polygons from /api/plots carry no plot_index, but the
            // matched-parcels fill filter (handleLandUseChange) matches on
            // plot_index === String(idx + 1). Stamp it here — as the add-plot
            // path does — or the selected (green) area stays hidden until a
            // fresh plantation search re-tags the features.
            const initialParcelFeatures: GeoJSON.Feature[] = [];
            visibleFeats.forEach((f, idx) => {
              const luPolys = (f.properties as any)?.backendData?.lu_polygon;
              if (Array.isArray(luPolys) && luPolys.length > 0) {
                luPolys.forEach((lf: any) => {
                  if (lf && lf.geometry) {
                    initialParcelFeatures.push({
                      type: "Feature",
                      geometry: lf.geometry,
                      properties: { ...(lf.properties || {}), plot_index: String(idx + 1) },
                    });
                  }
                });
              } else {
                initialParcelFeatures.push(f);
              }
            });

            if (hasExistingLuData) {
              // Restore per-plot LU checked state from saved data so fills render immediately
              const initialChecked: Record<number, Record<string, boolean>> = {};
              visibleFeats.forEach((f, idx) => {
                const saved = (f.properties as any)?.luChecked;
                initialChecked[idx] = (saved && typeof saved === 'object' && !Array.isArray(saved) && Object.keys(saved).length > 0)
                  ? saved
                  : { A: true, A302: true };
              });
              allPlotsCheckedRef.current = initialChecked;
            } else {
              needsPlantationSearchRef.current = true;
            }

            setParcelFeatures(initialParcelFeatures);
            setHiddenProjectPlots(hiddenFeats);
            setSearchCount(visibleFeats.length);
            if (projectPlots[0].boundaryGeojson) {
              setDrawnGeometry(projectPlots[0].boundaryGeojson as GeoJSON.Geometry);
            }
            setCurrentStep(2);
            setIsPanelOpen(true);
            setStatus(`เตรียมประมวลผลคาร์บอนสำหรับโครงการ: ${projName}`);

            // action=calc with no plotId only happens on the post-login
            // guest-project claim redirect (auth-context.tsx), which only
            // navigates here after POST /api/plots/claim returned 200 — so
            // reaching this branch already means the claim succeeded. Confirm
            // it on screen once the claimed plots have actually loaded.
            if (action && !plotId) {
              setClaimSuccessPopup(true);
            }

            const map = mapRef.current;
            if (map) {
              if (map.getSource("matched-parcels")) {
                // Use LU features (with lu_class) when cached data exists, else plot boundaries
                const sourceFeats = hasExistingLuData ? initialParcelFeatures : visibleFeats;
                (map.getSource("matched-parcels") as maplibregl.GeoJSONSource).setData({ type: "FeatureCollection", features: sourceFeats });
              }

              const bounds = new maplibregl.LngLatBounds();
              visibleFeats.forEach(f => {
                const geom = f.geometry as any;
                const coords = geom.type === 'Polygon'
                  ? geom.coordinates[0]
                  : geom.coordinates[0][0];
                coords.forEach((coord: any) => bounds.extend(coord));
              });
              if (!bounds.isEmpty()) {
                projectHomeBoundsRef.current = bounds;
                setHasProjectHome(true);
                // Staged zoom down to the plot(s). It also sets region /
                // province / district, which restores the boundary after the
                // guest-claim redirect (action=calc, no plotId) — a full-page
                // OAuth round-trip wipes that selection.
                // One plot: locate the plot itself, so a plot near a
                // district border isn't pushed up to province level by its
                // bounding box.
                const locateGeom = visibleFeats.length === 1 && visibleFeats[0].geometry
                  ? visibleFeats[0].geometry
                  : boundsToPolygon(bounds);
                startTour(locateGeom, { kind: "bounds", bounds });
              }
            }
          }
        } catch (err) {
          console.error("Failed to auto-load project for calculation", err);
        }
      };
      load();
    }
  }, [user, mapLoaded, searchParams]);

  // ===== DRAW HELPERS =====
  const previewDraw = useCallback(() => {
    syncDrawVerts();
    const map = mapRef.current;
    if (!map || !mapLoadedRef.current) return;
    const verts = vertsRef.current;
    const lineSrc = map.getSource("draw-line") as maplibregl.GeoJSONSource | undefined;
    const fillSrc = map.getSource("draw-fill") as maplibregl.GeoJSONSource | undefined;
    const vertsSrc = map.getSource("draw-verts") as maplibregl.GeoJSONSource | undefined;
    if (!lineSrc || !fillSrc || !vertsSrc) return;
    if (verts.length) {
      const features: GeoJSON.Feature[] = [];
      verts.forEach((v, vIdx) => {
        // Real vertex
        features.push({
          type: "Feature",
          id: vIdx * 2,
          geometry: { type: "Point", coordinates: v },
          properties: { isMid: false, vIdx }
        });

        // Midpoint between this and next vertex
        if (vIdx < verts.length - 1) {
          const nextV = verts[vIdx + 1];
          features.push({
            type: "Feature",
            id: vIdx * 2 + 1,
            geometry: { type: "Point", coordinates: [(v[0] + nextV[0]) / 2, (v[1] + nextV[1]) / 2] },
            properties: { isMid: true, vIdx }
          });
        } else if (verts.length >= 3) {
          // Close the loop midpoint
          const firstV = verts[0];
          features.push({
            type: "Feature",
            id: vIdx * 2 + 1,
            geometry: { type: "Point", coordinates: [(v[0] + firstV[0]) / 2, (v[1] + firstV[1]) / 2] },
            properties: { isMid: true, vIdx }
          });
        }
      });

      vertsSrc.setData({
        type: "FeatureCollection",
        features,
      });
    } else {
      vertsSrc.setData(emptyFC());
    }
    if (verts.length < 2) {
      lineSrc.setData(emptyFC());
      fillSrc.setData(emptyFC());
      return;
    }
    const line = [...verts, verts.length >= 3 ? verts[0] : verts[verts.length - 1]];
    lineSrc.setData({
      type: "Feature",
      geometry: { type: "LineString", coordinates: line },
      properties: {},
    });
    if (verts.length >= 3) {
      fillSrc.setData({
        type: "Feature",
        geometry: { type: "Polygon", coordinates: [[...verts, verts[0]]] },
        properties: {},
      });
    }
  }, [syncDrawVerts]);

  const fitPlot = useCallback(() => {
    const map = mapRef.current;
    const final = finalGJRef.current;
    if (!map || !final) return;
    let coords: LngLat[] = [];
    if (final.geometry.type === "Polygon") {
      coords = final.geometry.coordinates[0] as LngLat[];
    } else if (final.geometry.type === "MultiPolygon") {
      coords = (final.geometry.coordinates as GeoJSON.Position[][][]).flatMap((poly) => poly[0]) as LngLat[];
    }
    if (!coords.length) return;
    const lngs = coords.map((p) => p[0]);
    const lats = coords.map((p) => p[1]);
    map.fitBounds(
      [
        [Math.min(...lngs), Math.min(...lats)],
        [Math.max(...lngs), Math.max(...lats)],
      ],
      {
        padding: { top: 60, bottom: 60, left: 60, right: 60 },
        duration: MAP_DRAW_ANIMATION_DURATION,
        essential: true,
        pitch: 0,
      },
    );
  }, []);


  /** Keeps a typed node in view: pans there when it is off-screen. */
  const revealDrawVert = useCallback((v: DrawVertex) => {
    const map = mapRef.current;
    if (map && !map.getBounds().contains(v)) map.easeTo({ center: v, duration: MAP_DRAW_ANIMATION_DURATION, essential: true });
  }, []);

  /** The node table: node i typed in as [lng, lat]. */
  const editDrawVert = useCallback((i: number, v: DrawVertex) => {
    if (!drawingRef.current || i < 0 || i >= vertsRef.current.length) return;
    const next = [...vertsRef.current];
    next[i] = v;
    vertsRef.current = next;
    previewDraw();
    revealDrawVert(v);
  }, [previewDraw, revealDrawVert]);

  /** The node table: a new node typed into the + row, added after the last one. */
  const addDrawVert = useCallback((v: DrawVertex) => {
    if (!drawingRef.current) return;
    vertsRef.current = [...vertsRef.current, v];
    setVertCount(vertsRef.current.length);
    previewDraw();
    revealDrawVert(v);
  }, [previewDraw, revealDrawVert]);

  /** The node table: node i removed. */
  const removeDrawVert = useCallback((i: number) => {
    if (!drawingRef.current || i < 0 || i >= vertsRef.current.length) return;
    const next = vertsRef.current.filter((_, k) => k !== i);
    vertsRef.current = next;
    setVertCount(next.length);
    previewDraw();
    if (next.length < 3 || polygonAreaM2([...next, next[0]]) / 1600 <= 500) setAreaError(null);
  }, [previewDraw]);

  const finishDraw = useCallback((skipFit = false) => {
    const verts = vertsRef.current;
    if (verts.length < 3) return;

    // A polygon needs 3 distinct corners as the backend will see them
    // (after 6-decimal rounding). Stay in drawing mode so the user can add more.
    if (countApiRingPoints(verts) < 3) {
      setErrorPopup({
        title: "จุดของแปลงไม่เพียงพอ",
        desc: "แปลงต้องมีจุดที่ไม่ซ้ำกันอย่างน้อย 3 จุด\nกรุณาคลิกเพิ่มจุดบนแผนที่ แล้วปิดแปลงอีกครั้ง",
      });
      return;
    }

    // Edges crossing → refuse to close. Stay in drawing mode with the points
    // kept so the user can drag the offending node instead of redrawing.
    const crossAt = findSelfIntersection(verts);
    if (crossAt) {
      showSelfIntersectionPopup(crossAt, "draw");
      return;
    }

    const ring = [...verts, verts[0]];
    const sqm = polygonAreaM2(ring);
    const rai = sqm / 1600;

    if (rai > 500) {
      setAreaError({ rai, sqm });
      return; // Do not finish drawing if > 500 Rai
    }

    drawingRef.current = false;
    setDrawing(false);

    const map = mapRef.current;
    if (map) {
      map.getCanvas().style.cursor = "";
    }

    const newFeature: GeoJSON.Feature = {
      type: "Feature",
      geometry: { type: "Polygon", coordinates: [ring] },
      properties: {
        id: generatePolygonId(),
        rai: rai,
        status: null, // "new" | "old"
        year: null,
        variety: null,
        trees: null,
        spacing: null,
        landUse: { A: true, A302: true } // Default
      },
    };

    setPlotsSaved(false);
    setDrawnParcels(prev => {
      // Give the new plot the next free number. Without one the panel falls
      // back to position + 1, which collides with an existing plot's number
      // after a plot was deleted (e.g. [1,3,4] + new → "4" twice) and the
      // two plots would share one form.
      const maxIdx = prev.reduce((m, f) => Math.max(m, parseInt(String((f.properties as any)?.plot_index), 10) || 0), prev.length);
      newFeature.properties = { ...(newFeature.properties || {}), plot_index: String(maxIdx + 1) };
      const next = [...prev, newFeature];
      const map = mapRef.current;
      if (map && mapLoadedRef.current) {
        (map.getSource("plot") as maplibregl.GeoJSONSource).setData({
          type: "FeatureCollection",
          features: next,
        });
        // Clear draw layers once added to plot list
        (map.getSource("draw-line") as maplibregl.GeoJSONSource).setData(emptyFC());
        (map.getSource("draw-fill") as maplibregl.GeoJSONSource).setData(emptyFC());
        (map.getSource("draw-verts") as maplibregl.GeoJSONSource).setData(emptyFC());
      }
      return next;
    });
    needsPlantationSearchRef.current = true;
    // The finish step below already frames the new plot; the follow-up
    // plantation search must not then zoom out to fit every plot.
    keepViewOnSearchRef.current = true;
    extendProjectHome(ring as GeoJSON.Position[]);

    setDrawPreview(`${formatArea(rai)} ไร่ · ${verts.length} จุด`);
    setDrawDone(true);
    setHasGeom(true);
    setStatus(`✓ วาดแปลงเสร็จ — กำลังเข้าสู่ขั้นตอนกรอกข้อมูล`);

    // Transition to step 2 automatically to fill form
    setCurrentStep(2);
    setIsPanelOpen(true);

    if (map && !skipFit) {
      const bounds = new maplibregl.LngLatBounds();
      ring.forEach(c => bounds.extend(c as [number, number]));
      if (!bounds.isEmpty()) {
        const isMob = typeof window !== "undefined" && window.innerWidth < 768;
        const pad = isMob
          ? { top: 60, bottom: 350, left: 60, right: 60 }
          : { top: 60, bottom: 60, left: 60, right: 380 };

        try {
          map.fitBounds(bounds, { padding: pad, duration: MAP_DRAW_ANIMATION_DURATION, maxZoom: 17, essential: true });
        } catch (e) {
          // fallback if padding exceeds container dimensions
          map.fitBounds(bounds, { padding: 40, duration: MAP_DRAW_ANIMATION_DURATION, maxZoom: 17, essential: true });
        }
      }
    }

    // Reset current drawing vertices
    vertsRef.current = [];
    setVertCount(0);
    syncDrawVerts();
  }, []);

  // Map click / dblclick / Escape handlers — keep refs in sync
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const onClick = (e: maplibregl.MapMouseEvent) => {
      if (!drawingRef.current) return;
      // skip click if it was the end of a vertex drag (mouse or touch)
      if (wasDragging) { wasDragging = false; return; }
      if (drawTouchWasDragging) { drawTouchWasDragging = false; return; }
      const pts = vertsRef.current;

      // Auto-close polygon if clicking near the first point
      if (pts.length >= 3) {
        const firstPt = map.project(pts[0] as [number, number]);
        const clickedPt = e.point;
        const dist = Math.hypot(firstPt.x - clickedPt.x, firstPt.y - clickedPt.y);
        if (dist < 20) {
          e.preventDefault();
          finishDraw();
          return;
        }
      }

      // Ignore a click on (almost) the same spot as the previous point. A
      // double-click to finish fires two clicks first; without this both add
      // a point, leaving stacked near-duplicate nodes / a tiny spike edge.
      if (pts.length > 0) {
        const lastPt = map.project(pts[pts.length - 1] as [number, number]);
        if (Math.hypot(lastPt.x - e.point.x, lastPt.y - e.point.y) < MIN_NODE_GAP_PX) return;
      }

      pts.push([e.lngLat.lng, e.lngLat.lat]);
      setVertCount(pts.length);
      previewDraw();
      setStatus(`จุดที่ ${pts.length}${pts.length >= 3 ? " — กดปุ่ม \"เสร็จสิ้น\" หรือ Double-click เพื่อจบการวาด" : " — คลิกต่อไปเพื่อเพิ่มจุด"}`);
    };
    const onDbl = (e: maplibregl.MapMouseEvent) => {
      if (!drawingRef.current || vertsRef.current.length < 3) return;
      e.preventDefault();
      finishDraw();
    };

    const onContextMenu = (e: maplibregl.MapMouseEvent) => {
      e.preventDefault();
      if (!drawingRef.current) return;

      const bbox: [maplibregl.PointLike, maplibregl.PointLike] = [
        [e.point.x - 15, e.point.y - 15],
        [e.point.x + 15, e.point.y + 15]
      ];
      const features = map.queryRenderedFeatures(bbox, { layers: ['draw-verts-l'] });
      if (features.length) {
        const f = features[0];
        const isMid = f.properties?.isMid;
        const vIdx = f.properties?.vIdx;

        if (!isMid && vIdx !== undefined && vertsRef.current.length > 0) {
          const newPts = [...vertsRef.current];
          newPts.splice(vIdx, 1);
          vertsRef.current = newPts;
          setVertCount(newPts.length);
          previewDraw();

          // Check if area is now <= 500 rai, if so, clear area error
          if (newPts.length >= 3) {
            const sqm = polygonAreaM2([...newPts, newPts[0]]);
            if ((sqm / 1600) <= 500) {
              setAreaError(null);
            }
          } else {
            setAreaError(null);
          }
          return;
        }
      }

      if (vertsRef.current.length < 3) return;
      finishDraw();
    };

    // ── Vertex drag during drawing mode ──────────────────────────────────────
    let dragIdx = -1;
    let wasDragging = false;
    let hoveredDrawVertId: number | null = null;

    // Touch drag for drawing-mode vertices (mobile)
    let drawTouchDragIdx = -1;
    let drawTouchWasDragging = false;

    const onDrawTouchStart = (e: maplibregl.MapTouchEvent) => {
      if (!drawingRef.current) return;
      const TOUCH_RADIUS = 30;
      const touchPt = e.point;
      let bestDist = TOUCH_RADIUS;
      let bestIdx = -1;
      vertsRef.current.forEach((v, idx) => {
        const screenPt = map.project(v as [number, number]);
        const d = Math.hypot(touchPt.x - screenPt.x, touchPt.y - screenPt.y);
        if (d < bestDist) { bestDist = d; bestIdx = idx; }
      });
      if (bestIdx === -1) return;
      e.preventDefault();
      drawTouchDragIdx = bestIdx;
      drawTouchWasDragging = false;
      map.dragPan.disable();
      map.on('touchmove', onDrawTouchMove);
      map.on('touchend', onDrawTouchEnd);
    };

    const onDrawTouchMove = (e: maplibregl.MapTouchEvent) => {
      if (!drawingRef.current || drawTouchDragIdx === -1) return;
      const touch = (e.lngLats && e.lngLats.length > 0) ? e.lngLats[0] : e.lngLat;
      if (!touch) return;
      drawTouchWasDragging = true;
      const screenPt = map.project([touch.lng, touch.lat] as [number, number]);
      const snapCoord = findSnapTarget(screenPt, -1);
      const newCoord = snapCoord ?? [touch.lng, touch.lat];

      if (vertsRef.current.length >= 3) {
        const oldRai = polygonAreaM2([...vertsRef.current, vertsRef.current[0]]) / 1600;
        const testPts = [...vertsRef.current];
        testPts[drawTouchDragIdx] = newCoord as [number, number];
        const newRai = polygonAreaM2([...testPts, testPts[0]]) / 1600;
        if (newRai > 500 && newRai > oldRai) {
          setAreaError({ rai: newRai, sqm: newRai * 1600 });
          onDrawTouchEnd();
          return;
        }
      }

      vertsRef.current[drawTouchDragIdx] = newCoord as [number, number];
      setSnapIndicator(snapCoord);
      previewDraw();
    };

    const onDrawTouchEnd = () => {
      if (drawTouchDragIdx !== -1) {
        map.dragPan.enable();
        map.off('touchmove', onDrawTouchMove);
        map.off('touchend', onDrawTouchEnd);
        drawTouchDragIdx = -1;
        setSnapIndicator(null);
      }
    };

    const onDrawMouseMove = (ev: maplibregl.MapMouseEvent) => {
      if (!drawingRef.current) {
        hideCoordTip();
        return;
      }
      showCoordTip([ev.lngLat.lng, ev.lngLat.lat], ev.originalEvent);
      if (dragIdx !== -1) {
        // actively dragging
        wasDragging = true;
        const snapCoord = findSnapTarget(ev.point, -1);
        const newCoord = snapCoord ?? [ev.lngLat.lng, ev.lngLat.lat];

        if (vertsRef.current.length >= 3) {
          const oldRai = polygonAreaM2([...vertsRef.current, vertsRef.current[0]]) / 1600;
          const testPts = [...vertsRef.current];
          testPts[dragIdx] = newCoord as [number, number];
          const newRai = polygonAreaM2([...testPts, testPts[0]]) / 1600;
          if (newRai > 500 && newRai > oldRai) {
            setAreaError({ rai: newRai, sqm: newRai * 1600 });
            onDrawMouseUp();
            return;
          }
        }

        vertsRef.current[dragIdx] = newCoord as [number, number];
        showCoordTip(newCoord, ev.originalEvent);
        setSnapIndicator(snapCoord);
        previewDraw();
        return;
      }

      // Query draw-verts-l layer
      const features = map.queryRenderedFeatures(ev.point, { layers: ['draw-verts-l'] });
      if (features.length) {
        const f = features[0];
        const isMid = f.properties?.isMid;
        if (isMid) {
          map.getCanvas().style.cursor = cursorAddNode;
        } else {
          map.getCanvas().style.cursor = 'grab';
          if (f.geometry.type === "Point") showCoordTip(f.geometry.coordinates, ev.originalEvent);
        }

        if (f.id !== undefined && f.id !== hoveredDrawVertId) {
          if (hoveredDrawVertId !== null) {
            map.setFeatureState({ source: 'draw-verts', id: hoveredDrawVertId }, { hover: false });
          }
          hoveredDrawVertId = f.id as number;
          map.setFeatureState({ source: 'draw-verts', id: hoveredDrawVertId }, { hover: true });
        }
      } else {
        map.getCanvas().style.cursor = 'crosshair';
        if (hoveredDrawVertId !== null) {
          map.setFeatureState({ source: 'draw-verts', id: hoveredDrawVertId }, { hover: false });
          hoveredDrawVertId = null;
        }
      }
    };

    const onDrawMouseDown = (e: maplibregl.MapMouseEvent) => {
      if (!drawingRef.current) return;

      // Only allow Left-Click (button === 0) for dragging in drawing mode
      if (e.originalEvent && e.originalEvent.button !== 0) return;

      const bbox: [maplibregl.PointLike, maplibregl.PointLike] = [
        [e.point.x - 15, e.point.y - 15],
        [e.point.x + 15, e.point.y + 15]
      ];
      const features = map.queryRenderedFeatures(bbox, { layers: ['draw-verts-l'] });
      if (features.length) {
        const f = features[0];
        const isMid = f.properties?.isMid;
        const vIdx = f.properties?.vIdx;

        if (isMid) {
          const newPts = [...vertsRef.current];
          const ptCoords = f.geometry.type === "Point" ? (f.geometry.coordinates as [number, number]) : null;
          if (ptCoords) {
            newPts.splice(vIdx + 1, 0, ptCoords);
            vertsRef.current = newPts;
            setVertCount(newPts.length);
            previewDraw();

            // Drag this new node immediately
            dragIdx = vIdx + 1;
            wasDragging = false;
            map.getCanvas().style.cursor = 'grabbing';
            map.dragPan.disable();
            e.preventDefault();
          }
        } else {
          dragIdx = vIdx;
          wasDragging = false;
          map.getCanvas().style.cursor = 'grabbing';
          map.dragPan.disable();
          e.preventDefault();
        }
      }
    };

    const onDrawMouseUp = () => {
      if (dragIdx !== -1) {
        dragIdx = -1;
        map.getCanvas().style.cursor = 'grab';
        map.dragPan.enable();
        setSnapIndicator(null);
      }
    };

    map.on("click", onClick);
    map.on("dblclick", onDbl);
    map.on("contextmenu", onContextMenu);
    map.on("mousemove", onDrawMouseMove);
    const onDrawMouseOut = () => hideCoordTip();
    map.on("mouseout", onDrawMouseOut);
    map.on("mousedown", onDrawMouseDown);
    map.on("mouseup", onDrawMouseUp);
    map.on("touchstart", onDrawTouchStart);

    return () => {
      map.off("click", onClick);
      map.off("dblclick", onDbl);
      map.off("contextmenu", onContextMenu);
      map.off("mousemove", onDrawMouseMove);
      map.off("mouseout", onDrawMouseOut);
      map.off("mousedown", onDrawMouseDown);
      map.off("mouseup", onDrawMouseUp);
      map.off("touchstart", onDrawTouchStart);
      map.off("touchmove", onDrawTouchMove);
      map.off("touchend", onDrawTouchEnd);
      map.dragPan.enable();
      if (hoveredDrawVertId !== null) {
        map.setFeatureState({ source: 'draw-verts', id: hoveredDrawVertId }, { hover: false });
      }
    };
  }, [previewDraw, finishDraw]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && drawingRef.current) {
        drawingRef.current = false;
        setDrawing(false);
        setStatus("ยกเลิกการวาด");
        if (mapRef.current) {
          mapRef.current.getCanvas().style.cursor = "";
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const startDrawFlow = async () => {
    // Quota: block starting another draw once the project is at its plot
    // limit (guests are prompted to log in / register), or when this would
    // start a new project past the project limit. Runs on every click, so
    // the popup re-appears each time after closing.
    if (blockPlotCount(drawnParcels.length + hiddenProjectPlots.length + 1)) return;
    if (await blockNewProject(() => void startDrawFlow())) return;
    const map = mapRef.current;
    if (!map) return;
    navMarkerRef.current?.remove();
    navMarkerRef.current = null;
    if (isMobile()) {
      setIsPanelOpen(false);
    } else {
      setIsPanelOpen(true);
    }
    drawingRef.current = true;
    setDrawing(true);
    map.getCanvas().style.cursor = 'crosshair';
    setStatus("โหมดวาด — คลิกเพื่อเพิ่มจุด | คลิกขวา หรือ Double-click เพื่อปิดแปลง | Esc ยกเลิก");

    if (drawnParcels.length === 0) {
      if (locationMethod === "coord") {
        if (coordMode === "latlng") {
          const la = parseFloat(coordLat.replace(/,/g, '')), lo = parseFloat(coordLng.replace(/,/g, ''));
          if (!isNaN(la) && !isNaN(lo) && la >= -90 && la <= 90 && lo >= -180 && lo <= 180) {
            map.flyTo({ center: [lo, la], zoom: 15, duration: MAP_DRAW_ANIMATION_DURATION, essential: true });
          }
        } else {
          const ev = parseFloat(coordE.replace(/,/g, '')), nv = parseFloat(coordN.replace(/,/g, ''));
          if (!isNaN(ev) && !isNaN(nv)) {
            try {
              const { lat: la, lng: lo } = utmToLatLng(ev, nv, coordUtmZone, true);
              if (la >= -90 && la <= 90 && lo >= -180 && lo <= 180) {
                map.flyTo({ center: [lo, la], zoom: 15, duration: MAP_DRAW_ANIMATION_DURATION, essential: true });
              }
            } catch { /* ignore invalid coords */ }
          }
        }
      }
    }
  };

  // "ค้นหาจากพิกัด" (Search by coordinates) — "lat, lng" or UTM X/Y; locate the point via /plots/locate,
  // then tour down to it + drop a marker if serviced. Closes the map card on success.
  const handleCoordSearch = async () => {
    const map = mapRef.current;
    let la: number, lo: number;
    if (coordMode === "utm") {
      const ev = parseFloat(coordE.replace(/,/g, '')), nv = parseFloat(coordN.replace(/,/g, ''));
      if (isNaN(ev) || isNaN(nv)) {
        setNavError("กรุณากรอกพิกัด X (E) และ Y (N) ให้ถูกต้อง");
        return;
      }
      try {
        ({ lat: la, lng: lo } = utmToLatLng(ev, nv, coordUtmZone, true));
      } catch {
        setNavError("กรุณากรอกพิกัด X (E) และ Y (N) ให้ถูกต้อง");
        return;
      }
    } else {
      // "12.7869, 101.2564" — comma and/or whitespace between the two numbers
      const parts = coordLatLngText.trim().split(/[\s,]+/).filter(Boolean);
      la = parts.length === 2 ? Number(parts[0]) : NaN;
      lo = parts.length === 2 ? Number(parts[1]) : NaN;
    }

    if (isNaN(la) || isNaN(lo) || la < -90 || la > 90 || lo < -180 || lo > 180) {
      setNavError(coordMode === "utm" ? "กรุณากรอกพิกัด X (E) และ Y (N) ให้ถูกต้อง" : "กรุณากรอกพิกัดในรูปแบบ ละติจูด, ลองจิจูด เช่น 12.7869, 101.2564");
      return;
    }

    setNavSearching(true);
    setNavError(null);
    try {
      const [result] = await getPlotsLocate([
        { id: "nav-point", geometry: { type: "Point", coordinates: [lo, la] } },
      ]);

      if (!result?.supported) {
        setNavError("พิกัดนี้ไม่อยู่ในพื้นที่จังหวัดที่ให้บริการ");
        navMarkerRef.current?.remove();
        navMarkerRef.current = null;
        return;
      }

      if (map) {
        // Don't let the page-load default (ภาคตะวันออก → ระยอง) land mid-tour.
        clearDefaultAreaTimers();
        playTour(result, { kind: "point", center: [lo, la], zoom: 17 });

        if (!navMarkerRef.current) {
          const el = document.createElement("div");
          el.innerHTML = '<i class="bi bi-geo-alt-fill" style="font-size: 42px; color: #dc2626; filter: drop-shadow(0 2px 3px rgba(0,0,0,0.35));"></i>';
          navMarkerRef.current = new maplibregl.Marker({ element: el, anchor: "bottom" });
        }
        navMarkerRef.current.setLngLat([lo, la]).addTo(map);
      }
      setCoordPickerOpen(false);
    } catch (err) {
      console.error("plots/locate search failed:", err);
      setNavError("เกิดข้อผิดพลาดในการค้นหาพิกัด กรุณาลองใหม่อีกครั้ง");
    } finally {
      setNavSearching(false);
    }
  };

  // Clear district/subdistrict and zoom the map back out to the selected province (e.g. Rayong)
  const zoomToSelectedProvince = useCallback(() => {
    const map = mapRef.current;
    if (!map || !mapLoadedRef.current || !selectedProvince) return;
    // An explicit "zoom to province" cancels any restore-time zoom suppression —
    // otherwise the boundary-hook redraw below (amphoe-clear branch) would skip
    // its zoom and the map would stay parked on the restored plots.
    suppressBoundaryZoomRef.current = false;
    if (selectedAmphoe || selectedTambon) {
      // Clearing district/subdistrict makes the boundary hook redraw + zoom to the province.
      setSelectedAmphoe("");
      setSelectedTambon("");
    } else {
      // District already empty — zoom to the province directly.
      fetch(`/api/geojson/boundary?province=${encodeURIComponent(selectedProvince)}`)
        .then(r => (r.ok ? r.json() : null))
        .then(fc => { if (fc?.features?.length) zoomToGeoJSONFeatures(fc.features, map); })
        .catch(() => {});
    }
  }, [selectedProvince, selectedAmphoe, selectedTambon, setSelectedAmphoe, setSelectedTambon]);

  const clearDraw = () => {
    keepViewOnSearchRef.current = false;
    vertsRef.current = [];
    syncDrawVerts();
    finalGJRef.current = null;
    drawingRef.current = false;
    setDrawing(false);
    setDrawDone(false);
    setVertCount(0);
    setDrawPreview("—");
    setAreaError(null);
    setHasGeom(false);
    setDrawnGeometry(null);
    setSearchCount(null);
    setSearchErr(null);
    setSearchTruncated(false);
    setParcelFeatures([]);
    setShpFile(null);
    setShpStatus(null);
    setDrawnParcels([]);
    setPlotsSaved(false);
    setProjectType(null);
    setCoordLat("");
    setCoordLng("");
    setCoordLatLngText("");
    setCoordE("");
    setCoordN("");
    setCoordUtmZone(47);
    const map = mapRef.current;
    if (map && mapLoadedRef.current) {
      (map.getSource("draw-line") as maplibregl.GeoJSONSource | undefined)?.setData(emptyFC());
      (map.getSource("draw-fill") as maplibregl.GeoJSONSource | undefined)?.setData(emptyFC());
      (map.getSource("draw-verts") as maplibregl.GeoJSONSource | undefined)?.setData(emptyFC());
      (map.getSource("plot") as maplibregl.GeoJSONSource | undefined)?.setData(emptyFC());
      (map.getSource("matched-parcels") as maplibregl.GeoJSONSource | undefined)?.setData(emptyFC());
      map.getCanvas().style.cursor = "";
    }
    setCurrentStep(1);
    setIsPanelOpen(true);
    zoomToSelectedProvince();
  };

  // Logging out mid-session: the in-progress project belongs to the account
  // that just left, so keep drawing against it and every save/assess 403s
  // (PATCH /api/plots/<id> with no auth). Wipe the drawing session back to a
  // fresh-page-load state — detach the DB project, clear drawn plots + the
  // stashed guest snapshot, and drop the ?project=/?action= deep-link so it
  // isn't re-loaded.
  const prevUserRef = useRef(user);
  useEffect(() => {
    const justLoggedOut = !!prevUserRef.current && !user;
    prevUserRef.current = user;
    if (!justLoggedOut) return;

    cancelTour();
    setActiveDbProjectId(null);
    setActiveGuestKey(null);
    setResetProjectToken(t => t + 1); // → ParcelResultsPanel drops dbProjectId/guestUserId
    resetProjectHome();
    setExistingProjectPlots([]);
    setHiddenProjectPlots([]);
    setEditingPlotId(null);
    setRawPlantationInfo([]);
    setProjectName("");
    try {
      sessionStorage.removeItem(MAP_DRAW_RESUME_KEY);
      localStorage.removeItem("guest_user_id");
    } catch { /* storage unavailable */ }
    reconcileRanRef.current = false;
    refPlotsLoadedRef.current = false;
    clearDraw();
    if (searchParams?.get("project") || searchParams?.get("action") || searchParams?.get("plotId")) {
      router.replace("/map-draw");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  /**
   * Remove ONE saved plot from its DB project. The plots API has no per-plot
   * DELETE: PATCH /api/plots/<projectId> with the remaining frontendPlots
   * soft-deletes the missing ones (reconcileRemovedPlots), the same way the
   * plot detail page deletes a plot. Only when it was the project's last plot
   * is the project itself soft-deleted. The remaining list is read from the
   * server, so unsaved local plots / plots hidden in single-plot edit mode are
   * never dropped by accident.
   */
  const deleteSavedPlot = useCallback(async (projectId: number, polygonId: string) => {
    let guestKey: string | null = null;
    if (!user) {
      guestKey = activeGuestKey;
      if (!guestKey) {
        try { guestKey = localStorage.getItem("guest_user_id"); } catch { /* unavailable */ }
      }
    }
    const guestQuery = guestKey ? `&guest_user_id=${encodeURIComponent(guestKey)}` : "";
    const res = await fetch(`/api/plots?id=${encodeURIComponent(String(projectId))}${guestQuery}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`load project plots failed: ${res.status}`);
    const data = await res.json();
    const serverPlots: any[] = Array.isArray(data?.plots) ? data.plots : [];
    // Not saved yet (e.g. drawn this session, never saved) → nothing to delete in DB.
    if (!serverPlots.some(p => String(p.id) === String(polygonId))) return;

    const remaining = serverPlots.filter(p => String(p.id) !== String(polygonId));
    if (remaining.length === 0) {
      const delRes = await fetch(
        `/api/plots/${projectId}${guestKey ? `?guest_user_id=${encodeURIComponent(guestKey)}` : ""}`,
        { method: "DELETE" },
      );
      if (!delRes.ok) throw new Error(`delete project failed: ${delRes.status}`);
      // Project is gone: detach so the next save creates a fresh project.
      setActiveDbProjectId(null);
      setResetProjectToken(t => t + 1);
      return;
    }
    const patchRes = await fetch(`/api/plots/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        frontendPlots: remaining.map(({ dbProjectId: _ignore, ...rest }) => rest),
        ...(guestKey ? { userId: guestKey } : {}),
      }),
    });
    if (!patchRes.ok) throw new Error(`delete plot failed: ${patchRes.status}`);
  }, [user, activeGuestKey]);

  const deleteParcel = useCallback((idx: number) => {
    const prev = drawnParcelsRef.current;
    const featToDelete = prev[idx];
    if (!featToDelete) return;
    const props = (featToDelete.properties || {}) as any;

    // Persisted plot → remove just this plot from its project (never the
    // whole project, which DELETE /api/plots/<projectId> would do).
    const projectId: number | null = props.dbProjectId ?? activeDbProjectId ?? null;
    if (projectId && props.id) {
      deleteSavedPlot(projectId, String(props.id)).catch(err => {
        console.error("Failed to delete plot", err);
        setErrorPopup({
          title: "ลบแปลงไม่สำเร็จ",
          desc: "ไม่สามารถลบแปลงออกจากโครงการที่บันทึกไว้ได้ กรุณาลองใหม่อีกครั้ง",
        });
      });
    }

    // Plots are numbered 1..N in creation order (the order /api/plots returns
    // and new plots are appended in), the same numbering the project pages
    // use. Renumber after a delete so "แปลงที่ N" stays in step with them.
    // Not in single-plot edit mode: there the plot keeps its project-wide
    // number, which the step-3 merge sorts the hidden plots against.
    const renumber = hiddenProjectPlots.length === 0;
    const next = prev
      .filter((_, i) => i !== idx)
      .map((f, i) => renumber
        ? { ...f, properties: { ...(f.properties || {}), plot_index: String(i + 1) } }
        : f);
    const map = mapRef.current;

    // LU features and per-plot checked state are keyed by POSITION
    // (plot_index === String(pos + 1)): drop the deleted plot's land-use
    // polygons right away and shift the later plots down one, so its green
    // area disappears from the map immediately (not only after the re-search).
    const delPos = idx + 1;
    const shiftedLu = parcelFeatures
      .filter(f => parseInt(String((f.properties as any)?.plot_index), 10) !== delPos)
      .map(f => {
        const pi = parseInt(String((f.properties as any)?.plot_index), 10);
        return pi > delPos
          ? { ...f, properties: { ...(f.properties || {}), plot_index: String(pi - 1) } }
          : f;
      });
    const shiftedChecked: Record<number, Record<string, boolean>> = {};
    Object.entries(allPlotsCheckedRef.current).forEach(([k, v]) => {
      const n = parseInt(k, 10);
      if (n < idx) shiftedChecked[n] = v;
      else if (n > idx) shiftedChecked[n - 1] = v;
    });
    allPlotsCheckedRef.current = shiftedChecked;

    if (map && mapLoadedRef.current) {
      (map.getSource("plot") as maplibregl.GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: next });
      (map.getSource("matched-parcels") as maplibregl.GeoJSONSource | undefined)?.setData(
        next.length === 0 ? emptyFC() : { type: "FeatureCollection", features: shiftedLu },
      );
    }

    if (next.length === 0) {
      setHasGeom(false);
      setParcelFeatures([]);
    } else {
      setParcelFeatures(shiftedLu);
      // Re-run the LU search for the remaining plots, keeping the current view.
      needsPlantationSearchRef.current = true;
      keepViewOnSearchRef.current = true;
    }
    drawnParcelsRef.current = next;
    setDrawnParcels(next);
    // Single-plot edit mode keeps the project's other plots for the step-3
    // merge / save; make sure the deleted plot can't come back through them.
    if (props.id) {
      setExistingProjectPlots(list => list.filter((x: any) => String(x?.id) !== String(props.id)));
      setHiddenProjectPlots(list => list.filter(x => String((x.properties as any)?.id) !== String(props.id)));
    }
  }, [parcelFeatures, activeDbProjectId, deleteSavedPlot, hiddenProjectPlots]);

  // Single-plot boundary edit (?plotId=): only the edited plot is in the panel.
  // Outline the project's other plots on the map as a read-only reference
  // (the ref-project-plots layer takes no clicks), so the user still sees the
  // whole project. The step-3 merge empties hiddenProjectPlots, clearing it.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;
    (map.getSource("ref-project-plots") as maplibregl.GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: hiddenProjectPlots,
    });
  }, [hiddenProjectPlots, mapLoaded]);

  // Safety net: the plot being edited is no longer on screen (e.g. deleted).
  // Single-plot edit mode would otherwise strand the user: an empty panel
  // whose status warning blocks every action, the other plots hidden until a
  // process that can't run, and ?plotId= keeping the draw buttons disabled.
  // Leave edit mode: show the project's remaining plots as a normal project,
  // or start over when none are left.
  useEffect(() => {
    if (!editingPlotId || drawing || drawnParcels.length > 0) return;

    if (hiddenProjectPlots.length === 0) {
      handleConfirmStep1(); // full reset; also drops ?project=/?plotId=
      return;
    }

    // Hidden plots keep their project-wide numbers; renumber them 1..N.
    const restored = [...hiddenProjectPlots]
      .sort((a, b) =>
        (parseInt((a.properties as any)?.plot_index, 10) || 0) -
        (parseInt((b.properties as any)?.plot_index, 10) || 0))
      .map((f, i) => ({ ...f, properties: { ...(f.properties || {}), plot_index: String(i + 1) } }));

    // Same land-use restore as the add-plot loader.
    const luFeats: GeoJSON.Feature[] = [];
    const checked: Record<number, Record<string, boolean>> = {};
    let hasLu = false;
    restored.forEach((f, i) => {
      const props = (f.properties || {}) as any;
      const luPolys = props.backendData?.lu_polygon;
      if (Array.isArray(luPolys) && luPolys.length > 0) {
        hasLu = true;
        luPolys.forEach((lf: any) => {
          if (lf?.geometry) {
            luFeats.push({ type: "Feature", geometry: lf.geometry, properties: { ...(lf.properties || {}), plot_index: String(i + 1) } });
          }
        });
      } else {
        luFeats.push(f);
      }
      const saved = props.luChecked;
      checked[i] = (saved && typeof saved === "object" && !Array.isArray(saved) && Object.keys(saved).length > 0)
        ? saved
        : { A: true, A302: true };
    });

    drawnParcelsRef.current = restored;
    setDrawnParcels(restored);
    setParcelFeatures(luFeats);
    if (hasLu) {
      allPlotsCheckedRef.current = checked;
      handleLandUseChange(checked);
    } else {
      needsPlantationSearchRef.current = true;
      keepViewOnSearchRef.current = true;
    }
    const map = mapRef.current;
    if (map && mapLoadedRef.current) {
      (map.getSource("matched-parcels") as maplibregl.GeoJSONSource | undefined)?.setData({
        type: "FeatureCollection",
        features: hasLu ? luFeats : restored,
      });
    }
    setHiddenProjectPlots([]);
    setExistingProjectPlots([]);
    setEditingPlotId(null);
    setCollapsePlotsToken(t => t + 1);
    setSearchCount(restored.length);
    setCurrentStep(2);
    setStatus("แสดงแปลงทั้งหมดในโครงการ");

    // Drop ?plotId= (and action) so the draw buttons work again; keep
    // ?project= so a reload shows the whole project (add-plot mode). Mark the
    // project as loaded so the add-plot loader doesn't re-fetch it, possibly
    // before the delete has reached the server.
    refPlotsLoadedRef.current = true;
    const proj = searchParams?.get("project");
    router.replace(proj ? `/map-draw?project=${encodeURIComponent(proj)}` : "/map-draw");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingPlotId, drawing, drawnParcels.length, hiddenProjectPlots]);

  const cancelDrawMode = useCallback(() => {
    drawingRef.current = false;
    setDrawing(false);
    vertsRef.current = [];
    syncDrawVerts();
    setStatus("ยกเลิกการวาด");
    setIsPanelOpen(true);
    const map = mapRef.current;
    if (map) {
      map.getCanvas().style.cursor = '';
      (map.getSource("draw-line") as maplibregl.GeoJSONSource).setData(emptyFC());
      (map.getSource("draw-fill") as maplibregl.GeoJSONSource).setData(emptyFC());
      (map.getSource("draw-verts") as maplibregl.GeoJSONSource).setData(emptyFC());
    }
    // Cancelling a "draw more" pass with existing plots keeps the current
    // view (the Home button returns to the project view). With nothing drawn
    // yet, go back to the selected region as before.
    if (drawnParcels.length === 0) {
      zoomToSelectedProvince();
    }
  }, [zoomToSelectedProvince, drawnParcels]);

  const cancelSearch = useCallback(() => {
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    setSearchRunning(false);
    setCurrentStep(1);
    setSearchCount(null);
    setSearchErr(null);
    setSearchTruncated(false);
    setParcelFeatures([]);
    const map = mapRef.current;
    if (map && mapLoadedRef.current) {
      (map.getSource("matched-parcels") as maplibregl.GeoJSONSource | undefined)?.setData(emptyFC());
    }
    zoomToSelectedProvince();
  }, [zoomToSelectedProvince]);


  // ===== PLANTATION INFO (rubber area search via backend) =====
  const runPlantationInfo = useCallback(async (projType?: string | null) => {
    const activeProjType = projType !== undefined ? projType : projectType;
    if (drawnParcels.length === 0) {
      setSearchErr("กรุณาวาดแปลงหรืออัปโหลด Shapefile ก่อน");
      return;
    }

    const totalRai = totalDrawnArea / 1600;
    if (totalRai < 1) {
      setAreaError({ rai: totalRai, sqm: totalDrawnArea, tooSmall: true });
      return;
    }

    // Build combined geometry only for drawnGeometry state tracking
    const rings: GeoJSON.Position[][][] = drawnParcels.flatMap(p => {
      if (p.geometry.type === "Polygon") return [(p.geometry as GeoJSON.Polygon).coordinates];
      if (p.geometry.type === "MultiPolygon") return (p.geometry as GeoJSON.MultiPolygon).coordinates;
      return [];
    });
    setDrawnGeometry({ type: "MultiPolygon", coordinates: rings });
    setSearchRunning(true);
    setSearchErr(null);
    setSearchCount(null);
    setSearchTruncated(false);

    try {
      const allFeatures: GeoJSON.Feature[] = [];
      const allLUStats: { lu_class: string; area_percent: number }[] = [];
      const allRawPlantationInfo: any[] = [];
      // Plots whose polygon crosses itself (backend GEOS TopologyException).
      const selfIntersections: { plotNum: string; at: [number, number] | null }[] = [];

      // Send one request per parcel — avoids 500 errors from combined MultiPolygon
      // and ensures each parcel's LU data is assigned directly by index
      for (let pi = 0; pi < drawnParcels.length; pi++) {
        const parcel = drawnParcels[pi];
        // LU features are tagged with the parcel's POSITION in drawnParcels
        // (1-based), not the parcel's own plot_index: the LU fill filter
        // (handleLandUseChange) and the panel's per-plot LU lookups are keyed
        // by position. The parcel's plot_index is its project-wide number
        // (e.g. "5" when editing one plot of a project) and must stay that way
        // so the step-3 merge sorts and numbers plots correctly.
        const plotIndexStr = String(pi + 1);
        try {
          const result = await getPlotsInfo({
            id: `parcel-${pi}-${Date.now()}`,
            geometry: sanitizePolygonForApi(parcel.geometry),
            project_type: activeProjType,
            output_crs: "EPSG:4326",
          });
          allRawPlantationInfo.push(result);

          const luPolygons = result.lu_polygon ?? [];
          if (luPolygons.length > 0) {
            luPolygons.forEach(lu => {
              allLUStats.push({ lu_class: lu.lu_class, area_percent: lu.area_percent });
              allFeatures.push({
                type: "Feature",
                geometry: lu.geometry,
                properties: {
                  plot_index: plotIndexStr,
                  lu_class: lu.lu_class,
                  lu_class_desc_th: lu.lu_class_desc_th,
                  area_m2: lu.area_m2,
                  area_percent: lu.area_percent,
                  lu_year: lu.lu_year ?? null,
                },
              });
            });
          } else {
            // No LU data returned — use the drawn parcel as a fallback feature
            allFeatures.push({
              type: "Feature",
              geometry: parcel.geometry,
              properties: {
                plot_index: plotIndexStr,
                lu_class: null,
                lu_class_desc_th: null,
                area_m2: null,
                area_percent: null,
              },
            });
          }
          if (result.status.status === "error") {
            const sc = result.status.status_code;
            throw new Error(`[API_ERR]${sc || ""}|${result.status.message || ""}`);
          }
        } catch (parcelErr) {
          console.error(`[KeptCarbon] plantation-info error parcel ${pi}:`, parcelErr);

          const errMsg = parcelErr instanceof Error ? parcelErr.message : String(parcelErr);

          let sc = "";
          let backendMessage = "";

          if (errMsg.startsWith("[API_ERR]")) {
            const parts = errMsg.substring(9).split("|");
            sc = parts[0];
            backendMessage = parts[1] || "";
          } else {
            let backendErrData: any = null;
            const jsonMatch = errMsg.match(/Backend API error: \d+ (\{.*\})/);
            if (jsonMatch && jsonMatch[1]) {
              try { backendErrData = JSON.parse(jsonMatch[1]); } catch (e) { }
            }
            sc = backendErrData?.status_code || backendErrData?.status?.status_code || "";
            backendMessage = backendErrData?.message || backendErrData?.status?.message || "";
          }

          // Self-intersecting polygon: normally refused in the browser before
          // any request (findSelfIntersection), but GEOS can still reject
          // edge cases (near-touching edges, rounding, plots saved before the
          // check). The backend then fails with "TopologyException: Input geom
          // 1 is invalid: Self-intersection at <lon> <lat>". Keep the plot so
          // the user can fix its nodes, and name the spot in a popup.
          const isSelfIntersection = /self-intersection|topologyexception/i.test(`${errMsg} ${backendMessage}`);
          let selfIntersectionAt: [number, number] | null = null;
          if (isSelfIntersection) {
            const m = `${errMsg} ${backendMessage}`.match(/self-intersection at (-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/i);
            selfIntersectionAt = m ? [parseFloat(m[1]), parseFloat(m[2])] : null;
            selfIntersections.push({
              plotNum: String((parcel.properties as any)?.plot_index || pi + 1),
              at: selfIntersectionAt,
            });
          }

          // Per-parcel geometry/coverage errors: tag with the failing parcel's
          // index so the outer catch can roll back just this parcel instead of
          // discarding every already-valid (possibly already-saved) parcel.
          const throwParcelIssue = (msg: string): never => {
            const e: any = new Error(msg);
            e.parcelIndex = pi;
            throw e;
          };

          if (sc === "E01" || errMsg.includes('"status_code":"E01"') || errMsg.includes('"E01"')) {
            throwParcelIssue("พื้นที่ไม่อยู่ในขอบเขตประเทศไทย กรุณาระบุพื้นที่ใหม่");
          }
          if (sc === "E02" || errMsg.includes('"status_code":"E02"') || errMsg.includes('"E02"')) {
            throwParcelIssue("พื้นที่ที่กำหนดไม่อยู่ในพื้นที่ที่ให้บริการ กรุณาระบุพื้นที่ใหม่");
          }
          if (sc === "E04" || errMsg.includes('"status_code":"E04"') || errMsg.includes('"E04"')) {
            throw new Error("ไม่พบข้อมูลปีปลูกในฐานข้อมูล กรุณาระบุปีปลูก (พ.ศ.) ในช่องกรอกข้อมูล");
          }

          // If it's a validation error or known English error, we should probably throw it too,
          // but for general errors, maybe we can fallback to allow the user to manually enter data
          const engMsg = backendMessage.toLowerCase();
          if (!isSelfIntersection && (engMsg.includes("invalid") && engMsg.includes("polygon") || errMsg.toLowerCase().includes("invalid polygon"))) {
            throwParcelIssue("รูปทรงหรือขอบเขตพื้นที่ไม่ถูกต้อง กรุณาลบแล้ววาดแปลงใหม่");
          }
          if (!isSelfIntersection && (engMsg.includes("geometry") || errMsg.toLowerCase().includes("geometry"))) {
            throwParcelIssue("ข้อมูลพิกัดพื้นที่ไม่ถูกต้อง กรุณาลบแล้ววาดแปลงใหม่");
          }

          // Fallback: use drawn parcel geometry when API fails for other unknown reasons
          allFeatures.push({
            type: "Feature",
            geometry: parcel.geometry,
            properties: {
              plot_index: plotIndexStr,
              lu_class: null,
              lu_class_desc_th: null,
              area_m2: null,
              area_percent: null,
            },
          });

          allRawPlantationInfo.push({
            polygon_id: `parcel-${pi}-${Date.now()}`,
            province_code: "",
            geometry: sanitizePolygonForApi(parcel.geometry),
            area_m2: polygonAreaM2((parcel.geometry as any).coordinates[0] as any),
            status: { status: "error", status_code: sc, message: backendMessage },
            lu_polygon: []
          });
        }
      }

      setRawPlantationInfo(allRawPlantationInfo);

      if (selfIntersections.length > 0) {
        const lines = selfIntersections.map(({ plotNum, at }) =>
          at
            ? `แปลงที่ ${plotNum}: เส้นขอบตัดกันที่พิกัด ${at[1].toFixed(4)}, ${at[0].toFixed(4)}`
            : `แปลงที่ ${plotNum}: เส้นขอบตัดกันเอง`);
        setErrorPopup({
          title: "รูปแปลงมีเส้นขอบตัดกันเอง",
          desc: `${lines.join("\n")}\nกรุณาลากหรือลบจุดให้เส้นขอบไม่ไขว้กัน แล้วระบบจะค้นหาข้อมูลการใช้ประโยชน์ที่ดินให้อีกครั้ง`,
        });
      }

      const map = mapRef.current;
      if (map && mapLoadedRef.current) {
        (map.getSource("matched-parcels") as maplibregl.GeoJSONSource | undefined)
          ?.setData({ type: "FeatureCollection", features: allFeatures });
        handleLandUseChange(allPlotsCheckedRef.current);
        // After a vertex edit, keep the user's current zoom/position.
        if (allFeatures.length > 0 && !keepViewOnSearchRef.current) {
          if (drawnParcels.length >= 2) {
            // Multiple plots — fit the whole group instead of jumping to just the last one.
            const bounds = new maplibregl.LngLatBounds();
            drawnParcels.forEach(p => {
              const geom = p.geometry as GeoJSON.Polygon | GeoJSON.MultiPolygon;
              if (geom.type === 'Polygon') {
                geom.coordinates[0].forEach((coord: any) => bounds.extend(coord));
              } else if (geom.type === 'MultiPolygon') {
                geom.coordinates.forEach(poly => poly[0].forEach((coord: any) => bounds.extend(coord)));
              }
            });
            if (!bounds.isEmpty()) {
              map.fitBounds(bounds, {
                padding: 60,
                duration: MAP_DRAW_ANIMATION_DURATION,
                easing: (t) => t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t
              });
            }
          } else {
            // Zoom to perfectly fit the newly drawn plot (the only one in drawnParcels)
            const lastParcel = drawnParcels[drawnParcels.length - 1];
            if (lastParcel) {
              const bounds = new maplibregl.LngLatBounds();
              const geom = lastParcel.geometry as GeoJSON.Polygon | GeoJSON.MultiPolygon;
              if (geom.type === 'Polygon') {
                geom.coordinates[0].forEach((coord: any) => bounds.extend(coord));
              } else if (geom.type === 'MultiPolygon') {
                geom.coordinates[0][0].forEach((coord: any) => bounds.extend(coord));
              }
              if (!bounds.isEmpty()) {
                map.fitBounds(bounds, {
                  padding: 60,
                  duration: MAP_DRAW_ANIMATION_DURATION,
                  easing: (t) => t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t
                });
              }
            }
          }
        }
      }

      setParcelFeatures(allFeatures);

      if (allLUStats.length === 0) {
        const hasRealLU = allFeatures.some(f => f.properties?.lu_class != null);
        if (hasRealLU) {
          setSearchCount(allFeatures.length);
          setStatus("พบข้อมูลบางส่วน");
        } else {
          // No LU data back from API — proceed with empty data so the form still opens
          setSearchCount(0);
          setStatus("ไม่พบข้อมูลการใช้ที่ดิน — สามารถกรอกข้อมูลแปลงต่อได้");
        }
      } else {
        const rubberStats = allLUStats.filter(lu => lu.lu_class === "A302");
        const rubberPct = drawnParcels.length > 0
          ? rubberStats.reduce((s, lu) => s + lu.area_percent, 0) / drawnParcels.length
          : 0;
        setSearchCount(allLUStats.length);
        const rubberNote = rubberStats.length > 0 ? ` · ยางพารา A302 ${rubberPct.toFixed(1)}%` : " · ไม่พบยางพารา";
        setStatus(`พบ ${allLUStats.length} พื้นที่ใช้ที่ดิน${rubberNote}`);
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const failedParcelIndex = (err as any)?.parcelIndex;

      if (errorMsg === "พื้นที่ไม่อยู่ในขอบเขตประเทศไทย กรุณาระบุพื้นที่ใหม่" ||
        errorMsg === "พื้นที่ที่กำหนดไม่อยู่ในพื้นที่ที่ให้บริการ กรุณาระบุพื้นที่ใหม่" ||
        errorMsg === "รูปทรงหรือขอบเขตพื้นที่ไม่ถูกต้อง กรุณาลบแล้ววาดแปลงใหม่" ||
        errorMsg === "ข้อมูลพิกัดพื้นที่ไม่ถูกต้อง กรุณาลบแล้ววาดแปลงใหม่") {

        setErrorPopup({
          title: "ไม่สามารถดำเนินการได้",
          desc: errorMsg
        });
        // Roll back only the parcel that failed — keep any other already-valid
        // (possibly already-saved) parcels/project intact and stay on step 2.
        // Only fall back to step 1 if that failed parcel was the only one drawn.
        if (typeof failedParcelIndex === "number") {
          deleteParcel(failedParcelIndex);
          if (drawnParcels.length <= 1) {
            setCurrentStep(1);
          }
        }
      } else if (errorMsg === "ไม่พบข้อมูลปีปลูกในฐานข้อมูล กรุณาระบุปีปลูก (พ.ศ.) ในช่องกรอกข้อมูล") {
        setErrorPopup({
          title: "แจ้งเตือนข้อมูล",
          desc: errorMsg
        });
      } else {
        setSearchErr(errorMsg);
      }
    } finally {
      setSearchRunning(false);
    }
  }, [drawnParcels, totalDrawnArea, handleLandUseChange, projectType, deleteParcel]);

  const handleProjectTypeChange = useCallback((type: "replanting" | "existing") => {
    setProjectType(type);
  }, []);

  useEffect(() => {
    runPlantationInfoRef.current = runPlantationInfo;
  }, [runPlantationInfo]);

  // Auto-trigger plantation info search when new parcels are drawn
  useEffect(() => {
    if (needsPlantationSearchRef.current && drawnParcels.length > 0) {
      needsPlantationSearchRef.current = false;
      runPlantationInfoRef.current(projectType);
    }
  }, [drawnParcels, projectType]);

  // Search is auto-triggered after finishDraw or loadShp


  // ===== SHP IMPORT =====
  const onShpSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    clearDraw();
    setShpFile(f);
    setShpStatus({ msg: `✓ เลือกไฟล์: ${f.name}`, ok: true });
    e.target.value = "";
  };

  const loadShp = async () => {
    if (!shpFile) return;
    setShpStatus({ msg: "กำลังอ่านไฟล์..." });
    try {
      const zip = await JSZip.loadAsync(shpFile);
      const fns = Object.keys(zip.files);
      const sk = fns.find((f) => f.toLowerCase().endsWith(".shp"));
      const dk = fns.find((f) => f.toLowerCase().endsWith(".dbf"));
      const pk = fns.find((f) => f.toLowerCase().endsWith(".prj"));
      if (!sk) throw new Error("ไม่พบไฟล์ .shp ใน zip");
      const shpBuf = await zip.files[sk].async("arraybuffer");
      const dbfBuf = dk ? await zip.files[dk].async("arraybuffer") : undefined;
      const shapefile = await import("shapefile");
      const src = await shapefile.open(shpBuf, dbfBuf);
      const rawFeats: GeoJSON.Feature[] = [];
      let r;
      while (!(r = await src.read()).done) rawFeats.push(r.value);
      if (!rawFeats.length) throw new Error("ไม่พบ Feature ในไฟล์");

      // Detect projection from .prj, or auto-detect UTM zone from coordinates
      let utm: { zone: number; isNorth: boolean } | undefined;
      if (pk) {
        const prjText = await zip.files[pk].async("string");
        utm = detectUtmFromPrj(prjText) ?? undefined;
      }
      // If no .prj or not parseable, check first coordinate for UTM range and auto-detect
      if (!utm) {
        const sample = (rawFeats[0]?.geometry as any)?.coordinates;
        const flat = (function first(c: any): [number, number] | null {
          if (!Array.isArray(c)) return null;
          if (typeof c[0] === "number") return c as [number, number];
          return first(c[0]);
        })(sample);
        if (flat && (Math.abs(flat[0]) > 2000 || Math.abs(flat[1]) > 2000)) {
          utm = detectUtmZoneAuto(flat[0], flat[1]) ?? undefined;
          if (!utm) throw new Error("ไม่สามารถตรวจจับระบบพิกัดได้ กรุณาใส่ไฟล์ .prj หรือแปลงเป็น WGS84 (EPSG:4326) ก่อน");
        }
      }

      const projLabel = utm ? ` (UTM Zone ${utm.zone}${utm.isNorth ? "N" : "S"} → WGS84)` : " (WGS84)";
      const feats = rawFeats.map((f) => validateAndFixGeoJSON(f, utm));

      // Collect ALL polygon features (not just the first one)
      const allPolyFeats = feats.filter(
        (f) => f.geometry?.type === "Polygon" || f.geometry?.type === "MultiPolygon",
      );
      if (!allPolyFeats.length) throw new Error("ไม่พบ Polygon");

      // Polygons whose edges cross would only fail at the backend
      // (TopologyException) — leave them out and say which ones.
      const rejected: { no: number; at: [number, number] }[] = [];
      const polyFeats = allPolyFeats.filter((f, i) => {
        const at = findGeometrySelfIntersection(f.geometry);
        if (at) rejected.push({ no: i + 1, at });
        return !at;
      });
      if (rejected.length > 0) {
        const lines = rejected.slice(0, 10).map(r => `รูปที่ ${r.no}: ตัดกันที่พิกัด ${r.at[1].toFixed(4)}, ${r.at[0].toFixed(4)}`);
        if (rejected.length > 10) lines.push(`และอีก ${rejected.length - 10} รูป`);
        setErrorPopup({
          title: "รูปแปลงมีเส้นขอบตัดกันเอง",
          desc: `ไม่ได้นำเข้า ${rejected.length} จาก ${allPolyFeats.length} รูปในไฟล์ เพราะเส้นขอบตัดกันหรือแตะกันเอง\n${lines.join("\n")}\nกรุณาแก้ไขรูปในไฟล์ แล้วอัปโหลดใหม่`,
        });
      }
      if (!polyFeats.length) throw new Error("ทุกรูปในไฟล์มีเส้นขอบตัดกันเอง กรุณาแก้ไขไฟล์แล้วอัปโหลดใหม่");

      // Quota: each polygon (MultiPolygon parts count separately, as they're
      // flattened into plots below) is one plot of a new project.
      const plotCountInFile = polyFeats.reduce(
        (n, f) => n + (f.geometry.type === "MultiPolygon" ? (f.geometry as GeoJSON.MultiPolygon).coordinates.length : 1),
        0,
      );
      if (blockPlotCount(plotCountInFile)) {
        throw new Error(`ไฟล์มี ${plotCountInFile} แปลง เกินจำนวนสูงสุด ${plotLimit} แปลงต่อโครงการ`);
      }
      if (await blockNewProject()) {
        throw new Error("จำนวนโครงการครบตามที่กำหนดแล้ว");
      }

      // Merge all rings into one MultiPolygon for the search query
      const allRings: GeoJSON.Position[][][] = [];
      for (const f of polyFeats) {
        if (f.geometry.type === "Polygon") {
          allRings.push(f.geometry.coordinates as GeoJSON.Position[][]);
        } else if (f.geometry.type === "MultiPolygon") {
          allRings.push(...(f.geometry.coordinates as GeoJSON.Position[][][]));
        }
      }
      const searchGeom: GeoJSON.MultiPolygon = { type: "MultiPolygon", coordinates: allRings };
      finalGJRef.current = { type: "Feature", geometry: searchGeom, properties: {} };

      // Calculate total area for validation
      let totalSqm = 0;
      for (const f of polyFeats) {
        if (f.geometry.type === "Polygon") {
          totalSqm += polygonAreaM2(f.geometry.coordinates[0] as LngLat[]);
        } else if (f.geometry.type === "MultiPolygon") {
          for (const poly of f.geometry.coordinates) {
            totalSqm += polygonAreaM2(poly[0] as LngLat[]);
          }
        }
      }
      const totalRai = totalSqm / 1600;
      if (totalRai < 1) {
        setAreaError({ rai: totalRai, sqm: totalSqm, tooSmall: true });
      } else {
        setAreaError(null);
      }

      setHasGeom(true);
      const map = mapRef.current;
      if (map && mapLoadedRef.current) {
        // Show all uploaded parcels on the map
        (map.getSource("plot") as maplibregl.GeoJSONSource).setData({
          type: "FeatureCollection",
          features: polyFeats,
        });
      }
      fitPlot();

      // Auto process - ONLY if total area is >= 1 Rai
      if (totalRai >= 1) {
        // Flatten MultiPolygon features into Polygon features for drawnParcels state
        const drawableFeats: GeoJSON.Feature[] = polyFeats.flatMap(f => {
          if (f.geometry.type === "Polygon") return [f];
          if (f.geometry.type === "MultiPolygon") {
            return (f.geometry as GeoJSON.MultiPolygon).coordinates.map(coords => ({
              ...f,
              geometry: { type: "Polygon" as const, coordinates: coords },
            }));
          }
          return [];
        });
        setDrawnParcels(drawableFeats);
        needsPlantationSearchRef.current = true;
        keepViewOnSearchRef.current = false;
        extendProjectHome(drawableFeats.flatMap(f => (f.geometry as GeoJSON.Polygon).coordinates[0]));
      } else {
        setCurrentStep(1);
      }

      setShpStatus({
        msg: `✓ โหลดสำเร็จ — ${polyFeats.length} แปลง${projLabel}${totalRai < 1 ? " (พื้นที่น้อยกว่า 1 ไร่)" : ""}`,
        ok: totalRai >= 1,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setShpStatus({ msg: "" + msg });
    }
  };

  // ===== BASEMAP SWITCH =====
  const switchBasemap = (mode: "hybrid" | "sat" | "groad" | "gterrain" | "street" | "topo") => {
    setBasemap(mode);
    const map = mapRef.current;
    if (!map) return;
    (["hybrid", "sat", "groad", "gterrain", "street", "topo"] as const).forEach((m) => {
      if (map.getLayer(m)) {
        map.setLayoutProperty(m, "visibility", m === mode ? "visible" : "none");
      }
    });
  };

  // ===== SEARCH =====
  const searchLocation = async () => {
    const q = searchValue.trim();
    if (!q) {
      setSearchResults(null);
      return;
    }
    setSearchLoading(true);
    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/search?format=json&countrycodes=th&limit=5&q=${encodeURIComponent(q)}`,
      );
      const data = (await res.json()) as { display_name: string; lon: string; lat: string }[];
      setSearchResults(data);
    } catch {
      setSearchResults([]);
    }
    setSearchLoading(false);
  };

  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") searchLocation();
  };

  const pickSearchResult = (item: { display_name: string; lon: string; lat: string }) => {
    const map = mapRef.current;
    if (map) {
      map.flyTo({
        center: [parseFloat(item.lon), parseFloat(item.lat)],
        zoom: 12,
        pitch: 0,
        duration: MAP_DRAW_ANIMATION_DURATION,
        essential: true,
      });
    }
    setSearchValue(item.display_name);
    setSearchResults(null);
  };

  // ===== Outside-click close (search) =====
  useEffect(() => {
    if (!searchResults) return;
    const onClick = (e: MouseEvent) => {
      const target = e.target as Node;
      const sc = document.getElementById("search-container");
      if (searchResults && sc && !sc.contains(target)) setSearchResults(null);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [searchResults]);


  const zoomToProjectHome = useCallback(() => {
    const map = mapRef.current;
    const bounds = projectHomeBoundsRef.current;
    if (!map || !bounds) return;
    const isMob = typeof window !== "undefined" && window.innerWidth < 768;
    const pad = isMob
      ? { top: 50, bottom: 320, left: 50, right: 50 }
      : { top: 56, bottom: 56, left: 90, right: isPanelOpen ? 390 : 90 };
    try {
      map.fitBounds(bounds, { padding: pad, duration: MAP_DRAW_ANIMATION_DURATION, maxZoom: 17, essential: true });
    } catch {
      map.fitBounds(bounds, { padding: 40, duration: MAP_DRAW_ANIMATION_DURATION, maxZoom: 17, essential: true });
    }
  }, [isPanelOpen]);

  const flyToFeature = useCallback((feature: GeoJSON.Feature) => {
    const map = mapRef.current;
    if (!map || !feature.geometry) return;
    const coords = feature.geometry.type === "Polygon"
      ? (feature.geometry as GeoJSON.Polygon).coordinates[0]
      : feature.geometry.type === "MultiPolygon"
        ? (feature.geometry as GeoJSON.MultiPolygon).coordinates[0][0]
        : null;
    if (!coords?.length) return;
    const lngs = coords.map(([x]) => x);
    const lats = coords.map(([, y]) => y);
    map.fitBounds(
      [[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]],
      { padding: 80, duration: MAP_DRAW_ANIMATION_DURATION, essential: true, maxZoom: 18, easing: (t) => t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t },
    );
  }, []);


  return (
    <div
      ref={shellRef}
      className={`mds-shell${drawing ? " drawing" : ""}${panelExpanded && isPanelOpen ? " panel-expanded" : ""}${dragMapH != null ? " panel-dragging" : ""}`}
      style={dragMapH != null ? ({ ["--mds-map-h" as string]: `${dragMapH}px` } as React.CSSProperties) : undefined}
    >

      {/* ══ LEFT: Map ══ */}
      <div className="mds-map-side" ref={mapSideRef}>
        <div className="mds-map-container" ref={mapContainerRef} />
        <div
          ref={cursorCoordRef}
          aria-hidden
          style={{
            display: "none",
            position: "fixed",
            zIndex: 1000,
            pointerEvents: "none",
            padding: "2px 6px",
            borderRadius: 4,
            background: "rgba(0,0,0,0.7)",
            color: "#fff",
            fontSize: 11,
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
            whiteSpace: "nowrap",
          }}
        />

        {/* Floating search bar */}
        <div className="mds-search-wrap" id="search-container">
          <div className="mds-search-box">
            <input
              className="mds-search-input"
              type="text"
              value={searchValue}
              onChange={(e) => setSearchValue(e.target.value)}
              onKeyDown={onSearchKey}
              placeholder="ค้นหา จังหวัด, อำเภอ, ตำบล..."
            />
            <button className="mds-search-btn" onClick={searchLocation} disabled={searchLoading}>
              {searchLoading
                ? <div className="spinner-border spinner-border-sm" role="status" style={{ width: 16, height: 16, borderWidth: 2, color: "#fff" }} />
                : <i className="bi bi-search" />}
            </button>
          </div>
          {searchResults && (
            <div className="mds-search-results">
              {searchResults.length === 0 && (
                <div className="mds-search-item" style={{ color: "rgba(220,53,69,0.8)", textAlign: "center" }}>
                  ไม่พบสถานที่ที่ค้นหา
                </div>
              )}
              {searchResults.map((item, i) => (
                <div key={i} className="mds-search-item" onClick={() => pickSearchResult(item)}>
                  <i className="bi bi-compass me-2" style={{ color: "#2d9e5f" }} />
                  {item.display_name}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Area picker: region → province → amphoe → tambon */}
        {!drawing && (
          <div className="mds-area-picker">
            <button
              type="button"
              className={`mds-area-picker-btn${areaPickerOpen ? " open" : ""}`}
              onClick={() => { setAreaPickerOpen((v) => !v); setCoordPickerOpen(false); }}
              title="เลือกพื้นที่"
            >
              <i className="bi bi-pin-map" />
              <span className="mds-area-picker-label">
                {selectedTambon || selectedAmphoe || selectedProvince || selectedRegion || "เลือกพื้นที่"}
              </span>
              <i className={`bi bi-chevron-${areaPickerOpen ? "up" : "down"}`} style={{ fontSize: 12 }} />
            </button>
            {areaPickerOpen && (
              <div className="mds-area-picker-card">
                <div className="mds-basemap-header">
                  <span><i className="bi bi-pin-map me-1" /> เลือกพื้นที่</span>
                  <i className="bi bi-x" style={{ cursor: "pointer", fontSize: 18 }} onClick={() => setAreaPickerOpen(false)} />
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {/* ภาค (Region) */}
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <select className="prp-input" style={{ padding: "8px 5px", borderRadius: 8, border: "1px solid #cbd5e1", fontSize: 15, background: "#fff", width: "100%" }} value={selectedRegion} onChange={(e) => { beginAreaPick(); setSelectedRegion(e.target.value); setSelectedProvince(""); setSelectedAmphoe(""); setSelectedTambon(""); if (!e.target.value && mapRef.current) zoomToThailand(mapRef.current); }}>
                <option value="">เลือกภาค...</option>
                {serviceRegions.map(r => <option key={r} value={r}>{r}</option>)}
              </select>
            </div>

            {/* Province / Amphoe / Tambon */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 8 }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                <select className="prp-input" style={{ padding: "8px 5px", borderRadius: 8, border: "1px solid #cbd5e1", fontSize: 15, background: selectedRegion ? "#fff" : "#f8fafc", color: selectedRegion ? "#0f172a" : "#94a3b8", width: "100%" }} value={selectedProvince} onChange={(e) => { beginAreaPick(); setSelectedProvince(e.target.value); setSelectedAmphoe(""); setSelectedTambon(""); }} disabled={!selectedRegion}>
                  <option value="">เลือกจังหวัด...</option>
                  {selectedRegion && (serviceProvinces ?? []).filter(p => p.regionTh === selectedRegion).map(p => <option key={p.pCode} value={p.provinceTh}>{p.provinceTh}</option>)}
                </select>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                {amphoesFromDb.length > 0 ? (
                  <select className="prp-input" style={{ padding: "8px 5px", borderRadius: 8, border: "1px solid #cbd5e1", fontSize: 15, background: selectedProvince ? "#fff" : "#f8fafc", color: selectedProvince ? "#0f172a" : "#94a3b8", width: "100%" }} value={selectedAmphoe} onChange={(e) => { beginAreaPick(); setSelectedAmphoe(e.target.value); setSelectedTambon(""); }} disabled={!selectedProvince}>
                    <option value="">เลือกอำเภอ...</option>
                    {amphoesFromDb.map(a => <option key={a} value={a}>{a}</option>)}
                  </select>
                ) : AMPHOE_DATA[selectedProvince] ? (
                  <select className="prp-input" style={{ padding: "8px 5px", borderRadius: 8, border: "1px solid #cbd5e1", fontSize: 15, background: selectedProvince ? "#fff" : "#f8fafc", color: selectedProvince ? "#0f172a" : "#94a3b8", width: "100%" }} value={selectedAmphoe} onChange={(e) => { beginAreaPick(); setSelectedAmphoe(e.target.value); setSelectedTambon(""); }} disabled={!selectedProvince}>
                    <option value="">เลือกอำเภอ...</option>
                    {AMPHOE_DATA[selectedProvince].map(a => <option key={a} value={a}>{a}</option>)}
                  </select>
                ) : (
                  <select className="prp-input" style={{ padding: "8px 5px", borderRadius: 8, border: "1px solid #cbd5e1", fontSize: 15, background: "#f8fafc", color: "#94a3b8", width: "100%" }} disabled>
                    <option value="">{selectedProvince ? "กำลังโหลด..." : "เลือกจังหวัดก่อน"}</option>
                  </select>
                )}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                {tambonsLoading ? (
                  <select className="prp-input" style={{ padding: "8px 5px", borderRadius: 8, border: "1px solid #cbd5e1", fontSize: 15, background: "#f8fafc", color: "#94a3b8", width: "100%" }} disabled>
                    <option value="">กำลังโหลด...</option>
                  </select>
                ) : tambonsFromDb.length > 0 ? (
                  <select className="prp-input" style={{ padding: "8px 5px", borderRadius: 8, border: "1px solid #cbd5e1", fontSize: 15, background: selectedAmphoe ? "#fff" : "#f8fafc", color: selectedAmphoe ? "#0f172a" : "#94a3b8", width: "100%" }} value={selectedTambon} onChange={e => { beginAreaPick(); setSelectedTambon(e.target.value); }} disabled={!selectedAmphoe}>
                    <option value="">เลือกตำบล...</option>
                    {tambonsFromDb.map(t => <option key={t} value={t}>{t}</option>)}
                  </select>
                ) : selectedAmphoe ? (
                  <input className="prp-input" style={{ padding: "8px 5px", borderRadius: 8, border: "1px solid #cbd5e1", fontSize: 15, width: "100%", boxSizing: "border-box" }} placeholder="ตำบล..." value={selectedTambon} onChange={e => { beginAreaPick(); setSelectedTambon(e.target.value); }} />
                ) : (
                  <select className="prp-input" style={{ padding: "8px 5px", borderRadius: 8, border: "1px solid #cbd5e1", fontSize: 15, background: "#f8fafc", color: "#94a3b8", width: "100%" }} disabled>
                    <option value="">เลือกอำเภอก่อน</option>
                  </select>
                )}
              </div>
            </div>
                  {!selectedRegion || !selectedProvince ? (
                    <div style={{ color: "#f59e0b", fontSize: 12, fontWeight: 600, display: "flex", alignItems: "center", gap: 4 }}>
                      <i className="bi bi-exclamation-circle-fill" /> กรุณาเลือกภาคและจังหวัดเพื่อดำเนินการต่อ
                    </div>
                  ) : null}
                </div>
              </div>
            )}

            <button
              type="button"
              className={`mds-area-picker-btn${coordPickerOpen ? " open" : ""}`}
              onClick={() => { setCoordPickerOpen((v) => !v); setAreaPickerOpen(false); setNavError(null); }}
              title="ค้นหาจากพิกัด"
            >
              <i className="bi bi-crosshair" />
              <span className="mds-area-picker-label">ค้นหาจากพิกัด</span>
              <i className={`bi bi-chevron-${coordPickerOpen ? "up" : "down"}`} style={{ fontSize: 12 }} />
            </button>
            {coordPickerOpen && (
              <form
                className="mds-area-picker-card mds-coord-card"
                onSubmit={(e) => { e.preventDefault(); if (!navSearching) handleCoordSearch(); }}
              >
                <div className="mds-coord-head">
                  <div className="mds-coord-tabs">
                    {(["latlng", "utm"] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={coordMode === m ? "active" : ""}
                        onClick={() => { setCoordMode(m); setNavError(null); }}
                      >
                        {m === "latlng" ? "Lat / Long" : "UTM X, Y"}
                      </button>
                    ))}
                  </div>
                  <i className="bi bi-x" style={{ cursor: "pointer", fontSize: 22, color: "#64748b" }} onClick={() => setCoordPickerOpen(false)} />
                </div>

                {coordMode === "latlng" ? (
                  <>
                    <input
                      className="mds-coord-input"
                      autoFocus
                      inputMode="decimal"
                      placeholder="12.7869, 101.2564"
                      value={coordLatLngText}
                      onChange={(e) => setCoordLatLngText(e.target.value)}
                    />
                    <div className="mds-coord-hint">องศาทศนิยม คั่นด้วยจุลภาค</div>
                  </>
                ) : (
                  <>
                    <div className="mds-coord-utm">
                      <select
                        className="mds-coord-input"
                        value={coordUtmZone}
                        onChange={(e) => setCoordUtmZone(Number(e.target.value) as 47 | 48)}
                      >
                        <option value={47}>47N</option>
                        <option value={48}>48N</option>
                      </select>
                      <input
                        className="mds-coord-input"
                        autoFocus
                        inputMode="decimal"
                        placeholder="X (E)"
                        value={coordE}
                        onChange={(e) => setCoordE(e.target.value)}
                      />
                      <input
                        className="mds-coord-input"
                        inputMode="decimal"
                        placeholder="Y (N)"
                        value={coordN}
                        onChange={(e) => setCoordN(e.target.value)}
                      />
                    </div>
                    <div className="mds-coord-hint">ประเทศไทยฝั่งตะวันตกใช้โซน 47N, ฝั่งตะวันออกใช้โซน 48N</div>
                  </>
                )}

                {navError && (
                  <div style={{ color: "#dc2626", fontSize: 13, fontWeight: 600, display: "flex", alignItems: "center", gap: 4 }}>
                    <i className="bi bi-exclamation-circle-fill" /> {navError}
                  </div>
                )}

                <button type="submit" className="mds-coord-go" disabled={navSearching}>
                  {navSearching
                    ? <div className="spinner-border spinner-border-sm" role="status" style={{ width: 16, height: 16, borderWidth: 2 }} />
                    : <i className="bi bi-search" />}
                  ไปยังตำแหน่ง
                </button>
              </form>
            )}
          </div>
        )}

        {/* Layer switcher button */}
        <div className="mds-map-controls">
          {hasProjectHome && (
            <button
              className="mds-map-ctrl-btn"
              title="Home — กลับไปมุมมองโครงการ"
              aria-label="Home"
              onClick={zoomToProjectHome}
            >
              <i className="bi bi-house" />
            </button>
          )}
          <button
            className="mds-map-ctrl-btn"
            title="เปลี่ยนแผนที่"
            onClick={() => setBasemapOpen((v) => !v)}
          >
            <i className="bi bi-layers" />
          </button>
        </div>

        {/* Basemap card */}
        <div className={`mds-basemap-card${basemapOpen ? " open" : ""}`}>
          <div className="mds-basemap-header">
            <span><i className="bi bi-layers me-1" /> แผนที่ฐาน</span>
            <i className="bi bi-x" style={{ cursor: "pointer", fontSize: 18 }} onClick={() => setBasemapOpen(false)} />
          </div>
          {(["hybrid", "sat", "groad", "gterrain", "street", "topo"] as const).map((m) => (
            <div
              key={m}
              className={`mds-basemap-option${basemap === m ? " active" : ""}`}
              onClick={() => switchBasemap(m)}
            >
              <i className={(m === "hybrid" || m === "sat") ? "bi bi-globe-asia-australia" : (m === "groad" || m === "street") ? "bi bi-map" : "bi bi-tree"} />
              {m === "hybrid" ? (
                <span>ดาวเทียม + ป้ายกำกับ</span>
              ) : m === "sat" ? "ดาวเทียม"
                : m === "groad" ? "ถนน (Google)"
                : m === "gterrain" ? "ภูมิประเทศ (Google)"
                : m === "street" ? "ถนน (OSM)"
                : "ภูมิประเทศ (Esri)"}
            </div>
          ))}
        </div>

        {/* Welcome hint card — points at the green panel toggle button */}
        {!isPanelOpen && showWelcomeHint && (
          <div
            style={{
              position: "fixed",
              top: "168px",
              right: "8px",
              zIndex: 9000,
              width: "220px",
              background: "#fff",
              borderRadius: "16px",
              boxShadow: "0 12px 40px rgba(5,150,105,0.2), 0 2px 8px rgba(0,0,0,0.1)",
              border: "1.5px solid rgba(16,185,129,0.3)",
              padding: "16px",
              animation: "welcomeCardIn 0.5s cubic-bezier(0.34, 1.56, 0.64, 1)"
            }}
          >
            {/* Arrow pointing up toward the green toggle button */}
            <div style={{
              position: "absolute", top: -9, right: 22,
              width: 0, height: 0,
              borderLeft: "9px solid transparent",
              borderRight: "9px solid transparent",
              borderBottom: "9px solid rgba(16,185,129,0.3)"
            }} />
            <div style={{
              position: "absolute", top: -8, right: 23,
              width: 0, height: 0,
              borderLeft: "8px solid transparent",
              borderRight: "8px solid transparent",
              borderBottom: "8px solid #fff"
            }} />

            {/* Close */}
            <button
              onClick={dismissWelcomeHint}
              style={{
                position: "absolute", top: 8, right: 8,
                background: "none", border: "none", cursor: "pointer",
                color: "#94a3b8", fontSize: 13, padding: "2px 4px",
                lineHeight: 1, borderRadius: 4
              }}
            >
              <i className="bi bi-x-lg" />
            </button>

            {/* Header */}
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
              <div style={{
                width: 38, height: 38, borderRadius: "50%",
                background: "#1e7a47",
                display: "flex", alignItems: "center", justifyContent: "center",
                color: "#fff", fontSize: 17, flexShrink: 0,
                boxShadow: "0 4px 12px rgba(5,150,105,0.35)"
              }}>
                <i className="bi bi-hand-index-thumb-fill" />
              </div>
              <div>
                <div style={{ fontSize: 13, fontWeight: 800, color: "#065f46", lineHeight: 1.2 }}>
                  เริ่มต้นที่นี่!
                </div>
              </div>
            </div>

            <p style={{ fontSize: 12.5, color: "#475569", lineHeight: 1.6, margin: 0, paddingRight: 8 }}>
              กดปุ่มนี้เพื่อเปิดแผงเครื่องมือและเริ่มวาดแปลง
            </p>

            <style>{`
              @keyframes welcomeCardIn {
                from { opacity: 0; transform: translateY(-10px) scale(0.92); }
                to { opacity: 1; transform: translateY(0) scale(1); }
              }
            `}</style>
          </div>
        )}

        {/* Mobile active drawing floating action bar */}
        {drawing && isMobile() && (
          <div
            style={{
              position: "fixed",
              bottom: "20px",
              left: "16px",
              right: "70px",
              zIndex: 100,
              display: "flex",
              flexDirection: "column",
              gap: "8px",
              background: "rgba(255, 255, 255, 0.96)",
              backdropFilter: "blur(12px)",
              WebkitBackdropFilter: "blur(12px)",
              borderRadius: "14px",
              padding: "12px",
              boxShadow: "0 10px 25px -5px rgba(5, 150, 105, 0.15), 0 8px 16px -4px rgba(0, 0, 0, 0.05)",
              border: "1px solid rgba(16, 185, 129, 0.25)",
              boxSizing: "border-box",
              animation: "mdsFabIn 0.3s cubic-bezier(0.34, 1.56, 0.64, 1)"
            }}
          >
            {/* Draw info label */}
            <div
              style={{
                fontSize: "11px",
                color: "#064e3b",
                textAlign: "center",
                fontWeight: "700",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "5px"
              }}
            >
              <span
                style={{
                  display: "inline-block",
                  width: "6px",
                  height: "6px",
                  borderRadius: "50%",
                  background: "#10b981",
                  boxShadow: "0 0 8px #10b981"
                }}
                className="mds-status-blink"
              />
              {vertCount === 0 ? "แตะบนแผนที่เพื่อเริ่มวาดแปลง" : `กำลังวาด: ${vertCount} จุด (ต้องการอย่างน้อย 3)`}
            </div>

            {/* Action buttons */}
            <div style={{ display: "flex", gap: "8px", width: "100%" }}>
              <button
                onClick={() => finishDraw()}
                disabled={vertCount < 3}
                style={{
                  flex: 1,
                  height: "36px",
                  borderRadius: "10px",
                  boxSizing: "border-box",
                  border: vertCount < 3 ? "1px solid #e2e8f0" : "1px solid transparent",
                  background: vertCount < 3 ? "#f1f5f9" : "#1e7a47",
                  color: vertCount < 3 ? "#94a3b8" : "#fff",
                  fontSize: "12px",
                  fontWeight: "700",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  padding: "0 8px",
                  gap: "6px",
                  transition: "all 0.2s"
                }}
              >
                <i className="bi bi-check-circle-fill" /> เสร็จสิ้น
              </button>
              <button
                onClick={clearDraw}
                style={{
                  flex: 1,
                  height: "36px",
                  borderRadius: "10px",
                  boxSizing: "border-box",
                  border: "1px solid transparent",
                  background: "#dc2626",
                  color: "#fff",
                  fontSize: "12px",
                  fontWeight: "700",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  padding: "0 8px",
                  gap: "6px",
                  transition: "all 0.2s"
                }}
              >
                <i className="bi bi-x-circle-fill" /> ยกเลิก
              </button>
            </div>
          </div>
        )}

      </div>

      {/* ── Toggle Panel Button (when closed) ── */}
      {!isPanelOpen && (
        <button
          className="mds-panel-toggle-btn"
          onClick={() => { dismissWelcomeHint(); setIsPanelOpen(true); }}
          title="เปิดแผงเครื่องมือ"
        >
          <i className="bi bi-clipboard2-data-fill" />
          <span className="mds-panel-toggle-text">กรอกข้อมูล</span>
        </button>
      )}

      {/* ══ RIGHT: Data Panel ══ */}
      <div className={`mds-panel-side ${isPanelOpen ? "open" : "closed"}`}>

        {/* Drag handle for mobile bottom-sheet: hold + drag to follow the pointer.
            Release past 50% up → full height, past 50% down → close, else snap to normal. */}
        <div
          className="mds-mobile-drag-handle"
          style={{ touchAction: "none" }}
          onPointerDown={onSheetPointerDown}
          onPointerMove={onSheetPointerMove}
          onPointerUp={onSheetPointerUp}
          onPointerCancel={onSheetPointerUp}
        />

        {/* ── Panel Mini Header ── */}
        <div className="mds-panel-topbar">
          <div className="mds-panel-topbar-left">
            <div className="mds-panel-topbar-icon">
              <i className="bi bi-geo-alt-fill" />
            </div>
            <div>
              <div className="mds-panel-topbar-title">KeptCarbon</div>
            </div>
          </div>
          <button
            className="mds-panel-topbar-close"
            onClick={() => setIsPanelOpen(false)}
            title="ซ่อนแผง"
          >
            <i className="bi bi-arrow-bar-right" />
          </button>
        </div>

        {/* ── Custom Stepper Styles Override ── */}
        <style>{`
          .mds-stepper .mds-step-circle {
            width: 30px !important;
            height: 30px !important;
            min-width: 30px !important;
            font-size: 11.5px !important;
          }
          /* Track must sit on the circles' vertical centre (30px circle → 15px);
             the 2px line is offset up 1px so it is exactly centred. */
          .mds-stepper .mds-stepper-track {
            top: 14px !important;
          }
          .mds-stepper .mds-step:not(:last-of-type)::after {
            top: 15px !important;
            left: calc(50% + 15px) !important;
            right: calc(-50% + 15px) !important;
          }
          .mds-stepper .mds-step.active .mds-step-circle {
            transform: none !important;
          }
          .mds-stepper .mds-step-label {
            font-size: 10.5px !important;
            font-weight: 700 !important;
          }
          /* Clickable steps */
          .mds-stepper .mds-step.clickable {
            cursor: pointer !important;
          }
          .mds-stepper .mds-step.clickable:hover .mds-step-circle {
            box-shadow: 0 0 0 4px #edfaf3 !important;
          }
          .mds-stepper .mds-step.clickable:hover .mds-step-label {
            color: #1e7a47 !important;
          }
          /* Locked step (not yet reachable) — full opacity, only cursor signals it */
          .mds-stepper .mds-step.locked {
            cursor: not-allowed !important;
            opacity: 1 !important;
          }
        `}</style>


        {/* ── Step Tracker ── */}
        <div className="mds-stepper">
          <div className="mds-steps-row">
            <div className="mds-stepper-track">
              <div className="mds-stepper-fill" style={{ width: `${(currentStep - 1) * 50}%` }} />
            </div>
            {([
              { n: 1 as const, label: "กำหนดพื้นที่แปลง" },
              { n: 2 as const, label: "กรอกข้อมูล" },
              { n: 3 as const, label: "ประเมิน/บันทึก" },
            ]).map(({ n, label }) => {
              const isActive = currentStep === n;
              const isDone = currentStep > n;

              // Project name is entered in step 2 now, so reaching step 2 only
              // requires at least one drawn plot.
              const step2Ready = drawnParcels.length > 0;
              const isClickable =
                (n === 1 && currentStep !== 1) ||
                (n === 2 && (currentStep === 3 || (currentStep === 1 && step2Ready)));
              const isLocked = n === 2 && currentStep === 1 && !step2Ready;

              const tooltip =
                n === 1
                  ? currentStep === 1 ? "ขั้นตอนปัจจุบัน" : "กลับไปวาดแปลง (ข้อมูลที่วาดจะถูกลบ)"
                  : n === 2
                    ? currentStep === 3 ? "กลับไปกรอกข้อมูล"
                      : step2Ready ? "ไปกรอกข้อมูลแปลง"
                        : "วาดพื้นที่บนแผนที่ก่อน"
                    : undefined;

              const cls = [
                "mds-step",
                isActive ? "active" : isDone ? "done" : "",
                isClickable ? "clickable" : "",
                isLocked ? "locked" : "",
              ].filter(Boolean).join(" ");

              return (
                <div
                  key={n}
                  className={cls}
                  title={tooltip}
                  onClick={isClickable ? () => handleStepClick(n) : undefined}
                >
                  <div className="mds-step-circle">
                    {isDone ? <i className="bi bi-check-lg" /> : n}
                  </div>
                  <span className="mds-step-label">{label}</span>
                </div>
              );
            })}
          </div>
        </div>

        {/* ── Scrollable Content ── */}
        <div className="mds-panel-body">

          {/* STEP 1: Draw / Upload */}
          {currentStep === 1 && (
            <div className="mds-s1">
              <div className="mds-s1-card">
                <div className="mds-s1-hd">
                  <div>

                    <h2 className="mds-s1-title" style={{ marginBottom: 12 }}>กำหนดขอบเขตแปลง</h2>
                    <p className="mds-s1-sub">
                      วาดแปลงบนแผนที่เพื่อกำหนดพื้นที่ประเมินคาร์บอนกักเก็บ
                    </p>
                  </div>
                </div>
                {!drawing && (
                  <div style={{ marginBottom: 16 }}>
                    {/* Province / Amphoe / Tambon + Coordinate */}
                    {drawnParcels.length === 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: user ? 16 : 0 }}>

                        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                          {/* Tabs for Location Method */}
                          {/*
                          <div style={{ display: "flex", background: "#f1f5f9", borderRadius: 10, padding: 4 }}>
                            <button
                              onClick={() => setLocationMethod("area")}
                              style={{
                                flex: 1, padding: "8px", borderRadius: 8, fontSize: 15, fontWeight: 700, cursor: "pointer", border: "none",
                                background: locationMethod === "area" ? "#fff" : "transparent",
                                color: locationMethod === "area" ? "#059669" : "#64748b",
                                boxShadow: locationMethod === "area" ? "0 2px 5px rgba(0,0,0,0.05)" : "none",
                                transition: "all 0.2s"
                              }}
                            >
                              <i className="bi bi-pin-map me-1" /> ค้นหาจากพื้นที่
                            </button>
                            <button
                              onClick={() => setLocationMethod("coord")}
                              style={{
                                flex: 1, padding: "8px", borderRadius: 8, fontSize: 15, fontWeight: 700, cursor: "pointer", border: "none",
                                background: locationMethod === "coord" ? "#fff" : "transparent",
                                color: locationMethod === "coord" ? "#059669" : "#64748b",
                                boxShadow: locationMethod === "coord" ? "0 2px 5px rgba(0,0,0,0.05)" : "none",
                                transition: "all 0.2s"
                              }}
                            >
                              <i className="bi bi-crosshair2 me-1" /> กรอกค่าพิกัด
                            </button>
                          </div>
                          */}

                          {locationMethod === "area" ? (
                            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                              {!selectedRegion || !selectedProvince ? (
                                <button
                                  type="button"
                                  onClick={() => { setAreaPickerOpen(true); setCoordPickerOpen(false); }}
                                  style={{ color: "#f59e0b", fontSize: 13, fontWeight: 600, display: "flex", alignItems: "center", gap: 4, background: "none", border: "none", padding: 0, cursor: "pointer", textAlign: "left" }}
                                >
                                  <i className="bi bi-exclamation-circle-fill" /> กรุณาเลือกภาคและจังหวัดจากปุ่ม &quot;เลือกพื้นที่&quot; บนแผนที่เพื่อดำเนินการต่อ
                                </button>
                              ) : null}

                            </div>
                          ) : (
                            <div style={{ padding: "10px 12px", background: "#f8fbf9", border: "1px solid rgba(5,150,105,0.18)", borderRadius: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                                <div style={{ fontSize: 14, fontWeight: 700, color: "#059669", display: "flex", alignItems: "center", gap: 5 }}>
                                  ระบบพิกัด
                                </div>
                                <div style={{ display: "flex", gap: 4 }}>
                                  {(["latlng", "utm"] as const).map(m => (
                                    <button key={m} onClick={() => setCoordMode(m)} style={{ padding: "3px 9px", borderRadius: 6, fontSize: 15, fontWeight: 700, cursor: "pointer", border: "none", background: coordMode === m ? "#1e7a47" : "#f1f5f9", color: coordMode === m ? "#fff" : "#64748b", transition: "all 0.15s" }}>
                                      {m === "latlng" ? "Lat/Lng" : "UTM"}
                                    </button>
                                  ))}
                                </div>
                              </div>
                              {coordMode === "latlng" ? (
                                <div style={{ display: "flex", gap: 6 }}>
                                  <div style={{ flex: 1 }}>
                                    <div style={{ fontSize: 14, color: "#64748b", fontWeight: 600, marginBottom: 3 }}>Latitude</div>
                                    <input className="prp-input" style={{ padding: "7px 8px", borderRadius: 7, border: "1px solid #cbd5e1", fontSize: 15, width: "100%", boxSizing: "border-box" }} placeholder="เช่น 15.8700" value={coordLat} onChange={e => setCoordLat(e.target.value)} />
                                  </div>
                                  <div style={{ flex: 1 }}>
                                    <div style={{ fontSize: 14, color: "#64748b", fontWeight: 600, marginBottom: 3 }}>Longitude</div>
                                    <input className="prp-input" style={{ padding: "7px 8px", borderRadius: 7, border: "1px solid #cbd5e1", fontSize: 15, width: "100%", boxSizing: "border-box" }} placeholder="เช่น 100.9925" value={coordLng} onChange={e => setCoordLng(e.target.value)} />
                                  </div>
                                </div>
                              ) : (
                                <>
                                  <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
                                    <span style={{ fontSize: 14, color: "#64748b", fontWeight: 600 }}>Zone:</span>
                                    {([47, 48] as const).map(z => (
                                      <button key={z} onClick={() => setCoordUtmZone(z)} style={{ padding: "3px 11px", borderRadius: 6, fontSize: 15, fontWeight: 700, cursor: "pointer", border: "none", background: coordUtmZone === z ? "#1e7a47" : "#f1f5f9", color: coordUtmZone === z ? "#fff" : "#64748b", transition: "all 0.15s" }}>{z}N</button>
                                    ))}
                                    <span style={{ fontSize: 13, color: "#94a3b8" }}>{coordUtmZone === 47 ? "(ตะวันตก)" : "(ตะวันออก)"}</span>
                                  </div>
                                  <div style={{ display: "flex", gap: 6 }}>
                                    <div style={{ flex: 1 }}>
                                      <div style={{ fontSize: 14, color: "#64748b", fontWeight: 600, marginBottom: 3 }}>Easting (m)</div>
                                      <input className="prp-input" style={{ padding: "7px 8px", borderRadius: 7, border: "1px solid #cbd5e1", fontSize: 15, width: "100%", boxSizing: "border-box" }} placeholder="เช่น 560000" value={coordE} onChange={e => setCoordE(e.target.value)} />
                                    </div>
                                    <div style={{ flex: 1 }}>
                                      <div style={{ fontSize: 14, color: "#64748b", fontWeight: 600, marginBottom: 3 }}>Northing (m)</div>
                                      <input className="prp-input" style={{ padding: "7px 8px", borderRadius: 7, border: "1px solid #cbd5e1", fontSize: 15, width: "100%", boxSizing: "border-box" }} placeholder="เช่น 1750000" value={coordN} onChange={e => setCoordN(e.target.value)} />
                                    </div>
                                  </div>
                                </>
                              )}
                              <div style={{ fontSize: 13, color: "#94a3b8", fontStyle: "italic" }}>
                                <i className="bi bi-info-circle me-1" />กรอกพิกัด แล้วกด "เริ่มวาดแปลง" ได้เลย
                              </div>
                            </div>
                          )}
                        </div>

                      </div>
                    )}

                    {/* Project name moved to step 2 (entered alongside plot details),
                        so it is no longer collected here in step 1. */}
                  </div>
                )}

                {/* ── Draw tab ── */}
                {tab === "draw" && (
                  <div className="mds-action-content">
                    {drawing ? (
                      /* ── Drawing in progress ── */
                      <div style={{
                        marginTop: 16,
                        width: "100%",
                        padding: isMobile() ? "24px 20px" : "12px 16px",
                        background: "rgba(220, 38, 38, 0.04)",
                        border: "1px dashed rgba(220, 38, 38, 0.3)",
                        borderRadius: "12px",
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        gap: isMobile() ? 16 : 8,
                        animation: "pulse-soft 2s infinite"
                      }}>
                        <div style={{ display: "flex", alignItems: "center", gap: isMobile() ? 12 : 8 }}>
                          <div style={{
                            width: isMobile() ? "48px" : "36px",
                            height: isMobile() ? "48px" : "36px",
                            borderRadius: "50%",
                            background: "rgba(220, 38, 38, 0.1)", color: "#dc2626",
                            display: "flex", alignItems: "center", justifyContent: "center",
                            fontSize: isMobile() ? "20px" : "16px",
                            flexShrink: 0
                          }}>
                            <i className="bi bi-vector-pen" />
                          </div>
                          <h3 style={{ margin: 0, fontSize: isMobile() ? "16px" : "14px", fontWeight: 700, color: "#0f172a" }}>กำลังวาดแปลง...</h3>
                        </div>
                        {drawVerts.length > 0 && (
                          <DrawVertexTable vertices={drawVerts} onChange={editDrawVert} onAdd={addDrawVert} onRemove={removeDrawVert} />
                        )}
                        <div style={{ display: "flex", gap: 8, width: "100%" }}>
                          <button
                            className="mds-btn"
                            onClick={() => finishDraw()}
                            disabled={vertCount < 3}
                            style={{
                              flex: 1,
                              padding: isMobile() ? "12px" : "10px",
                              background: vertCount < 3 ? "#f1f5f9" : "#1e7a47",
                              color: vertCount < 3 ? "#94a3b8" : "#fff",
                              border: vertCount < 3 ? "1px solid #e2e8f0" : "none",
                              borderRadius: "10px",
                              fontWeight: 700,
                              boxShadow: vertCount < 3 ? "none" : "0 4px 12px rgba(16,185,129,0.25)",
                              cursor: vertCount < 3 ? "not-allowed" : "pointer"
                            }}
                          >
                            <i className="bi bi-check-circle" /> เสร็จสิ้น
                          </button>
                          <button
                            className="mds-btn"
                            style={{
                              flex: 1,
                              padding: isMobile() ? "12px" : "10px",
                              background: "#ef4444",
                              color: "#fff",
                              border: "none",
                              borderRadius: "10px",
                              fontWeight: 700,
                              boxShadow: "0 4px 12px rgba(239,68,68,0.25)"
                            }}
                            onClick={clearDraw}
                          >
                            <i className="bi bi-x-circle" /> ยกเลิกการวาด
                          </button>
                        </div>
                        <style>{`
                          @keyframes pulse-soft {
                            0% { box-shadow: 0 0 0 0 rgba(220, 38, 38, 0.1); }
                            70% { box-shadow: 0 0 0 10px rgba(220, 38, 38, 0); }
                            100% { box-shadow: 0 0 0 0 rgba(220, 38, 38, 0); }
                          }
                        `}</style>
                      </div>
                    ) : (
                      /* ── Default: show instructions + start button ── */
                      <>
                        {drawnParcels.length === 0 && (
                          <ol className="mds-instr-list">
                            <li>
                              <span>คลิกปุ่ม</span>
                              <button
                                type="button"
                                onClick={() => { setAreaPickerOpen(true); setCoordPickerOpen(false); }}
                                style={{ display: "inline-flex", alignItems: "center", gap: 4, margin: "0 5px", background: "rgba(5,150,105,0.12)", color: "#047857", padding: "2px 9px", borderRadius: "6px", border: "none", fontWeight: 700, fontSize: "12px", whiteSpace: "nowrap", cursor: "pointer" }}
                              >
                                <i className="bi bi-pin-map" /> เลือกพื้นที่
                              </button>
                              <span>ที่เมนูบนแผนที่</span>
                            </li>
                            <li>คลิกปุ่ม <strong>&ldquo;เริ่มวาดแปลง&rdquo;</strong></li>
                            <li>คลิกบนแผนที่เพื่อเพิ่มจุดขอบเขต (≥ 3 จุด)</li>
                            <li>
                              <span>จบการวาดด้วย</span>
                              <span style={{ display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: "5px", marginLeft: "5px" }}>
                                <span style={{ background: "rgba(5,150,105,0.12)", color: "#047857", padding: "2px 9px", borderRadius: "6px", fontWeight: 700, fontSize: "12px", whiteSpace: "nowrap" }}>กดปุ่ม"เสร็จสิ้น"</span>
                                <span style={{ color: "#cbd5e1", fontWeight: 400 }}>·</span>
                                <span style={{ background: "rgba(5,150,105,0.12)", color: "#047857", padding: "2px 9px", borderRadius: "6px", fontWeight: 700, fontSize: "12px", whiteSpace: "nowrap" }}>คลิกขวา</span>
                                <span style={{ color: "#cbd5e1", fontWeight: 400 }}>·</span>
                                <span style={{ background: "rgba(5,150,105,0.12)", color: "#047857", padding: "2px 9px", borderRadius: "6px", fontWeight: 700, fontSize: "12px", whiteSpace: "nowrap" }}>Double-click</span>
                              </span>
                            </li>
                          </ol>
                        )}

                        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                          <button
                            className="mds-btn mds-btn-solid"
                            onClick={startDrawFlow}
                            style={{
                              marginBottom: 0,
                              background: ((drawnParcels.length === 0 && locationMethod === "area" && (!selectedRegion || !selectedProvince)) || (drawnParcels.length === 0 && locationMethod === "coord" && ((coordMode === "latlng" && (!coordLat || !coordLng)) || (coordMode === "utm" && (!coordE || !coordN)))) || isEditingPlotParam) ? "#cbd5e1" : undefined,
                              cursor: ((drawnParcels.length === 0 && locationMethod === "area" && (!selectedRegion || !selectedProvince)) || (drawnParcels.length === 0 && locationMethod === "coord" && ((coordMode === "latlng" && (!coordLat || !coordLng)) || (coordMode === "utm" && (!coordE || !coordN)))) || isEditingPlotParam) ? "not-allowed" : "pointer",
                              boxShadow: ((drawnParcels.length === 0 && locationMethod === "area" && (!selectedRegion || !selectedProvince)) || (drawnParcels.length === 0 && locationMethod === "coord" && ((coordMode === "latlng" && (!coordLat || !coordLng)) || (coordMode === "utm" && (!coordE || !coordN)))) || isEditingPlotParam) ? "none" : undefined,
                              color: ((drawnParcels.length === 0 && locationMethod === "area" && (!selectedRegion || !selectedProvince)) || (drawnParcels.length === 0 && locationMethod === "coord" && ((coordMode === "latlng" && (!coordLat || !coordLng)) || (coordMode === "utm" && (!coordE || !coordN)))) || isEditingPlotParam) ? "#fff" : undefined,
                              border: ((drawnParcels.length === 0 && locationMethod === "area" && (!selectedRegion || !selectedProvince)) || (drawnParcels.length === 0 && locationMethod === "coord" && ((coordMode === "latlng" && (!coordLat || !coordLng)) || (coordMode === "utm" && (!coordE || !coordN)))) || isEditingPlotParam) ? "none" : undefined
                            }}
                            disabled={!!((drawnParcels.length === 0 && locationMethod === "area" && (!selectedRegion || !selectedProvince)) || (drawnParcels.length === 0 && locationMethod === "coord" && ((coordMode === "latlng" && (!coordLat || !coordLng)) || (coordMode === "utm" && (!coordE || !coordN)))) || isEditingPlotParam)}
                          >
                            <i className="bi bi-pencil" /> {drawnParcels.length > 0 ? "วาดแปลงเพิ่ม" : "เริ่มวาดแปลง"}
                          </button>
                          {drawnParcels.length > 0 && (
                            <button
                              className="mds-btn"
                              style={{
                                background: "#1e7a47",
                                color: "#fff",
                                border: "none",
                                boxShadow: "0 4px 10px rgba(13,148,136,0.25)",
                                cursor: "pointer"
                              }}
                              onClick={() => setCurrentStep(2)}
                            >
                              <i className="bi bi-arrow-right-circle" /> กรอกข้อมูลแปลง (ขั้นตอนถัดไป)
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                )}

                {/* ── SHP tab ── */}
                {tab === "shp" && (
                  <div className="mds-action-content">
                    <div
                      className={`mds-dropzone${dragOver ? " drag-over" : ""}${shpFile ? " has-file" : ""}`}
                      onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                      onDragLeave={() => setDragOver(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragOver(false);
                        const f = e.dataTransfer.files[0];
                        if (f) { setShpFile(f); setShpStatus({ msg: `✓ เลือกไฟล์: ${f.name}`, ok: true }); }
                      }}
                      onClick={() => document.getElementById("shp-file-input-split")?.click()}
                    >
                      <i className={`bi ${shpFile ? "bi-file-zip-fill" : "bi-cloud-upload"}`} />
                      <p>{shpFile ? shpFile.name : "ลาก .zip มาวาง หรือคลิกเลือก"}</p>
                      <span>ต้องมี .shp .shx .dbf ใน ZIP · WGS84 (EPSG:4326)</span>
                    </div>
                    <input
                      id="shp-file-input-split"
                      type="file"
                      accept=".zip"
                      style={{ display: "none" }}
                      onChange={onShpSelected}
                    />
                    {shpStatus && (
                      <div className={`mds-shp-msg${shpStatus.ok ? " ok" : ""}`}>
                        {shpStatus.msg}
                      </div>
                    )}
                    <button
                      className="mds-btn mds-btn-solid"
                      onClick={loadShp}
                      disabled={!shpFile}
                    >
                      <i className="bi bi-upload" /> โหลดและแสดงบนแผนที่
                    </button>
                    {hasGeom && !drawing && (
                      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                        <button className="mds-btn mds-btn-soft" style={{ flex: 1 }} onClick={clearDraw}>
                          <i className="bi bi-trash" /> ล้างแปลง
                        </button>
                        <button
                          className="mds-btn"
                          style={{
                            flex: 1.5,
                            background: "#1e7a47",
                            color: "#fff",
                            border: "none",
                            boxShadow: "0 4px 10px rgba(13,148,136,0.25)"
                          }}
                          onClick={() => setCurrentStep(2)}
                        >
                          <i className="bi bi-arrow-right-circle" /> กรอกข้อมูลแปลง
                        </button>
                      </div>
                    )}
                  </div>
                )}

              </div>{/* /mds-s1-card */}
            </div>
          )}

          {/* STEPS 2 & 3: Results + Save */}
          {(currentStep >= 2 || searchRunning || searchErr) && (
            <div className="mds-results-container">
              <ParcelResultsPanel
                searchRunning={searchRunning}
                searchErr={searchErr}
                searchCount={searchCount}
                searchTruncated={searchTruncated}
                parcelFeatures={drawnParcels}
                luFeatures={parcelFeatures}
                luVersionByProvince={luVersionByProvince}
                rawPlantationInfo={rawPlantationInfo}
                drawnGeometry={drawnGeometry}
                onFlyTo={flyToFeature}
                onReset={clearDraw}
                onBack={() => {
                  if (drawnParcels.length > 0) {
                    setStepWarningPopup(true);
                  } else {
                    setCurrentStep(1);
                    setIsPanelOpen(true);
                    zoomToSelectedProvince();
                  }
                }}
                onCancel={cancelSearch}
                currentStep={currentStep}
                onStepChange={setCurrentStep}
                selectedMapPlotIndex={selectedPlotIndex}
                onMapPlotSelected={setSelectedPlotIndex}
                onDeleteParcel={deleteParcel}
                deleteDisabled={!!editingPlotId}
                onDrawMore={startDrawFlow}
                drawMoreDisabled={isEditingPlotParam}
                onCancelDraw={cancelDrawMode}
                onFinishDraw={() => finishDraw()}
                drawVertCount={vertCount}
                drawVerts={drawVerts}
                onEditDrawVert={editDrawVert}
                onAddDrawVert={addDrawVert}
                onRemoveDrawVert={removeDrawVert}
                isDrawing={drawing}
                onLandUseChange={handleLandUseChange}
                onProjectTypeChange={(type) => setProjectType(type)}
                projectName={projectName}
                onProjectNameChange={setProjectName}
                autoProcessTrigger={autoProcessTrigger}
                onSave={() => setPlotsSaved(true)}
                onQuotaError={handleQuotaError}
                onProjectSaved={({ projectId, projectName: savedName, guestKey }) => {
                  void fetchQuota();
                  setActiveDbProjectId(projectId);
                  setActiveGuestKey(guestKey);
                  if (savedName && !projectName.trim()) setProjectName(savedName);
                }}
                resetProjectToken={resetProjectToken}
                collapsePlotsToken={collapsePlotsToken}
                existingProjectPlots={existingProjectPlots}
                editingPlotId={editingPlotId}
                onPlotFormsChange={(forms) => { plotFormsRef.current = forms; }}
                onBeforeProcess={() => {
                  if (hiddenProjectPlots.length > 0) {
                    const merged = [...drawnParcels, ...hiddenProjectPlots];
                    merged.sort((a, b) => {
                      const ia = parseInt((a.properties as any)?.plot_index) || 0;
                      const ib = parseInt((b.properties as any)?.plot_index) || 0;
                      return ia - ib;
                    });
                    setDrawnParcels(merged);

                    const editedParcelId = drawnParcels[0] ? (drawnParcels[0].properties as any)?.id : null;
                    const allLuFeats: GeoJSON.Feature[] = [];
                    merged.forEach((mp, mergedIdx) => {
                      const correctPlotIndex = String(mergedIdx + 1);
                      const mpId = (mp.properties as any)?.id;
                      if (mpId && mpId === editedParcelId) {
                        parcelFeatures.forEach(lf => {
                          allLuFeats.push({ ...lf, properties: { ...((lf.properties as Record<string, unknown>) || {}), plot_index: correctPlotIndex } });
                        });
                      } else {
                        const luPolys = (mp.properties as any)?.backendData?.lu_polygon;
                        if (Array.isArray(luPolys) && luPolys.length > 0) {
                          luPolys.forEach((lu: GeoJSON.Feature) => {
                            allLuFeats.push({ ...lu, properties: { ...((lu.properties as Record<string, unknown>) || {}), plot_index: correctPlotIndex } });
                          });
                        } else {
                          allLuFeats.push({ ...(mp as GeoJSON.Feature), properties: { ...((mp.properties as Record<string, unknown>) || {}), plot_index: correctPlotIndex, lu_class: null, lu_class_desc_th: null, area_m2: null, area_percent: null } });
                        }
                      }
                    });
                    setParcelFeatures(allLuFeats);
                    setHiddenProjectPlots([]);
                    // After merge, all plots are in parcelFeatures — disable single-plot edit mode
                    setExistingProjectPlots([]);
                    setEditingPlotId(null);

                    const map = mapRef.current;
                    if (map && map.getSource("matched-parcels")) {
                      (map.getSource("matched-parcels") as maplibregl.GeoJSONSource).setData({ type: "FeatureCollection", features: allLuFeats });
                      const bounds = new maplibregl.LngLatBounds();
                      merged.forEach(f => {
                        if (f.geometry.type === 'Polygon') {
                          f.geometry.coordinates[0].forEach((coord: any) => bounds.extend(coord));
                        } else if (f.geometry.type === 'MultiPolygon') {
                          f.geometry.coordinates[0][0].forEach((coord: any) => bounds.extend(coord));
                        }
                      });
                      if (!bounds.isEmpty()) map.fitBounds(bounds, { padding: 50, duration: MAP_DRAW_ANIMATION_DURATION, essential: true });
                    }

                    setTimeout(() => {
                      setAutoProcessTrigger(prev => prev + 1);
                    }, 50);
                    return true;
                  }
                  return false;
                }}
              />
            </div>
          )}

        </div>
      </div>

      {/* Success Toast (auto-dismiss) */}
      {toast && (
        <div className="mds-toast">
          <i className="bi bi-check-circle-fill me-2" />
          {toast}
        </div>
      )}

      <NodeWarningPopup open={nodeWarningPopup} onClose={() => setNodeWarningPopup(false)} />
      <GuestLimitPopup
        open={guestLimitPopup !== false}
        kind={guestLimitPopup || "plots"}
        limit={(guestLimitPopup === "projects" ? quota?.maxProjects : plotLimit) ?? GUEST_PLOT_LIMIT_FALLBACK}
        onClose={() => setGuestLimitPopup(false)}
        onLogin={() => { stashGuestDrawSnapshot(); setGuestLimitPopup(false); openLogin(); }}
        onRegister={() => { stashGuestDrawSnapshot(); setGuestLimitPopup(false); openRegister(); }}
        onStartOver={user ? undefined : handleGuestStartOver}
      />
      <PlotLimitPopup
        open={plotLimitPopup}
        limit={plotLimit ?? 0}
        onClose={() => setPlotLimitPopup(false)}
      />
      <ProjectLimitPopup
        open={projectLimitPopup}
        limit={quota?.maxProjects ?? null}
        onClose={() => { setProjectLimitPopup(false); pendingClaimKeyRef.current = null; }}
        onFreed={() => {
          setProjectLimitPopup(false);
          void fetchQuota();
          const key = pendingClaimKeyRef.current;
          if (key) void claimGuestDraft(key);
        }}
      />

      <AreaErrorPopup error={areaError} onClose={() => setAreaError(null)} />

      <ClaimSuccessPopup open={claimSuccessPopup} onClose={() => setClaimSuccessPopup(false)} />

      <ErrorPopup popup={errorPopup} onClose={() => setErrorPopup(null)} />

      <StepWarningPopup
        open={stepWarningPopup}
        isLoggedIn={!!user}
        plotsSaved={plotsSaved}
        onCancel={() => setStepWarningPopup(false)}
        onConfirm={handleConfirmStep1}
      />
    </div>
  );
}

export default function MapDrawPage() {
  return (
    <Suspense fallback={<div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f8fdfb" }}><div className="spinner-border" style={{ color: "#10b981" }} /></div>}>
      <MapDrawContent />
    </Suspense>
  );
}

