// AUTH_PASSWORD_HASH holds a bcrypt hash. A raw one is full of "$", which Next,
// Docker Compose and shells each expand differently inside .env files, so
// `npm run set-password` prints it base64url-encoded. A raw hash, with or
// without backslash escapes, is accepted too.

const BCRYPT = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

/** The bcrypt hash in the setting, or null when it is missing or mangled. */
export function decodePasswordHash(value: string | undefined): string | null {
  const v = (value ?? "").trim();
  const raw = v.replaceAll("\\$", "$");
  if (BCRYPT.test(raw)) return raw;
  const decoded = Buffer.from(v, "base64url").toString("utf8");
  return BCRYPT.test(decoded) ? decoded : null;
}
