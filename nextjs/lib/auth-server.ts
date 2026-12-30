import { NextRequest } from "next/server";
import { pool } from "@/lib/db";
import { verifyToken, AUTH_COOKIE, JwtPayload } from "@/lib/jwt";

/**
 * The requester's JWT payload, or null when the cookie is missing/invalid OR
 * the account no longer exists / was deactivated (tbl_users.is_active = false).
 *
 * A JWT is stateless and lives 7 days, so verifyToken alone would let a
 * deactivated user keep working until it expires. Every API route that acts
 * on behalf of a logged-in user must go through this instead of calling
 * verifyToken directly. role in the returned payload is the CURRENT role from
 * the DB, not the one baked into the token at login.
 */
export async function getAuthPayload(request: NextRequest): Promise<JwtPayload | null> {
  const token = request.cookies.get(AUTH_COOKIE)?.value;
  if (!token) return null;

  const payload = verifyToken(token);
  if (!payload) return null;

  const result = await pool.query(
    "SELECT role FROM tbl_users WHERE id = $1 AND is_active",
    [payload.userId]
  );
  if (result.rows.length === 0) return null;

  return { ...payload, role: result.rows[0].role };
}

/**
 * Checks whether the requester's JWT cookie belongs to an active user with role = 'admin'.
 */
export async function isAdmin(request: NextRequest): Promise<boolean> {
  return (await getAuthPayload(request))?.role === "admin";
}

/**
 * Checks whether the requester's JWT cookie belongs to an active user with role
 * 'admin' or 'rd' — the roles allowed into the R&D data-management area.
 */
export async function isAdminOrRnd(request: NextRequest): Promise<boolean> {
  const role = (await getAuthPayload(request))?.role;
  return role === "admin" || role === "rd";
}
