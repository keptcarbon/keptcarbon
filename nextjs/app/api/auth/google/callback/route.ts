import { NextResponse, NextRequest } from "next/server";
import { GOOGLE_CONFIG } from "@/lib/google-config";
import { pool } from "@/lib/db";
import { signToken, AUTH_COOKIE } from "@/lib/jwt";
import { logAuthEvent } from "@/lib/auth-log";
import { POST_AUTH_REDIRECT_COOKIE, sanitizePostAuthRedirect } from "@/lib/post-auth-redirect";

/**
 * GET /api/auth/google/callback
 * Handles OAuth callback for Google.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const error = searchParams.get("error");

  const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || "localhost:3000";
  const proto = request.headers.get("x-forwarded-proto") || "http";
  const baseUrl = `${proto}://${host}`;

  if (error) {
    return NextResponse.redirect(new URL("/?google_error=cancelled", baseUrl));
  }
  if (!code || !state) {
    return NextResponse.redirect(new URL("/?google_error=missing_params", baseUrl));
  }

  const savedState = request.cookies.get("google_oauth_state")?.value;
  if (state !== savedState) {
    return NextResponse.redirect(new URL("/?google_error=state_mismatch", baseUrl));
  }

  try {
    // Exchange code for token
    const tokenRes = await fetch(GOOGLE_CONFIG.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CONFIG.clientId,
        client_secret: GOOGLE_CONFIG.clientSecret,
        redirect_uri: GOOGLE_CONFIG.redirectUri,
        grant_type: "authorization_code",
      }),
    });
    if (!tokenRes.ok) {
      return NextResponse.redirect(new URL("/?google_error=token_failed", baseUrl));
    }
    const tokenData = await tokenRes.json();
    const accessToken = tokenData.access_token as string;

    // Fetch user profile
    const profileRes = await fetch(GOOGLE_CONFIG.profileUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!profileRes.ok) {
      return NextResponse.redirect(new URL("/?google_error=profile_failed", baseUrl));
    }
    const profile = await profileRes.json();
    const email = profile.email as string;
    const displayName = (profile.name as string) || "";
    // Google gives structured names; fall back to splitting the display name.
    const firstName = (profile.given_name as string) || displayName.split(" ")[0] || "";
    const lastName = (profile.family_name as string) ||
      displayName.split(" ").slice(1).join(" ") || "";
    const googleUserId = profile.id || profile.sub;
    const pictureUrl = profile.picture || "";

    // Upsert user in DB. On an email conflict, this LINKS the Google identity
    // to whatever account already owns that email — it must not overwrite
    // provider/username/name, or a local (password) account becomes
    // unreachable via password login (provider would no longer be 'local').
    const result = await pool.query(
      `INSERT INTO tbl_users (email, username, first_name, last_name, display_name, picture_url, provider, google_user_id, role)
       VALUES ($1, $2, $3, $4, $5, $6, 'google', $7, 'user')
       ON CONFLICT (email) DO UPDATE SET
         picture_url = EXCLUDED.picture_url,
         google_user_id = EXCLUDED.google_user_id
       RETURNING id, uuid, email, role, provider, is_active`,
      [email, `google_${googleUserId?.slice(0, 8) || email}`, firstName, lastName, displayName, pictureUrl, googleUserId]
    );

    const dbUser = result.rows[0];

    // Deactivated by an admin: don't issue a session.
    if (!dbUser.is_active) {
      const blocked = NextResponse.redirect(new URL("/?google_error=account_inactive", baseUrl));
      blocked.cookies.delete("google_oauth_state");
      return blocked;
    }

    // Issue JWT
    const token = signToken({
      userId: dbUser.id,
      email: dbUser.email,
      role: dbUser.role,
      provider: dbUser.provider,
    });

    await logAuthEvent(request, { userUuid: dbUser.uuid, email: dbUser.email, eventType: "login", provider: "google" });

    // Return the user to where they started (e.g. the map-draw guest-limit
    // flow) instead of always bouncing through the home page.
    const returnTo = sanitizePostAuthRedirect(request.cookies.get(POST_AUTH_REDIRECT_COOKIE)?.value) ?? "/";
    const response = NextResponse.redirect(new URL(returnTo, baseUrl));
    response.cookies.delete(POST_AUTH_REDIRECT_COOKIE);
    response.cookies.set(AUTH_COOKIE, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 60 * 60 * 24 * 7,
      path: "/",
    });
    response.cookies.delete("google_oauth_state");
    return response;
  } catch (err) {
    console.error("Google callback error:", err);
    return NextResponse.redirect(new URL("/?google_error=server_error", baseUrl));
  }
}
