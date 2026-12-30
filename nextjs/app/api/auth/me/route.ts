import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/db";
import { verifyToken, AUTH_COOKIE } from "@/lib/jwt";

/**
 * GET /api/auth/me
 * Returns the currently authenticated user based on the JWT cookie.
 */
export async function GET(request: NextRequest) {
  try {
    const token = request.cookies.get(AUTH_COOKIE)?.value;
    if (!token) {
      return NextResponse.json({ user: null }, { status: 200 });
    }

    const payload = verifyToken(token);
    if (!payload) {
      return NextResponse.json({ user: null }, { status: 200 });
    }

    const result = await pool.query(
      `SELECT id, email, username, first_name, last_name, display_name, phone, picture_url, provider, role, is_active
       FROM tbl_users
       WHERE id = $1
       LIMIT 1`,
      [payload.userId]
    );

    if (result.rows.length === 0) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    // Deactivated by an admin while this session was open: report logged
    // out and drop the cookie, so the client falls back to guest mode.
    if (!result.rows[0].is_active) {
      const res = NextResponse.json({ user: null, reason: "account_inactive" }, { status: 200 });
      res.cookies.set(AUTH_COOKIE, "", {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 0,
        path: "/",
      });
      return res;
    }

    const user = result.rows[0];

    return NextResponse.json({
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        firstName: user.first_name,
        lastName: user.last_name,
        displayName: user.display_name,
        phone: user.phone,
        pictureUrl: user.picture_url,
        role: user.role,
        provider: user.provider,
      },
    });
  } catch (err) {
    console.error("Auth me error:", err);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  }
}
