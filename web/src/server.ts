import {
  createServerEntry,
  createStartHandler,
  defaultStreamHandler,
} from "@tanstack/react-start/server";

/**
 * The web Worker's entry: TanStack Start's default handler, plus security
 * headers on every response. A header a route already set is kept.
 */

const handler = createStartHandler(defaultStreamHandler);

const SECURITY_HEADERS: Record<string, string> = {
  // No other site may frame any page (sign-in included): no clickjacking.
  "Content-Security-Policy":
    "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
  "X-Frame-Options": "DENY",
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
};

export default createServerEntry({
  async fetch(request, opts) {
    const response = await handler(request, opts);
    // Responses can have immutable headers; copy into one we can change.
    const out = new Response(response.body, response);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      if (!out.headers.has(name)) out.headers.set(name, value);
    }
    return out;
  },
});
