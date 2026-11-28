import { base64urlDecode } from "./base64url.ts";

export const ADMISSION_TOKEN_PREFIX = "dct1.";

const DCT_TAG = "dct1";
const DCT_VERSION = 1;
const PURPOSE_TOKEN = 1;
const ALG_ED25519 = 2;

const MAX_TENANT_BYTES = 128;
const MAX_DROP_BYTES = 128;
const MAX_ITEM_REF_BYTES = 128;
const MAX_TOKEN_ID_BYTES = 64;
const MAX_BUYER_ID_BYTES = 64;
const MAX_QUANTITY = 1_000_000;

const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export type AdmissionFields = {
  tenant: string;
  drop: string;
  itemRef: string;
  quantity: number;
  tokenId: string;
  issuedAt: number;
  buyerId: string | null;
};

export type AdmissionRejection =
  | "malformed"
  | "unsupported_format"
  | "unsupported_version"
  | "purpose_mismatch"
  | "alg_mismatch"
  | "field_out_of_range"
  | "signature_invalid";

export type AdmissionResult =
  | { ok: true; fields: AdmissionFields }
  | { ok: false; reason: AdmissionRejection };

type Reader = { bytes: Uint8Array; offset: number };

function unframe(
  wire: string,
): { payload: Uint8Array; signature: Uint8Array } | { reason: AdmissionRejection } {
  const parts = wire.split(".");
  if (parts.length !== 3) return { reason: "malformed" };
  if (parts[0] !== DCT_TAG) return { reason: "unsupported_format" };
  const payload = base64urlDecode(parts[1]);
  const signature = base64urlDecode(parts[2]);
  if (payload === null || signature === null) return { reason: "malformed" };
  return { payload, signature };
}

function readU8(reader: Reader): number | null {
  if (reader.offset + 1 > reader.bytes.length) return null;
  return reader.bytes[reader.offset++];
}

function readU32(reader: Reader): number | null {
  if (reader.offset + 4 > reader.bytes.length) return null;
  const value =
    ((reader.bytes[reader.offset] << 24) |
      (reader.bytes[reader.offset + 1] << 16) |
      (reader.bytes[reader.offset + 2] << 8) |
      reader.bytes[reader.offset + 3]) >>>
    0;
  reader.offset += 4;
  return value;
}

function readString(
  reader: Reader,
  maxBytes: number,
): { ok: true; value: string } | { ok: false; reason: AdmissionRejection } {
  if (reader.offset + 2 > reader.bytes.length) return { ok: false, reason: "malformed" };
  const length = (reader.bytes[reader.offset] << 8) | reader.bytes[reader.offset + 1];
  reader.offset += 2;
  if (length === 0 || length > maxBytes) return { ok: false, reason: "field_out_of_range" };
  if (reader.offset + length > reader.bytes.length) return { ok: false, reason: "malformed" };
  const slice = reader.bytes.subarray(reader.offset, reader.offset + length);
  reader.offset += length;
  try {
    return { ok: true, value: utf8.decode(slice) };
  } catch {
    return { ok: false, reason: "malformed" };
  }
}

function decodeFields(
  payload: Uint8Array,
): { ok: true; fields: AdmissionFields } | { ok: false; reason: AdmissionRejection } {
  if (payload.length < 3) return { ok: false, reason: "malformed" };
  if (payload[0] !== DCT_VERSION) return { ok: false, reason: "unsupported_version" };
  if (payload[1] !== PURPOSE_TOKEN) return { ok: false, reason: "purpose_mismatch" };
  if (payload[2] !== ALG_ED25519) return { ok: false, reason: "alg_mismatch" };

  const reader: Reader = { bytes: payload, offset: 3 };
  const tenant = readString(reader, MAX_TENANT_BYTES);
  if (!tenant.ok) return tenant;
  const drop = readString(reader, MAX_DROP_BYTES);
  if (!drop.ok) return drop;
  const itemRef = readString(reader, MAX_ITEM_REF_BYTES);
  if (!itemRef.ok) return itemRef;
  const quantity = readU32(reader);
  if (quantity === null) return { ok: false, reason: "malformed" };
  const tokenId = readString(reader, MAX_TOKEN_ID_BYTES);
  if (!tokenId.ok) return tokenId;
  const issuedAt = readU32(reader);
  if (issuedAt === null) return { ok: false, reason: "malformed" };
  const present = readU8(reader);
  if (present === null) return { ok: false, reason: "malformed" };
  let buyerId: string | null = null;
  if (present === 1) {
    const buyer = readString(reader, MAX_BUYER_ID_BYTES);
    if (!buyer.ok) return buyer;
    buyerId = buyer.value;
  } else if (present !== 0) {
    return { ok: false, reason: "malformed" };
  }
  if (reader.offset !== payload.length) return { ok: false, reason: "malformed" };
  if (quantity < 1 || quantity > MAX_QUANTITY) {
    return { ok: false, reason: "field_out_of_range" };
  }
  return {
    ok: true,
    fields: {
      tenant: tenant.value,
      drop: drop.value,
      itemRef: itemRef.value,
      quantity,
      tokenId: tokenId.value,
      issuedAt,
      buyerId,
    },
  };
}

export function decodeUnverified(wire: string): AdmissionFields | null {
  const unframed = unframe(wire);
  if ("reason" in unframed) return null;
  const decoded = decodeFields(unframed.payload);
  return decoded.ok ? decoded.fields : null;
}

async function verifySignature(
  payload: Uint8Array,
  signature: Uint8Array,
  publicKey: string,
): Promise<boolean> {
  const spki = base64urlDecode(publicKey);
  if (spki === null || spki.length !== 44) return false;
  for (let index = 0; index < ED25519_SPKI_PREFIX.length; index += 1) {
    if (spki[index] !== ED25519_SPKI_PREFIX[index]) return false;
  }
  try {
    const key = await crypto.subtle.importKey(
      "spki",
      spki as BufferSource,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      signature as BufferSource,
      payload as BufferSource,
    );
  } catch {
    return false;
  }
}

export async function verifyAdmission(
  wire: string,
  publicKey: string,
): Promise<AdmissionResult> {
  const unframed = unframe(wire);
  if ("reason" in unframed) return { ok: false, reason: unframed.reason };
  const decoded = decodeFields(unframed.payload);
  if (!decoded.ok) return decoded;
  if (unframed.signature.length !== 64) return { ok: false, reason: "malformed" };
  const valid = await verifySignature(unframed.payload, unframed.signature, publicKey);
  if (!valid) return { ok: false, reason: "signature_invalid" };
  return decoded;
}
