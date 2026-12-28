import type { NextConfig } from "next";

const appUrl = process.env.APP_URL ?? "";
const port = process.env.PORT || "3008";

// Hosts a form may be posted from. Next rejects a server action when the
// browser's Origin does not match the Host it sees, which is the normal case
// behind a proxy or tunnel, so the public address has to be listed.
const allowedOrigins = [
  URL.canParse(appUrl) ? new URL(appUrl).host : "",
  ...(process.env.ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()),
  `localhost:${port}`,
  `127.0.0.1:${port}`,
].filter(Boolean);

// The CSP covers framing only, which cannot break Next's inline hydration. Do
// not add script-src or default-src without nonce support.
const securityHeaders = [
  { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), usb=(), payment=()" },
  ...(appUrl.startsWith("https://") ? [{ key: "Strict-Transport-Security", value: "max-age=31536000" }] : []),
];

const nextConfig: NextConfig = {
  // Playwright finds its browsers relative to its own files; keep it unbundled.
  serverExternalPackages: ["playwright"],
  poweredByHeader: false,
  experimental: { serverActions: { allowedOrigins } },
  headers: async () => [{ source: "/:path*", headers: securityHeaders }],
};

export default nextConfig;
