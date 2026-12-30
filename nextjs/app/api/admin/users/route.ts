import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/db";
import { getAuthPayload } from "@/lib/auth-server";

export async function GET(request: NextRequest) {
  if ((await getAuthPayload(request))?.role !== "admin") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    const result = await pool.query(
      `SELECT id, email, username, first_name AS "firstName", last_name AS "lastName",
              display_name AS "displayName", phone, picture_url AS "pictureUrl", role,
              is_active AS "isActive", created_at AS "createdAt"
       FROM tbl_users
       ORDER BY created_at DESC`
    );
    return NextResponse.json({ users: result.rows });
  } catch (err) {
    console.error("Admin list users error:", err);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const admin = await getAuthPayload(request);
  if (admin?.role !== "admin") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    const { id, role, firstName, lastName, phone, isActive } = await request.json();

    if (!id) {
      return NextResponse.json({ error: "User ID is required" }, { status: 400 });
    }
    if (isActive !== undefined && typeof isActive !== "boolean") {
      return NextResponse.json({ error: "isActive must be a boolean" }, { status: 400 });
    }
    // An admin deactivating their own account would lock them out at once.
    if (isActive === false && Number(id) === admin.userId) {
      return NextResponse.json({ error: "ไม่สามารถระงับบัญชีของตัวเองได้" }, { status: 400 });
    }

    // display_name is derived from first + last when either is provided.
    const result = await pool.query(
      `UPDATE tbl_users
       SET role = COALESCE($1, role),
           first_name = COALESCE($2, first_name),
           last_name = COALESCE($3, last_name),
           display_name = CASE
             WHEN $2::text IS NULL AND $3::text IS NULL THEN display_name
             ELSE btrim(COALESCE($2, first_name) || ' ' || COALESCE($3, last_name))
           END,
           phone = COALESCE($4, phone),
           is_active = COALESCE($6, is_active)
       WHERE id = $5
       RETURNING id, email, role, is_active AS "isActive"`,
      [role, firstName ?? null, lastName ?? null, phone, id, isActive ?? null]
    );

    if (result.rows.length === 0) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    return NextResponse.json({ user: result.rows[0] });
  } catch (err) {
    console.error("Admin update user error:", err);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
