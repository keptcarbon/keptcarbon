import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { pool } from "@/lib/db";
import { getAuthPayload } from "@/lib/auth-server";
import { carbon2, ciCarbon2 } from "@/lib/utils";
import { getUserUuid, generateGuestKey, rowToProjectFromNormalized } from "@/lib/carbon-projects";
import {
  upsertProjectAndPlots,
  softDeleteProjectsByOwner,
  transferProjectToUser,
  ProjectNameConflictError,
} from "@/lib/normalized-plots";
import {
  assertPlotCount,
  assertProjectSlots,
  quotaErrorResponse,
  requireCallerQuota,
  QuotaError,
  type ProjectOwner,
} from "@/lib/quota";

function generateGuestProjectName(): string {
  // A default display label the user is expected to rename (shown in the
  // project-name box after a claim / post-login auto-save). Not a credential
  // like generateGuestKey — the hex suffix is only there to keep it unique
  // against the per-owner unique index. e.g. "โครงการใหม่ 77a345c7".
  return `โครงการใหม่ ${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

const CURRENT_YEAR_BE = new Date().getFullYear() + 543;

/** selected_lu_classes only records the checked (true) classes -- reconstructs
 *  the luChecked map from that. Every other class detected in the plot (its
 *  saved overlaps) is set to an explicit false: the panel defaults an unset
 *  A302 class (incl. mixed ones like "A302/A202") to checked, so leaving it
 *  unset re-selected classes the user had unchecked. The parent "A" is left
 *  to its default. With no saved selection, the map stays empty and the
 *  panel applies the defaults, same as an unsaved plot. */
function luCheckedFromSelected(
  selectedLuClasses: string[] | null,
  detectedClasses: (string | null | undefined)[],
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const selected = selectedLuClasses ?? [];
  if (selected.length === 0) return out;
  detectedClasses.forEach((cls) => {
    if (cls && cls !== "A") out[cls] = false;
  });
  selected.forEach((cls) => { out[cls] = true; });
  // "A" is the total of its subclasses when the plot has any: checked exactly
  // when one of them is (left unset it would default to checked).
  const aSubs = detectedClasses.filter((cls): cls is string => !!cls && cls.startsWith("A") && cls !== "A");
  if (aSubs.length > 0) out.A = aSubs.some((cls) => out[cls] === true);
  return out;
}

/** Mirrors profileToBarPoints() in ParcelResultsPanel/CarbonBarChart.tsx --
 *  reimplemented here rather than importing that component file into an API
 *  route. */
function yearlyRowsToBarPoints(rows: any[], baseAge: number) {
  const base = rows.find((row) => (row.year_at ?? 0) === 0) ?? rows[0];
  const baseStock = carbon2(Number(base?.stock_value ?? 0));
  return rows.map((row) => {
    const yearAt = row.year_at ?? 0;
    const hasAge = row.age !== null && row.age !== undefined;
    const age = hasAge ? Number(row.age) : baseAge + yearAt;
    return {
      age,
      yearBE: row.year + 543,
      year_at: yearAt,
      co2: carbon2(Number(row.stock_value)),
      ci: ciCarbon2(Number(row.stock_ci)),
      gainValue: carbon2(carbon2(Number(row.stock_value)) - baseStock),
      gainCi: ciCarbon2(Number(row.gain_ci)),
      cycle: Math.floor(yearAt / 7),
      cycleAge: age,
      errorMargin: ciCarbon2(Number(row.stock_ci)),
      isAgeValid: hasAge,
    };
  });
}

// ---------------------------------------------------------------------------
// GET /api/plots — list projects (soft delete: only shows status = 'active')
// Reads the normalized schema (tbl_projects/tbl_plots/tbl_plot_landuse_
// overlaps/tbl_plot_assessments/tbl_plot_carbon_yearly) and reconstructs the
// same `plots[]` shape ParcelResultsPanel used to persist verbatim into the
// old carbon_projects.frontend_plots (now retired, see
// postgis/migrations/012_retire_carbon_projects.sql). POST/PATCH/DELETE below
// write the same normalized schema.
// ---------------------------------------------------------------------------
export async function GET(request: NextRequest) {
  // Check whether there's a token (if not = guest)
  // null for guests AND for deactivated accounts (tbl_users.is_active = false)
  const payload = await getAuthPayload(request);

  const { searchParams } = new URL(request.url);

  // Admin can view everything
  const showAll =
    payload?.role === "admin" && searchParams.get("all") === "true";

  // Guest must send user_id to fetch data
  const guestUserId = searchParams.get("guest_user_id");

  try {
    let query: string;
    let params: unknown[];

    if (showAll) {
      // Admin: view everything (active only)
      query = `
        SELECT *
        FROM tbl_projects
        WHERE status = 'active'
        ORDER BY updated_at DESC
      `;
      params = [];
    } else if (payload) {
      // Logged-in user: look up by uuid (stable, doesn't change with name)
      const userUuid = await getUserUuid(payload);
      query = `
        SELECT *
        FROM tbl_projects
        WHERE user_uuid = $1 AND status = 'active'
        ORDER BY updated_at DESC
      `;
      params = [userUuid];
    } else if (guestUserId) {
      // Guest: only view the guest_uuid that was sent
      query = `
        SELECT *
        FROM tbl_projects
        WHERE guest_uuid = $1 AND status = 'active'
        ORDER BY updated_at DESC
      `;
      params = [guestUserId];
    } else {
      return NextResponse.json({ plots: [], projects: [] });
    }

    const projectResult = await pool.query(query, params);

    // Filter by project name if ?name= is provided, or by db id if ?id= is provided
    const projName = searchParams.get("name");
    const projIdParam = searchParams.get("id");
    const projId = projIdParam ? Number(projIdParam) : null;
    const projectRows = projId
      ? projectResult.rows.filter(row => row.id === projId)
      : projName
      ? projectResult.rows.filter(row => row.project_name === projName)
      : projectResult.rows;

    if (projectRows.length === 0) {
      return NextResponse.json({ plots: [], projects: [] });
    }

    const projectById = new Map(projectRows.map(row => [row.id, row]));
    const projectIds = projectRows.map(row => row.id);

    // ?summary=true — lightweight listing for the my-plots table view (project
    // name, plot count, total area only). Skips the geometry/assessment/yearly
    // joins below so opening the list doesn't pull every plot's full payload.
    if (searchParams.get("summary") === "true") {
      const summaryResult = await pool.query(
        // Area per plot = the assessed area (the selected land-use classes the
        // carbon/tree count was calculated on) once assessed, else the saved
        // selection's area, else the plot's own area -- same rule as
        // plotDisplayArea() on the plot pages.
        `SELECT p.project_id, COUNT(*) AS plot_count,
                SUM(COALESCE((a.assess_parameters->>'area_m2')::float8,
                             ST_Area(p.assessment_geometry::geography),
                             p.area_m2)) AS total_area_m2,
                MAX(p.province_code) AS province_code,
                COUNT(a.id) AS processed_count
         FROM tbl_plots p
         LEFT JOIN tbl_plot_assessments a ON a.plot_id = p.id AND a.is_current = TRUE
         WHERE p.project_id = ANY($1) AND p.deleted_at IS NULL
         GROUP BY p.project_id`,
        [projectIds]
      );
      const summaryByProjectId = new Map(summaryResult.rows.map(row => [row.project_id, row]));

      // Project owner = the account (tbl_plots.plot_note is per-plot free-text
      // plot info, not the account holder).
      const ownerUuids = [...new Set(projectRows.map(row => row.user_uuid).filter(Boolean))];
      const ownersResult = ownerUuids.length
        ? await pool.query(`SELECT uuid, display_name FROM tbl_users WHERE uuid = ANY($1)`, [ownerUuids])
        : { rows: [] as any[] };
      const displayNameByUuid = new Map(ownersResult.rows.map(row => [row.uuid, row.display_name]));

      const projects = projectRows
        .map(row => {
          const s = summaryByProjectId.get(row.id);
          if (!s) return null; // no active plots left -> hide, matches prior grouping behavior
          return {
            dbProjectId: row.id,
            projectName: row.project_name,
            plotCount: Number(s.plot_count),
            totalArea: s.total_area_m2 != null ? Number(s.total_area_m2) / 1600 : 0,
            updatedAt: row.updated_at,
            ownerName: (row.user_uuid && displayNameByUuid.get(row.user_uuid)) || "",
            province: s.province_code ?? "",
            processed: Number(s.processed_count) === Number(s.plot_count),
          };
        })
        .filter((p): p is NonNullable<typeof p> => p !== null);

      return NextResponse.json({ projects });
    }

    const plotsResult = await pool.query(
      `SELECT id, project_id, polygon_id, ST_AsGeoJSON(geometry)::json AS geometry,
              area_m2, province_code, year_of_planting, rubber_clone, tree_count,
              spacing_system, project_type, selected_lu_classes, plot_note,
              growth_model, allometry, province_th, district_th, subdistrict_th,
              ST_AsGeoJSON(assessment_geometry)::json AS assessment_geometry,
              ST_Area(assessment_geometry::geography) AS selection_area_m2,
              ST_Y(assessment_point) AS point_lat, ST_X(assessment_point) AS point_lon,
              assessment_lu_version, created_at, updated_at
       FROM tbl_plots
       WHERE project_id = ANY($1) AND deleted_at IS NULL
       -- Plot order = creation order. Every page numbers plots by their
       -- position in this list ("แปลงที่ N"), so map-draw and the project
       -- pages agree. id breaks ties for plots inserted in one save (same NOW()).
       ORDER BY project_id, created_at, id`,
      [projectIds]
    );
    const plotRows = plotsResult.rows;
    if (plotRows.length === 0) {
      return NextResponse.json({ plots: [] });
    }
    const plotIds = plotRows.map(row => row.id);

    const assessmentsResult = await pool.query(
      `SELECT id, plot_id, assess_parameters, created_at
       FROM tbl_plot_assessments
       WHERE plot_id = ANY($1) AND is_current = TRUE`,
      [plotIds]
    );
    const assessmentByPlotId = new Map(assessmentsResult.rows.map(row => [row.plot_id, row]));
    const assessmentIds = assessmentsResult.rows.map(row => row.id);

    const yearlyResult = assessmentIds.length
      ? await pool.query(
          `SELECT assessment_id, year, year_at, age, stock_value, stock_ci, gain_value, gain_ci
           FROM tbl_plot_carbon_yearly
           WHERE assessment_id = ANY($1)
           ORDER BY assessment_id, year_at ASC`,
          [assessmentIds]
        )
      : { rows: [] as any[] };
    const yearlyByAssessmentId = new Map<number, any[]>();
    yearlyResult.rows.forEach((row) => {
      const list = yearlyByAssessmentId.get(row.assessment_id) ?? [];
      list.push(row);
      yearlyByAssessmentId.set(row.assessment_id, list);
    });

    const overlapsResult = await pool.query(
      `SELECT plot_id, lu_class, lu_class_desc_th, ST_AsGeoJSON(geometry)::json AS geometry,
              area_m2, area_percent
       FROM tbl_plot_landuse_overlaps
       WHERE plot_id = ANY($1)`,
      [plotIds]
    );
    const overlapsByPlotId = new Map<number, any[]>();
    overlapsResult.rows.forEach((row) => {
      const list = overlapsByPlotId.get(row.plot_id) ?? [];
      list.push(row);
      overlapsByPlotId.set(row.plot_id, list);
    });

    const plots = plotRows.map((pl) => {
      const project = projectById.get(pl.project_id);
      const assessment = assessmentByPlotId.get(pl.id);
      // Assessed area once assessed; otherwise the saved land-use selection's
      // area (e.g. the selection was edited after processing, which retires
      // the assessment until it is re-processed).
      const assessedAreaM2 = typeof assessment?.assess_parameters?.area_m2 === "number"
        ? assessment.assess_parameters.area_m2
        : (pl.selection_area_m2 != null ? Number(pl.selection_area_m2) : null);
      const yearly = assessment ? (yearlyByAssessmentId.get(assessment.id) ?? []) : [];

      // A count the user typed, else the current assessment's (the backend
      // estimates it from area × spacing when none is given). form.treeCount
      // below stays the user's own entry only.
      const assessedTrees = assessment?.assess_parameters?.tree_count?.value;
      const trees = pl.tree_count ?? (typeof assessedTrees === "number" ? Math.round(assessedTrees) : 0);

      const plantYearBE = pl.year_of_planting ? pl.year_of_planting + 543 : 0;
      const rubberAge = plantYearBE > 0 ? CURRENT_YEAR_BE - plantYearBE : 0;
      const currentYearly = yearly.find(y => (y.year_at ?? 0) === 0) ?? yearly[0];
      const luChecked = luCheckedFromSelected(
        pl.selected_lu_classes,
        (overlapsByPlotId.get(pl.id) ?? []).map((lu) => lu.lu_class),
      );

      const luPolygon = (overlapsByPlotId.get(pl.id) ?? []).map((lu) => ({
        type: "Feature",
        properties: {
          lu_class: lu.lu_class,
          lu_class_desc_th: lu.lu_class_desc_th,
          area_m2: lu.area_m2,
          area_percent: lu.area_percent,
        },
        geometry: lu.geometry,
      }));

      return {
        id: pl.polygon_id,
        dbProjectId: pl.project_id,
        name: project?.project_name ?? "",
        areaRai: pl.area_m2 != null ? pl.area_m2 / 1600 : 0,
        // Area the current assessment was calculated on (selected land-use
        // classes, geodesic), else the saved selection's. Pages show this
        // instead of areaRai when known.
        selectedAreaRai: assessedAreaM2 != null ? assessedAreaM2 / 1600 : undefined,
        carbonTotal: currentYearly?.stock_value ?? 0,
        rubberAge,
        plantYearBE,
        trees,
        variety: pl.rubber_clone ?? "",
        spacing: pl.spacing_system ?? "",
        luChecked,
        plantStatus: pl.project_type ?? "",
        plotNote: pl.plot_note ?? "",
        province: pl.province_code ?? "",
        provinceName: pl.province_th ?? "",
        district: pl.district_th ?? "",
        subdistrict: pl.subdistrict_th ?? "",
        date: (assessment?.created_at ?? pl.updated_at) as unknown as string,
        geojson: pl.geometry,
        createdAt: pl.created_at as unknown as string,
        boundaryGeojson: null,
        assessmentGeojson: pl.assessment_geometry ?? null,
        assessmentPoint: pl.point_lat != null && pl.point_lon != null
          ? { lat: Number(pl.point_lat), lon: Number(pl.point_lon) }
          : undefined,
        luYear: pl.assessment_lu_version != null && Number(pl.assessment_lu_version) > 0
          ? Number(pl.assessment_lu_version)
          : undefined,
        carbonProfile: yearlyRowsToBarPoints(yearly, rubberAge),
        processed: !!assessment,
        backendData: {
          lu_polygon: luPolygon,
          plantYearBE,
          age: rubberAge,
          variety: pl.rubber_clone ?? "",
          spacing: pl.spacing_system ?? "",
          trees,
          ep: assessment?.assess_parameters ?? null,
          form: {
            plantStatus: pl.project_type ?? "",
            plantYear: plantYearBE ? String(plantYearBE) : "",
            treeCount: pl.tree_count != null ? String(pl.tree_count) : "",
            variety: pl.rubber_clone ?? "",
            spacing: pl.spacing_system ?? "",
            plotNote: pl.plot_note ?? "",
            growthModel: pl.growth_model ?? "",
            allometry: pl.allometry ?? "",
            luChecked,
          },
        },
      };
    });

    return NextResponse.json({ plots });
  } catch (err) {
    console.error("GET /api/plots error:", err);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// POST /api/plots — create a new project + save history (CREATE)
// ---------------------------------------------------------------------------
export async function POST(request: NextRequest) {
  // null for guests AND for deactivated accounts (tbl_users.is_active = false)
  const payload = await getAuthPayload(request);

  try {
    const body = await request.json();

    // Determine the owner: logged in → user_uuid, guest → guest_key (exactly one)
    let userUuid: string | null = null;
    let guestKey: string | null = null;
    if (payload && !body.forceGuest) {
      // Real save (clicked "บันทึกข้อมูล" (Save) / Edit) → owned via user_uuid
      userUuid = await getUserUuid(payload);
      if (!userUuid) {
        return NextResponse.json({ error: "User not found" }, { status: 401 });
      }
    } else if (body.userId) {
      // Guest re-save, or a draft from a logged-in user (forceGuest) → reuse the existing guest_key
      guestKey = body.userId;
    } else {
      // First-time processing (guest or forceGuest) → create a new guest_key
      guestKey = generateGuestKey();
    }

    // Determine the project name
    const projectName: string = body.projectId || generateGuestProjectName();

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Quota (lib/quota.ts): the caller's role applies even to a logged-in
      // user's forceGuest draft. Whose project slots a save can take: the
      // user's on a real Save, the guest_key's for a plain guest. A draft
      // takes none -- it's checked when it's saved/claimed into the account.
      const quota = await requireCallerQuota(client, payload);
      const quotaOwner: ProjectOwner | null = userUuid
        ? { userUuid }
        : payload ? null : { guestUuid: guestKey as string };

      // Check if project already exists (match on the owner that applies)
      const ownerClause = userUuid
        ? "user_uuid = $1"
        : "guest_uuid = $1";
      const ownerValue = userUuid ?? guestKey;

      const existing = await client.query(
        `SELECT id FROM tbl_projects
         WHERE ${ownerClause} AND project_name = $2 AND status = 'active'`,
        [ownerValue, projectName]
      );

      let savedRow;

      // In-place claim: a logged-in user doing a real Save who also passes a
      // guest_key from a draft this session (body.userId) — adopt that exact
      // guest row instead of spawning a fresh user row beside it (which would
      // leave the draft orphaned as guest_uuid-owned). Only when they don't
      // already have a project of this name.
      if (userUuid && (existing.rowCount ?? 0) === 0 && !body.forceGuest && body.userId) {
        const guestRow = await client.query(
          `SELECT id FROM tbl_projects
           WHERE guest_uuid = $1 AND project_name = $2 AND status = 'active'`,
          [body.userId, projectName]
        );
        if ((guestRow.rowCount ?? 0) > 0) {
          const adoptId = guestRow.rows[0].id;
          await assertProjectSlots(client, quota, { userUuid });
          try {
            await transferProjectToUser(client, { projectId: adoptId, userUuid });
            const reread = await client.query(
              `SELECT * FROM tbl_projects WHERE id = $1`,
              [adoptId]
            );
            savedRow = reread.rows[0];
          } catch (e) {
            if (!(e instanceof ProjectNameConflictError)) throw e;
            // Fall through to the normal user-owned upsert below; the stray
            // guest draft gets cleaned by the client's follow-up claim.
          }
        }
      }

      if (savedRow) {
        // adopted above — nothing more to do for the header
      } else if ((existing.rowCount ?? 0) > 0) {
        if (quotaOwner) {
          await assertProjectSlots(client, quota, quotaOwner, { projectId: existing.rows[0].id });
        }
        // Update existing record (updated_at handled by trigger)
        const updateResult = await client.query(
          `UPDATE tbl_projects SET updated_at = NOW() WHERE id = $1 RETURNING *`,
          [existing.rows[0].id]
        );
        savedRow = updateResult.rows[0];
      } else {
        if (quotaOwner) await assertProjectSlots(client, quota, quotaOwner);
        // Insert new record
        const insertResult = await client.query(
          `INSERT INTO tbl_projects (user_uuid, guest_uuid, project_name, status)
           VALUES ($1, $2, $3, 'active')
           RETURNING *`,
          [userUuid, guestKey, projectName]
        );
        savedRow = insertResult.rows[0];
      }

      await assertPlotCount(client, quota, savedRow.id, body.frontendPlots);

      await upsertProjectAndPlots(
        client,
        {
          id: savedRow.id,
          userUuid: savedRow.user_uuid,
          guestUuid: savedRow.guest_uuid,
          projectName: savedRow.project_name,
          status: savedRow.status,
          deletedAt: savedRow.deleted_at,
          createdAt: savedRow.created_at,
          updatedAt: savedRow.updated_at,
        },
        {
          plantationInfo: body.plantationInfo,
          polygonsPayload: body.polygonsPayload,
          backendResponses: body.backendResponses,
          frontendPlots: body.frontendPlots,
          staleAssessmentPolygonIds: body.staleAssessmentPolygonIds,
        }
      );

      await client.query("COMMIT");

      return NextResponse.json({
        success: true,
        project: rowToProjectFromNormalized(savedRow),
      });
    } catch (err) {
      await client.query("ROLLBACK");
      if (err instanceof QuotaError) return quotaErrorResponse(err);
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error("POST /api/plots error:", err);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// DELETE /api/plots — Soft delete every project owned by the current user
//   Not a real delete → changes status to 'deleted' and sets deleted_at
// ---------------------------------------------------------------------------
export async function DELETE(request: NextRequest) {
  // null for guests AND for deactivated accounts (tbl_users.is_active = false)
  const payload = await getAuthPayload(request);

  // Guest must send guest_key via the query string
  const { searchParams } = new URL(request.url);
  const guestUserId = searchParams.get("guest_user_id");

  // Logged in → delete by user_uuid, guest → delete by guest_uuid
  const userUuid = payload ? await getUserUuid(payload) : null;
  const ownerClause = payload ? "user_uuid = $1" : "guest_uuid = $1";
  const ownerValue = payload ? userUuid : guestUserId;

  if (!ownerValue) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Fetch the existing data before soft deleting
    const existing = await client.query(
      `SELECT id FROM tbl_projects WHERE ${ownerClause} AND status = 'active'`,
      [ownerValue]
    );

    // Soft Delete
    await softDeleteProjectsByOwner(
      client,
      payload ? { userUuid, guestUuid: null } : { userUuid: null, guestUuid: guestUserId }
    );

    await client.query("COMMIT");

    return NextResponse.json({
      success: true,
      deletedCount: existing.rowCount,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("DELETE /api/plots error:", err);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  } finally {
    client.release();
  }
}
