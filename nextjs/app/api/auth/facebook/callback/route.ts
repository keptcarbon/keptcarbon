import { NextResponse, NextRequest } from "next/server";
import { FACEBOOK_CONFIG } from "@/lib/facebook-config";
import { pool } from "@/lib/db";
import { signToken, AUTH_COOKIE } from "@/lib/jwt";
import { logAuthEvent } from "@/lib/auth-log";
import { POST_AUTH_REDIRECT_COOKIE, sanitizePostAuthRedirect } from "@/lib/post-auth-redirect";

/**
 * GET /api/auth/facebook/callback
 * Handles OAuth callback for Facebook.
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
    return NextResponse.redirect(new URL("/?facebook_error=cancelled", baseUrl));
  }
  if (!code || !state) {
    return NextResponse.redirect(new URL("/?facebook_error=missing_params", baseUrl));
  }

  const savedState = request.cookies.get("facebook_oauth_state")?.value;
  if (state !== savedState) {
    return NextResponse.redirect(new URL("/?facebook_error=state_mismatch", baseUrl));
  }

  try {
    // Exchange code for access token
    const tokenUrl = `${FACEBOOK_CONFIG.tokenUrl}?` + new URLSearchParams({
      client_id: FACEBOOK_CONFIG.clientId,
      redirect_uri: FACEBOOK_CONFIG.redirectUri,
      client_secret: FACEBOOK_CONFIG.clientSecret,
      code,
    }).toString();
    const tokenResponse = await fetch(tokenUrl, { method: "GET" });
    if (!tokenResponse.ok) {
      return NextResponse.redirect(new URL("/?facebook_error=token_failed", baseUrl));
    }
    const tokenData = await tokenResponse.json();
    const accessToken = tokenData.access_token as string;

    // Fetch user profile
    const profileRes = await fetch(`${FACEBOOK_CONFIG.profileUrl}&access_token=${accessToken}`);
    if (!profileRes.ok) {
      return NextResponse.redirect(new URL("/?facebook_error=profile_failed", baseUrl));
    }
    const profile = await profileRes.json();
    const email = profile.email as string;
    const displayName = (profile.name as string) || "";
    const firstName = (profile.first_name as string) || displayName.split(" ")[0] || "";
    const lastName = (profile.last_name as string) ||
      displayName.split(" ").slice(1).join(" ") || "";
    const pictureUrl = profile.picture?.data?.url || "";
    const facebookId = profile.id as string;

    // Upsert user in DB. On an email conflict, this LINKS the Facebook identity
    // to whatever account already owns that email — it must not overwrite
    // provider/username/name, or a local (password) account becomes
    // unreachable via password login (provider would no longer be 'local').
    const result = await pool.query(
      `INSERT INTO tbl_users (email, username, first_name, last_name, display_name, picture_url, provider, facebook_user_id, role)
       VALUES ($1, $2, $3, $4, $5, $6, 'facebook', $7, 'user')
       ON CONFLICT (email) DO UPDATE SET
         picture_url = EXCLUDED.picture_url,
         facebook_user_id = EXCLUDED.facebook_user_id
       RETURNING id, uuid, email, role, provider, is_active`,
      [email, `facebook_${facebookId?.slice(0, 8) || email}`, firstName, lastName, displayName, pictureUrl, facebookId]
    );
    const dbUser = result.rows[0];

    // Deactivated by an admin: don't issue a session.
    if (!dbUser.is_active) {
      const blocked = NextResponse.redirect(new URL("/?facebook_error=account_inactive", baseUrl));
      blocked.cookies.delete("facebook_oauth_state");
      return blocked;
    }

    // Issue JWT
    const token = signToken({
      userId: dbUser.id,
      email: dbUser.email,
      role: dbUser.role,
      provider: dbUser.provider,
    });

    await logAuthEvent(request, { userUuid: dbUser.uuid, email: dbUser.email, eventType: "login", provider: "facebook" });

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
    // Clean up state cookie
    response.cookies.delete("facebook_oauth_state");
    return response;
  } catch (err) {
    console.error("Facebook callback error:", err);
    return NextResponse.redirect(new URL("/?facebook_error=server_error", baseUrl));
  }
}
