import { base64urlDecode, base64urlEncode } from "./base64url.js";

const PURPOSE_LABEL = "drop-control/purpose-key/v1";
const CREDENTIAL_PREFIX = "dck1_";
const ROOT_SECRET_BYTES = 32;

const encoder = new TextEncoder();

export type Purpose = "admin" | "settlement";

export function rootSecretFromWire(value: string): Uint8Array | null {
  const bytes = base64urlDecode(value);
  return bytes !== null && bytes.length === ROOT_SECRET_BYTES ? bytes : null;
}

export async function purposeCredential(
  root: Uint8Array,
  purpose: Purpose,
  tenantId: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    root as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${PURPOSE_LABEL}/${purpose}/${tenantId}`),
  );
  return CREDENTIAL_PREFIX + base64urlEncode(new Uint8Array(mac));
}
