"use client";

import { useEffect, useMemo, useRef } from "react";
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import type { SavedPlot } from "./types";
import styles from "./PlotMiniMap.module.css";
import { MAP_VIEW_ANIMATION_DURATION } from "@/lib/map-utils";
import { formatPlotCoordinate } from "./plotLocation";

export function getLuColor(luClass: string): string {
  if (luClass.startsWith("A302")) return "#84cc16";
  const p = luClass.charAt(0).toUpperCase();
  if (p === "A") return "#84cc16";
  if (p === "F") return "#166534";
  if (p === "W") return "#3b82f6";
  if (p === "U") return "#ef4444";
  if (p === "M") return "#9ca3af";
  return "#94a3b8";
}

export function getLuShortLabel(luClass: string, descTh?: string): string {
  if (luClass === "A") return "A พื้นที่เกษตรกรรม";
  if (luClass === "F") return "F พื้นที่ป่าไม้";
  if (luClass === "W") return "W แหล่งน้ำ";
  if (luClass === "U") return "U พื้นที่ชุมชนและสิ่งปลูกสร้าง";
  if (luClass === "M") return "M พื้นที่เบ็ดเตล็ด";
  if (descTh) return descTh.startsWith(luClass) ? descTh : `${luClass} ${descTh}`;
  return luClass;
}

/** The LU parts selected for processing (A302 and A are always on), or none. */
export function selectedLuFeatures(plot: SavedPlot): GeoJSON.Feature[] {
  const luFeatures = plot.backendData?.lu_polygon || [];
  const luChecked = plot.luChecked || {};
  const hasSelected = Object.values(luChecked).some(val => val === true);
  if (!hasSelected) return [];
  return luFeatures.filter(feat => {
    const code = (feat as any).properties?.lu_class as string | undefined;
    if (!code) return false;
    // A302 and A are fixed to true in the UI
    if (code === "A302" || code === "A") return true;
    return !!luChecked[code];
  });
}

/** One legend entry per LU class, in first-seen order. */
export function luLegendItems(features: GeoJSON.Feature[]) {
  const seen = new Map<string, { color: string; descTh?: string }>();
  for (const feat of features) {
    const p = (feat as any).properties as Record<string, unknown> | undefined;
    const code = p?.lu_class as string | undefined;
    const descTh = p?.lu_class_desc_th as string | undefined;
    if (code && !seen.has(code)) seen.set(code, { color: getLuColor(code), descTh });
  }
  return Array.from(seen.entries()).map(([code, { color, descTh }]) => ({ code, color, label: getLuShortLabel(code, descTh) }));
}

/** The LU legend's title in two lines: "ชั้นข้อมูลการใช้ประโยชน์ที่ดิน" / "ปี 2566 (กรมพัฒนาที่ดิน)" (no year when unknown). */
export const luLegendTitle = (plot: Pick<SavedPlot, "luYear">) => ({
  title: "ชั้นข้อมูลการใช้ประโยชน์ที่ดิน",
  source: `${plot.luYear ? `ปี ${plot.luYear} ` : ""}(กรมพัฒนาที่ดิน)`,
});

export const PLOT_MAP_ATTRIBUTION = "Map data © Google";

/** Default map center before fitting to the plot. */
export const PLOT_MAP_CENTER: [number, number] = [101.258, 13.5];

export const plotMapStyle = (): maplibregl.StyleSpecification => ({
  version: 8,
  glyphs: "https://fonts.openmaptiles.org/{fontstack}/{range}.pbf",
  sources: {
    sat: { type: "raster", tiles: ["https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}"], tileSize: 256, maxzoom: 18, attribution: PLOT_MAP_ATTRIBUTION }
  },
  layers: [{ id: "sat", type: "raster", source: "sat" }]
});

/**
 * The plot map's layers (LU parts colored by class, one label per class, the
 * parcel outline) and its default view, fitted to them. Call once the style
 * has loaded.
 */
export function addPlotLayers(map: maplibregl.Map, plot: SavedPlot, luFeatures: GeoJSON.Feature[], padding: number) {
  const bounds = new maplibregl.LngLatBounds();
  const processCoords = (coords: any) => {
    if (typeof coords[0] === "number") bounds.extend(coords as [number, number]);
    else if (Array.isArray(coords)) coords.forEach(processCoords);
  };

  // Add LU polygons (colored by type, no text labels)
  if (luFeatures.length > 0) {
    const luGeoJSON: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: luFeatures.map(feat => ({
        type: "Feature" as const,
        geometry: feat.geometry,
        properties: { color: getLuColor(((feat as any).properties?.lu_class as string) || "") }
      }))
    };
    map.addSource("lu-polygons", { type: "geojson", data: luGeoJSON });
    map.addLayer({
      id: "lu-fill", type: "fill", source: "lu-polygons",
      paint: { "fill-color": ["get", "color"], "fill-opacity": 0.55 }
    });
    map.addLayer({
      id: "lu-line", type: "line", source: "lu-polygons",
      paint: { "line-color": "#334155", "line-width": 1, "line-opacity": 0.9 }
    });
    for (const feat of luFeatures) {
      processCoords((feat.geometry as any).coordinates);
    }

    // One label per unique LU class, placed at centroid of first polygon of that class
    const classFirstRing = new Map<string, number[][]>();
    for (const feat of luFeatures) {
      const code = (feat as any).properties?.lu_class as string | undefined;
      if (!code || classFirstRing.has(code)) continue;
      const geom = feat.geometry as GeoJSON.Polygon | GeoJSON.MultiPolygon;
      classFirstRing.set(code, geom.type === "Polygon" ? geom.coordinates[0] : geom.coordinates[0][0]);
    }
    const labelFeatures = Array.from(classFirstRing.entries()).map(([code, ring]) => {
      const cx = ring.reduce((s, c) => s + c[0], 0) / ring.length;
      const cy = ring.reduce((s, c) => s + c[1], 0) / ring.length;
      return {
        type: "Feature" as const,
        geometry: { type: "Point" as const, coordinates: [cx, cy] },
        properties: { label: code }
      };
    });
    if (labelFeatures.length > 0) {
      map.addSource("lu-labels", { type: "geojson", data: { type: "FeatureCollection", features: labelFeatures } });
      map.addLayer({
        id: "lu-label-text", type: "symbol", source: "lu-labels",
        layout: {
          "text-field": ["get", "label"],
          "text-font": ["Open Sans Regular"],
          "text-size": 11,
          "text-anchor": "center",
          "text-allow-overlap": false,
        },
        paint: { "text-color": "#ffffff", "text-halo-color": "#1e293b", "text-halo-width": 1.5 }
      });
    }
  }

  // Parcel boundary — fill only when no LU data, always show outline
  if (plot.geojson) {
    map.addSource("plot-parcel", {
      type: "geojson",
      data: { type: "Feature", geometry: plot.geojson as any, properties: {} }
    });
    if (luFeatures.length === 0) {
      map.addLayer({
        id: "parcel-fill", type: "fill", source: "plot-parcel",
        paint: { "fill-color": "#64748b", "fill-opacity": 0.05 }
      });
    }
    map.addLayer({
      id: "parcel-line", type: "line", source: "plot-parcel",
      paint: { "line-color": "#334155", "line-width": 1.5 }
    });
    processCoords((plot.geojson as any).coordinates);
  }

  // The plot's representative point (tbl_plots.assessment_point), whose lat/lon the map labels.
  if (plot.assessmentPoint) {
    map.addSource("plot-point", {
      type: "geojson",
      data: { type: "Feature", geometry: { type: "Point", coordinates: [plot.assessmentPoint.lon, plot.assessmentPoint.lat] }, properties: {} },
    });
    map.addLayer({
      id: "plot-point", type: "circle", source: "plot-point",
      paint: { "circle-radius": 5, "circle-color": "#1e7a47", "circle-stroke-color": "#ffffff", "circle-stroke-width": 2 },
    });
  }

  if (!bounds.isEmpty()) {
    map.fitBounds(bounds, { padding, duration: 0 });
  }
}

const emptyFC = (): GeoJSON.FeatureCollection => ({ type: "FeatureCollection", features: [] });

/** The boundary being edited: a red outline and numbered nodes (1, 2, 3…), matching the node table. */
function setDraftData(map: maplibregl.Map, vertices: [number, number][]) {
  const line = map.getSource("draft-line") as maplibregl.GeoJSONSource | undefined;
  const pts = map.getSource("draft-verts") as maplibregl.GeoJSONSource | undefined;
  const mids = map.getSource("draft-mids") as maplibregl.GeoJSONSource | undefined;
  if (!line || !pts || !mids) return;
  // One midpoint per edge (the closing edge too, once it is a polygon); `after` = the edge's first node.
  const edges = vertices.length >= 3 ? vertices.length : Math.max(0, vertices.length - 1);
  mids.setData({
    type: "FeatureCollection",
    features: Array.from({ length: edges }, (_, k) => {
      const a = vertices[k], b = vertices[(k + 1) % vertices.length];
      return { type: "Feature" as const, properties: { after: k }, geometry: { type: "Point" as const, coordinates: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] } };
    }),
  });
  line.setData(vertices.length >= 2
    ? { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: vertices.length >= 3 ? [...vertices, vertices[0]] : vertices } }
    : emptyFC());
  pts.setData({
    type: "FeatureCollection",
    features: vertices.map((v, i) => ({ type: "Feature", properties: { n: String(i + 1) }, geometry: { type: "Point", coordinates: v } })),
  });
}

function addDraftLayers(map: maplibregl.Map, vertices: [number, number][]) {
  map.addSource("draft-line", { type: "geojson", data: emptyFC() });
  map.addSource("draft-verts", { type: "geojson", data: emptyFC() });
  map.addSource("draft-mids", { type: "geojson", data: emptyFC() });
  map.addLayer({
    id: "draft-line", type: "line", source: "draft-line",
    paint: { "line-color": "#dc2626", "line-width": 2, "line-dasharray": [2, 1.5] },
  });
  // Edge midpoints: drag one to add a node there. Below the nodes, hidden unless editable.
  map.addLayer({
    id: "draft-mid-dot", type: "circle", source: "draft-mids",
    layout: { visibility: "none" },
    paint: { "circle-radius": 5, "circle-color": "#ffffff", "circle-opacity": 0.75, "circle-stroke-color": "#dc2626", "circle-stroke-width": 1, "circle-stroke-opacity": 0.75 },
  });
  map.addLayer({
    id: "draft-vert-dot", type: "circle", source: "draft-verts",
    paint: { "circle-radius": 9, "circle-color": "#ffffff", "circle-stroke-color": "#dc2626", "circle-stroke-width": 1.5 },
  });
  map.addLayer({
    id: "draft-vert-num", type: "symbol", source: "draft-verts",
    layout: {
      "text-field": ["get", "n"],
      "text-font": ["Open Sans Regular"],
      "text-size": 11,
      "text-allow-overlap": true,
      "text-ignore-placement": true,
    },
    paint: { "text-color": "#b91c1c" },
  });
  setDraftData(map, vertices);
}

/**
 * Lets the draft nodes be dragged (mouse and touch). onMove gets node i's
 * position on every move; the caller feeds it back through `vertices`.
 */
function enableDraftDrag(
  map: maplibregl.Map,
  onMove: (i: number, v: [number, number]) => void,
  onInsert: (i: number, v: [number, number]) => void,
  canDrag: () => boolean,
) {
  let dragIdx = -1;
  const canvas = map.getCanvas();

  /** Whether this press may start a drag: editable, left button, one finger. */
  const accepts = (e: maplibregl.MapLayerMouseEvent | maplibregl.MapLayerTouchEvent) => {
    if (!canDrag() || dragIdx >= 0) return false;
    if (e.type === "touchstart") return (e as maplibregl.MapLayerTouchEvent).points.length === 1;
    return (e.originalEvent as MouseEvent).button === 0;
  };

  const start = (e: maplibregl.MapLayerMouseEvent | maplibregl.MapLayerTouchEvent) => {
    if (!accepts(e)) return;
    const n = Number(e.features?.[0]?.properties?.n);
    if (!Number.isInteger(n) || n < 1) return;
    begin(e, n - 1);
  };

  /** A midpoint pressed: a new node goes in after the edge's first node, and is dragged right away. */
  const startMid = (e: maplibregl.MapLayerMouseEvent | maplibregl.MapLayerTouchEvent) => {
    if (!accepts(e)) return;
    // A node drawn over the midpoint wins.
    if (map.queryRenderedFeatures(e.point, { layers: ["draft-vert-dot"] }).length) return;
    const f = e.features?.[0];
    const after = Number(f?.properties?.after);
    if (!f || f.geometry.type !== "Point" || !Number.isInteger(after)) return;
    const [lng, lat] = f.geometry.coordinates;
    onInsert(after + 1, [lng, lat]);
    begin(e, after + 1);
  };

  const begin = (e: maplibregl.MapLayerMouseEvent | maplibregl.MapLayerTouchEvent, idx: number) => {
    e.preventDefault();
    dragIdx = idx;
    map.dragPan.disable();
    canvas.style.cursor = "grabbing";
    if (e.type === "touchstart") {
      map.on("touchmove", move);
      map.once("touchend", end);
      map.once("touchcancel", end);
    } else {
      map.on("mousemove", move);
      map.once("mouseup", end);
    }
  };
  const move = (e: maplibregl.MapMouseEvent | maplibregl.MapTouchEvent) => {
    if (dragIdx < 0) return;
    e.preventDefault();
    onMove(dragIdx, [e.lngLat.lng, e.lngLat.lat]);
  };
  const end = () => {
    if (dragIdx < 0) return;
    dragIdx = -1;
    map.off("mousemove", move);
    map.off("touchmove", move);
    map.dragPan.enable();
    canvas.style.cursor = "";
  };

  map.on("mousedown", "draft-vert-dot", start);
  map.on("touchstart", "draft-vert-dot", start);
  map.on("mousedown", "draft-mid-dot", startMid);
  map.on("touchstart", "draft-mid-dot", startMid);
  map.on("mouseenter", "draft-mid-dot", () => { if (canDrag() && dragIdx < 0) canvas.style.cursor = "copy"; });
  map.on("mouseleave", "draft-mid-dot", () => { if (dragIdx < 0) canvas.style.cursor = ""; });
  map.on("mouseenter", "draft-vert-dot", () => { if (canDrag() && dragIdx < 0) canvas.style.cursor = "grab"; });
  map.on("mouseleave", "draft-vert-dot", () => { if (dragIdx < 0) canvas.style.cursor = ""; });
}

export function PlotMiniMap({ plot, isMobile, index, vertices, onVertexMove, onVertexInsert }: {
  plot: SavedPlot;
  isMobile: boolean;
  index: number;
  /** When given: numbered nodes of the boundary being edited, redrawn as they change. */
  vertices?: [number, number][];
  /** When given: the nodes can be dragged; called with node i's new [lng, lat] while dragging. */
  onVertexMove?: (index: number, v: [number, number]) => void;
  /** When given (with onVertexMove): edge midpoints are shown; dragging one inserts a node at index i. */
  onVertexInsert?: (index: number, v: [number, number]) => void;
}) {
  const onVertexMoveRef = useRef(onVertexMove);
  const onVertexInsertRef = useRef(onVertexInsert);
  useEffect(() => { onVertexMoveRef.current = onVertexMove; }, [onVertexMove]);
  useEffect(() => { onVertexInsertRef.current = onVertexInsert; }, [onVertexInsert]);
  const canInsert = !!onVertexMove && !!onVertexInsert;
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const plotRef = useRef(plot);
  const verticesRef = useRef(vertices);
  const mapReadyRef = useRef(false);

  useEffect(() => {
    verticesRef.current = vertices;
    const map = mapRef.current;
    if (map && mapReadyRef.current && vertices) setDraftData(map, vertices);
  }, [vertices]);

  const canInsertRef = useRef(canInsert);
  useEffect(() => {
    canInsertRef.current = canInsert;
    const map = mapRef.current;
    if (map && mapReadyRef.current && map.getLayer("draft-mid-dot")) {
      map.setLayoutProperty("draft-mid-dot", "visibility", canInsert ? "visible" : "none");
    }
  }, [canInsert]);

  useEffect(() => {
    plotRef.current = plot;
  }, [plot]);

  const luFeatures = plot.backendData?.lu_polygon || [];
  const luCheckedKey = JSON.stringify(plot.luChecked || {});
  // A saved boundary edit keeps the plot id: rebuild the map when the geometry itself changes.
  const geomKey = useMemo(() => JSON.stringify(plot.geojson ?? null), [plot.geojson]);

  const filteredLuFeatures = useMemo(
    () => selectedLuFeatures(plot),
    [luFeatures.length, luCheckedKey], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const filteredLuFeaturesRef = useRef(filteredLuFeatures);
  useEffect(() => { filteredLuFeaturesRef.current = filteredLuFeatures; }, [filteredLuFeatures]);

  const legendItems = useMemo(
    () => luLegendItems(filteredLuFeatures),
    [filteredLuFeatures.length, luCheckedKey], // eslint-disable-line react-hooks/exhaustive-deps
  );

  useEffect(() => {
    if (!mapContainerRef.current) return;
    if (mapRef.current) { mapRef.current.remove(); mapRef.current = null; }
    const map = new maplibregl.Map({
      container: mapContainerRef.current,
      style: plotMapStyle(),
      center: PLOT_MAP_CENTER,
      zoom: 14,
      attributionControl: { compact: true },
    });
    mapRef.current = map;

    class MiniCenterControl {
      _map?: maplibregl.Map;
      _container?: HTMLDivElement;
      onAdd(m: maplibregl.Map) {
        this._map = m;
        this._container = document.createElement("div");
        this._container.className = "maplibregl-ctrl maplibregl-ctrl-group";

        // Force explicit styles to perfectly match MapLibre's default white rounded buttons
        this._container.style.backgroundColor = "#ffffff";
        this._container.style.borderRadius = "8px"; // Matches the rounded look in the screenshot
        this._container.style.boxShadow = "0 0 0 2px rgba(0,0,0,0.1)";
        this._container.style.overflow = "hidden";

        const btn = document.createElement("button");
        btn.type = "button";
        btn.title = "กลับไปที่แปลง";
        btn.style.width = "29px";
        btn.style.height = "29px";
        btn.style.padding = "0";
        btn.style.margin = "0";
        btn.style.border = "none";
        btn.style.backgroundColor = "transparent";
        btn.style.cursor = "pointer";
        btn.style.display = "flex";
        btn.style.alignItems = "center";
        btn.style.justifyContent = "center";
        btn.style.outline = "none";
        btn.innerHTML = `<i class="bi bi-crosshair" style="font-size: 15px; color: #475569;"></i>`;
        btn.onclick = () => {
          if (!this._map) return;
          const bounds = new maplibregl.LngLatBounds();
          const currentPlot = plotRef.current;

          const processCoords = (coords: any) => {
            if (typeof coords[0] === "number") bounds.extend(coords as [number, number]);
            else if (Array.isArray(coords)) coords.forEach(processCoords);
          };

          if (currentPlot.geojson) {
            processCoords((currentPlot.geojson as any).coordinates);
          }

          if (!bounds.isEmpty()) {
            this._map.fitBounds(bounds, { padding: isMobile ? 30 : 40, duration: MAP_VIEW_ANIMATION_DURATION, essential: true });
          }
        };
        this._container.appendChild(btn);
        return this._container;
      }
      onRemove() {
        if (this._container?.parentNode) this._container.parentNode.removeChild(this._container);
        this._map = undefined;
      }
    }

    map.addControl(new MiniCenterControl(), "bottom-right");
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");

    mapReadyRef.current = false;
    map.on("load", () => {
      addPlotLayers(map, plotRef.current, filteredLuFeaturesRef.current, isMobile ? 30 : 40);
      if (verticesRef.current) {
        addDraftLayers(map, verticesRef.current);
        map.setLayoutProperty("draft-mid-dot", "visibility", canInsertRef.current ? "visible" : "none");
        enableDraftDrag(
          map,
          (i, v) => onVertexMoveRef.current?.(i, v),
          (i, v) => onVertexInsertRef.current?.(i, v),
          () => !!onVertexMoveRef.current,
        );
      }
      mapReadyRef.current = true;
    });

    return () => { mapReadyRef.current = false; map.remove(); mapRef.current = null; };
  }, [plot.id, geomKey, filteredLuFeatures.length, luCheckedKey, isMobile]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className={`${styles.container} ${isMobile ? styles.containerMobile : ""}`}>
      <div ref={mapContainerRef} className={styles.mapEl} />
      {formatPlotCoordinate(plot) && (
        <div className={styles.coordChip} title="พิกัดจุดภายในพื้นที่ที่ใช้ประเมิน (lat, lon · WGS84)">
          <i className="bi bi-geo-alt-fill" aria-hidden="true" /> {formatPlotCoordinate(plot)}
        </div>
      )}
      {filteredLuFeatures.length > 0 && legendItems.length > 0 && (
        <div className={`${styles.legend} ${isMobile ? styles.legendMobile : ""}`}>
          <div className={`${styles.legendHeader} ${isMobile ? styles.legendHeaderMobile : ""}`}>
            <i className={`bi bi-layers ${styles.legendHeaderIcon} ${isMobile ? styles.legendHeaderIconMobile : ""}`} />
            <span>{luLegendTitle(plot).title}<br />{luLegendTitle(plot).source}</span>
          </div>
          <div className={`${styles.legendCaption} ${isMobile ? styles.legendCaptionMobile : ""}`}>
            พื้นที่ที่เลือกใช้ในการประมวลผล
          </div>
          {legendItems.map(item => (
            <div key={item.code} className={`${styles.legendItem} ${isMobile ? styles.legendItemMobile : ""}`}>
              <div
                className={`${styles.legendSwatch} ${isMobile ? styles.legendSwatchMobile : ""}`}
                style={{ background: item.color, border: `1.5px solid ${item.color}` }}
              />
              <span className={`${styles.legendLabel} ${isMobile ? styles.legendLabelMobile : ""}`}>
                <span className={styles.legendLabelCode}>{item.code}</span> {item.label.startsWith(item.code) ? item.label.slice(item.code.length).trim() : item.label}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}