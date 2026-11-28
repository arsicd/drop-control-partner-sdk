export const ADMISSION_HASH_PARAM = "token";
export const ADMISSION_TOKEN_PREFIX = "dct1.";

/**
 * Extracts a `dct1.` admission token from a URL hash string (e.g. `#token=dct1...`).
 * Pure function; safe to call in any runtime.
 */
export function extractAdmissionFromHash(hash: string): string | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw === "") return null;
  const params = new URLSearchParams(raw);
  const token = params.get(ADMISSION_HASH_PARAM)?.trim() ?? "";
  if (!token.startsWith(ADMISSION_TOKEN_PREFIX)) return null;
  return token;
}

/**
 * Removes the `token` parameter from a URL hash string while preserving any other parameters.
 */
export function stripAdmissionFromHash(hash: string): string {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw === "") return "";
  const params = new URLSearchParams(raw);
  if (!params.has(ADMISSION_HASH_PARAM)) {
    return hash.startsWith("#") ? hash : `#${raw}`;
  }
  params.delete(ADMISSION_HASH_PARAM);
  const next = params.toString();
  return next === "" ? "" : `#${next}`;
}

export type ConsumeAdmissionOptions = {
  /**
   * When true (default), removes `#token=...` from the browser URL via `history.replaceState`
   * immediately after reading so the bearer token does not remain in history or referrers.
   */
  scrubUrl?: boolean;
};

/**
 * Reads a Drop Control admission token from `window.location.hash` and optionally scrubs
 * it from the address bar. Returns `null` on SSR or when no `dct1.` token is present.
 */
export function consumeAdmissionFromLocation(
  options: ConsumeAdmissionOptions = {},
): string | null {
  if (typeof window === "undefined" || typeof window.location === "undefined") {
    return null;
  }
  const token = extractAdmissionFromHash(window.location.hash);
  if (token === null) return null;

  if (options.scrubUrl !== false && typeof window.history?.replaceState === "function") {
    const nextHash = stripAdmissionFromHash(window.location.hash);
    const nextUrl = `${window.location.pathname}${window.location.search}${nextHash}`;
    window.history.replaceState(window.history.state, "", nextUrl);
  }

  return token;
}
