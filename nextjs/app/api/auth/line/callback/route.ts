import { NextRequest, NextResponse } from "next/server";
import { LINE_CONFIG } from "@/lib/line-config";
import { pool } from "@/lib/db";
import { signToken, AUTH_COOKIE } from "@/lib/jwt";
import { logAuthEvent } from "@/lib/auth-log";
import { POST_AUTH_REDIRECT_COOKIE, sanitizePostAuthRedirect } from "@/lib/post-auth-redirect";

/**
 * LINE OAuth profile response shape
 */
interface LineProfile {
  userId: string;
  displayName: string;
  pictureUrl?: string;
  statusMessage?: string;
}

/**
 * GET /api/auth/line/callback
 * Handles the OAuth callback from LINE:
 * 1. Verifies state (CSRF)
 * 2. Exchanges code for access_token
 * 3. Fetches user profile
 * 4. Upserts user in PostgreSQL database
 * 5. Issues JWT cookie and redirects to dashboard
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const error = searchParams.get("error");

  const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || "localhost:3000";
  const proto = request.headers.get("x-forwarded-proto") || "http";
  const baseUrl = `${proto}://${host}`;

  // Handle user-cancelled or LINE error
  if (error) {
    return NextResponse.redirect(new URL("/?line_error=cancelled", baseUrl));
  }

  if (!code || !state) {
    return NextResponse.redirect(new URL("/?line_error=missing_params", baseUrl));
  }

  // Verify CSRF state
  const savedState = request.cookies.get("line_oauth_state")?.value;
  if (state !== savedState) {
    return NextResponse.redirect(new URL("/?line_error=state_mismatch", baseUrl));
  }

  try {
    // ── Exchange code for access token ──────────────
    const tokenRes = await fetch(LINE_CONFIG.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: LINE_CONFIG.callbackUrl,
        client_id: LINE_CONFIG.channelId,
        client_secret: LINE_CONFIG.channelSecret,
      }),
    });

    if (!tokenRes.ok) {
      const errBody = await tokenRes.text();
      console.error("LINE token exchange failed:", errBody);
      return NextResponse.redirect(new URL("/?line_error=token_failed", baseUrl));
    }

    const tokenData = await tokenRes.json();
    const accessToken = tokenData.access_token as string;

    // ── Fetch user profile ─────────────────────────
    const profileRes = await fetch(LINE_CONFIG.profileUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!profileRes.ok) {
      return NextResponse.redirect(new URL("/?line_error=profile_failed", baseUrl));
    }

    const profile: LineProfile = await profileRes.json();

    // ── Database Upsert (Register or Login) ────────
    const email = `${profile.userId}@line.me`;
    const username = `line_${profile.userId.slice(0, 8)}`;
    // LINE only provides a single display name — keep it whole.
    const displayName = profile.displayName || "";
    const firstName = displayName;
    const pictureUrl = profile.pictureUrl || "";

    // Check if user exists by line_user_id
    let dbUserResult = await pool.query(
      `SELECT id, uuid, email, role, provider, is_active FROM tbl_users WHERE line_user_id = $1 LIMIT 1`,
      [profile.userId]
    );

    let dbUser;

    if (dbUserResult.rows.length === 0) {
      // Auto-register LINE user
      const insertResult = await pool.query(
        `INSERT INTO tbl_users (email, username, first_name, display_name, picture_url, provider, line_user_id, role)
         VALUES ($1, $2, $3, $4, $5, 'line', $6, 'user')
         RETURNING id, uuid, email, role, provider, is_active`,
        [email, username, firstName, displayName, pictureUrl, profile.userId]
      );
      dbUser = insertResult.rows[0];
    } else {
      // User exists, refresh picture + display name in case they changed
      await pool.query(
        `UPDATE tbl_users SET picture_url = $1, display_name = $2 WHERE id = $3`,
        [pictureUrl, displayName, dbUserResult.rows[0].id]
      );
      dbUser = dbUserResult.rows[0];
    }

    // Deactivated by an admin: don't issue a session.
    if (!dbUser.is_active) {
      const blocked = NextResponse.redirect(new URL("/?line_error=account_inactive", baseUrl));
      blocked.cookies.delete("line_oauth_state");
      return blocked;
    }

    // ── Issue JWT ──────────────────────────────────
    const token = signToken({
      userId: dbUser.id,
      email: dbUser.email,
      role: dbUser.role,
      provider: dbUser.provider,
    });

    await logAuthEvent(request, { userUuid: dbUser.uuid, email: dbUser.email, eventType: "login", provider: "line" });

    // Return the user to where they started (e.g. the map-draw guest-limit
    // flow) instead of always bouncing through the home page.
    const returnTo = sanitizePostAuthRedirect(request.cookies.get(POST_AUTH_REDIRECT_COOKIE)?.value) ?? "/";
    const response = NextResponse.redirect(new URL(returnTo, baseUrl));
    response.cookies.delete(POST_AUTH_REDIRECT_COOKIE);

    response.cookies.set(AUTH_COOKIE, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 60 * 60 * 24 * 7, // 7 days
      path: "/",
    });

    // Clean up state cookie
    response.cookies.delete("line_oauth_state");

    return response;
  } catch (err) {
    console.error("LINE callback error:", err);
    return NextResponse.redirect(new URL("/?line_error=server_error", baseUrl));
  }
}
