import { base64urlDecode, base64urlEncode } from "./base64url.ts";

const DCT_TAG = "dct1";
const DCT_VERSION = 1;
const PURPOSE_TOKEN = 1;
const ALG_ED25519 = 2;

const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

const encoder = new TextEncoder();

export type MintAdmissionFields = {
  tenant: string;
  drop: string;
  itemRef: string;
  quantity: number;
  tokenId: string;
  issuedAt: number;
  buyerId?: string | null;
};

export type SigningKeyPair = {
  privateKey: CryptoKey;
  /** Unpadded base64url 44-byte Ed25519 SPKI public key. */
  publicKey: string;
};

function concat(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u16(value: number): Uint8Array {
  return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
}

function u32(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function encodedString(value: string): Uint8Array {
  const bytes = encoder.encode(value);
  return concat(u16(bytes.length), bytes);
}

/**
 * Encodes a `dct1` admission token payload in the exact canonical big-endian binary format.
 */
export function encodeAdmissionPayload(fields: MintAdmissionFields): Uint8Array {
  const buyer = fields.buyerId ?? null;
  return concat(
    new Uint8Array([DCT_VERSION, PURPOSE_TOKEN, ALG_ED25519]),
    encodedString(fields.tenant),
    encodedString(fields.drop),
    encodedString(fields.itemRef),
    u32(fields.quantity),
    encodedString(fields.tokenId),
    u32(fields.issuedAt),
    buyer === null ? new Uint8Array([0]) : concat(new Uint8Array([1]), encodedString(buyer)),
  );
}

/**
 * Generates an ephemeral Ed25519 key pair for local simulation and testing.
 */
export async function generateEd25519KeyPair(): Promise<SigningKeyPair> {
  const generated = (await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const jwk = (await crypto.subtle.exportKey("jwk", generated.publicKey)) as JsonWebKey;
  const x = typeof jwk.x === "string" ? base64urlDecode(jwk.x) : null;
  if (x === null || x.length !== 32) {
    throw new Error("could not export Ed25519 public key");
  }
  const publicKey = base64urlEncode(concat(ED25519_SPKI_PREFIX, x));
  return { privateKey: generated.privateKey, publicKey };
}

/**
 * Signs `fields` with an Ed25519 private key and frames the result as `dct1.<payload>.<signature>`.
 */
export async function mintAdmissionToken(
  fields: MintAdmissionFields,
  privateKey: CryptoKey,
): Promise<string> {
  const payload = encodeAdmissionPayload(fields);
  const sigBuffer = await crypto.subtle.sign(
    { name: "Ed25519" },
    privateKey,
    payload as BufferSource,
  );
  return `${DCT_TAG}.${base64urlEncode(payload)}.${base64urlEncode(new Uint8Array(sigBuffer))}`;
}

/**
 * Generates a cryptographically random 32-byte pairing root secret encoded as unpadded base64url.
 */
export function randomRootSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64urlEncode(bytes);
}
