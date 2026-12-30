import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/db";
import { getAuthPayload } from "@/lib/auth-server";
import { getUserUuid, rowToProjectFromNormalized } from "@/lib/carbon-projects";
import {
  upsertProjectAndPlots,
  softDeleteProjectById,
  transferProjectToUser,
  ProjectNameConflictError,
} from "@/lib/normalized-plots";
import {
  assertPlotCount,
  assertProjectSlots,
  quotaErrorResponse,
  requireCallerQuota,
  QuotaError,
} from "@/lib/quota";


// ---------------------------------------------------------------------------
// GET /api/plots/[id] — fetch a single project by id
// ---------------------------------------------------------------------------
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  // null for guests AND for deactivated accounts (tbl_users.is_active = false)
  const payload = await getAuthPayload(request);

  try {
    const resolvedParams = await params;
    const projectId = parseInt(resolvedParams.id, 10);

    if (isNaN(projectId)) {
      return NextResponse.json({ error: "Invalid ID" }, { status: 400 });
    }

    const result = await pool.query(
      `SELECT * FROM tbl_projects WHERE id = $1 AND status = 'active'`,
      [projectId]
    );

    if (result.rowCount === 0) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const row = result.rows[0];

    // Check permissions: admin can view everything / owner only
    if (payload?.role !== "admin") {
      const userUuid = payload ? await getUserUuid(payload) : null;
      const isOwner = row.user_uuid
        ? userUuid === row.user_uuid
        : (() => {
            // Guest project → the matching guest_uuid must be sent
            const { searchParams } = new URL(request.url);
            return searchParams.get("guest_user_id") === row.guest_uuid;
          })();
      if (!isOwner) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
    }

    return NextResponse.json({ project: rowToProjectFromNormalized(row) });
  } catch (err) {
    console.error("GET /api/plots/[id] error:", err);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// PATCH /api/plots/[id] — update the project + save history (UPDATE)
// ---------------------------------------------------------------------------
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  // null for guests AND for deactivated accounts (tbl_users.is_active = false)
  const payload = await getAuthPayload(request);

  try {
    const resolvedParams = await params;
    const projectId = parseInt(resolvedParams.id, 10);

    if (isNaN(projectId)) {
      return NextResponse.json({ error: "Invalid ID" }, { status: 400 });
    }

    const body = await request.json();

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Fetch the existing data before updating
      const existing = await client.query(
        `SELECT * FROM tbl_projects WHERE id = $1 AND status = 'active'`,
        [projectId]
      );

      if (existing.rowCount === 0) {
        await client.query("ROLLBACK");
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      }

      const oldRow = existing.rows[0];

      // Resolve the caller's user_uuid once (also used for the in-place claim below).
      const callerUserUuid = payload ? await getUserUuid(payload) : null;

      // Check permissions: owner (matching uuid) or a guest holding the matching guest_uuid
      if (payload?.role !== "admin") {
        const isOwner = oldRow.user_uuid
          ? callerUserUuid === oldRow.user_uuid
          : body.userId === oldRow.guest_uuid;
        if (!isOwner) {
          await client.query("ROLLBACK");
          return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
      }

      // project_name is the only header field PATCH can change directly;
      // plot-level data (frontendPlots/plantationInfo/polygonsPayload/
      // backendResponses) is written by upsertProjectAndPlots below, which
      // already merges per-plot/per-column instead of clobbering whole blobs.
      const updateResult = await client.query(
        `UPDATE tbl_projects
         SET project_name = COALESCE($1, project_name), updated_at = NOW()
         WHERE id = $2 AND status = 'active'
         RETURNING *`,
        [body.projectId ?? null, projectId]
      );

      if (updateResult.rowCount === 0) {
        await client.query("ROLLBACK");
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      }

      let newRow = updateResult.rows[0];

      // Quota (lib/quota.ts): the caller's role decides how many plots the
      // project may grow to; an in-place claim below also takes a project slot.
      const quota = await requireCallerQuota(client, payload);

      // In-place claim: a logged-in user doing a real Save (not a Process
      // draft, which sends forceGuest) on a project that is still guest-owned
      // but whose guest_key they hold gets the row flipped to their account —
      // same id, no clone. Without this the project stays guest_uuid-owned and
      // never shows up in "แปลงของฉัน" unless a separate, easily-missed claim
      // call happens to fire.
      if (
        callerUserUuid &&
        !body.forceGuest &&
        newRow.user_uuid === null &&
        body.userId &&
        body.userId === newRow.guest_uuid
      ) {
        await assertProjectSlots(client, quota, { userUuid: callerUserUuid });
        try {
          await transferProjectToUser(client, { projectId, userUuid: callerUserUuid });
          const reread = await client.query(
            `SELECT * FROM tbl_projects WHERE id = $1`,
            [projectId]
          );
          newRow = reread.rows[0];
        } catch (e) {
          if (e instanceof ProjectNameConflictError) {
            // The user already has an active project with this name — can't
            // flip ownership without colliding. Let the client fold the guest
            // copy into the existing project via /api/plots/claim instead.
            await client.query("ROLLBACK");
            return NextResponse.json(
              { error: "duplicate_name", existingProjectId: e.existingProjectId },
              { status: 409 }
            );
          }
          throw e;
        }
      }

      await assertPlotCount(client, quota, newRow.id, body.frontendPlots);

      await upsertProjectAndPlots(
        client,
        {
          id: newRow.id,
          userUuid: newRow.user_uuid,
          guestUuid: newRow.guest_uuid,
          projectName: newRow.project_name,
          status: newRow.status,
          deletedAt: newRow.deleted_at,
          createdAt: newRow.created_at,
          updatedAt: newRow.updated_at,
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
        project: rowToProjectFromNormalized(newRow),
      });
    } catch (err) {
      await client.query("ROLLBACK");
      if (err instanceof QuotaError) return quotaErrorResponse(err);
      // Renaming onto a name the owner already uses trips the partial unique
      // index uq_projects_user_project_active — report it as a conflict, not a 500.
      if ((err as { code?: string })?.code === "23505") {
        return NextResponse.json({ error: "duplicate_name" }, { status: 409 });
      }
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error("PATCH /api/plots/[id] error:", err);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// DELETE /api/plots/[id] — soft delete a single project
// ---------------------------------------------------------------------------
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  // null for guests AND for deactivated accounts (tbl_users.is_active = false)
  const payload = await getAuthPayload(request);

  try {
    const resolvedParams = await params;
    const projectId = parseInt(resolvedParams.id, 10);

    if (isNaN(projectId)) {
      return NextResponse.json({ error: "Invalid ID" }, { status: 400 });
    }

    const { searchParams } = new URL(request.url);
    const guestUserId = searchParams.get("guest_user_id");

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Fetch the existing data before soft deleting
      const existing = await client.query(
        `SELECT * FROM tbl_projects WHERE id = $1 AND status = 'active'`,
        [projectId]
      );

      if (existing.rowCount === 0) {
        await client.query("ROLLBACK");
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      }

      const oldRow = existing.rows[0];

      // Check permissions: owner (matching uuid) or a guest holding the matching guest_uuid
      if (payload?.role !== "admin") {
        const userUuid = payload ? await getUserUuid(payload) : null;
        const isOwner = oldRow.user_uuid
          ? userUuid === oldRow.user_uuid
          : guestUserId === oldRow.guest_uuid;
        if (!isOwner) {
          await client.query("ROLLBACK");
          return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
      }

      // Soft delete: change status to 'deleted'
      await softDeleteProjectById(client, projectId);

      await client.query("COMMIT");

      return NextResponse.json({ success: true });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error("DELETE /api/plots/[id] error:", err);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  }
}
