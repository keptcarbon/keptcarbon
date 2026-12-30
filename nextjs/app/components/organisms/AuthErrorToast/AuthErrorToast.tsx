"use client";

import { useEffect, useState } from "react";

/**
 * Shows the outcome of an OAuth login that the callback refused. The
 * Google/LINE/Facebook callbacks (app/api/auth/{provider}/callback) redirect
 * to "/?{provider}_error=<code>"; this reads that once on page load, shows a
 * toast, and strips the param so a refresh or a shared link doesn't show it
 * again.
 *
 * Only codes listed in MESSAGES are shown. The other codes (cancelled,
 * state_mismatch, …) are left in the URL and stay silent, as before.
 */
const PROVIDER_PARAMS = ["google_error", "line_error", "facebook_error"] as const;

const MESSAGES: Record<string, string> = {
  account_inactive: "บัญชีนี้ถูกระงับการใช้งาน กรุณาติดต่อผู้ดูแลระบบ",
};

const AUTO_DISMISS_MS = 8000;

export default function AuthErrorToast() {
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const url = new URL(window.location.href);
    const param = PROVIDER_PARAMS.find((p) => MESSAGES[url.searchParams.get(p) ?? ""]);
    if (!param) return;

    setMessage(MESSAGES[url.searchParams.get(param)!]);
    url.searchParams.delete(param);
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }, []);

  useEffect(() => {
    if (!message) return;
    const t = setTimeout(() => setMessage(null), AUTO_DISMISS_MS);
    return () => clearTimeout(t);
  }, [message]);

  if (!message) return null;

  return (
    <div
      role="alert"
      style={{
        position: "fixed",
        top: 88,
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: 9999,
        width: "max-content",
        maxWidth: "calc(100vw - 32px)",
        display: "flex",
        alignItems: "center",
        gap: 10,
        background: "rgba(185, 28, 28, 0.96)",
        color: "#fff",
        padding: "10px 12px 10px 20px",
        borderRadius: 50,
        fontSize: 14,
        fontWeight: 700,
        boxShadow: "0 8px 28px rgba(0, 0, 0, 0.2)",
      }}
    >
      <i className="bi bi-person-slash" style={{ fontSize: 16 }} />
      <span>{message}</span>
      <button
        type="button"
        onClick={() => setMessage(null)}
        aria-label="ปิด"
        style={{
          border: "none",
          background: "rgba(255, 255, 255, 0.18)",
          color: "#fff",
          width: 26,
          height: 26,
          borderRadius: "50%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          cursor: "pointer",
          flexShrink: 0,
        }}
      >
        <i className="bi bi-x-lg" style={{ fontSize: 12 }} />
      </button>
    </div>
  );
}
