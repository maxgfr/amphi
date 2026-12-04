// End-to-end encryption of the synced tree, through pqbox, following its
// integration guide (labels and `ctx` in src/cryptography.ts). The repository
// sees only amphi.json and opaque objects.
//
// The passphrase goes through Argon2id (pqbox `passwordDeriveKey`, with the
// format's constant costs and a random salt kept in amphi.json), and
// HKDF-SHA-256 splits the result into a content key (XChaCha20-Poly1305) and
// a naming key (HMAC-SHA-256) that names the objects (`objects/<hmac of the
// path>`, `media/<hmac of the hash>` for the original files, so listing a
// repository never means downloading its media). An object is:
//   0x02 (format version) | u16 length | encrypt(path, aad = ctx(name)) | encrypt(content, aad = ctx(path))
// The first part tells a device which path an object it has never seen holds;
// both are bound to where they sit, so an object moved, swapped or edited
// fails to open. amphi.json keeps an HMAC check value: a wrong passphrase is
// told apart from a damaged repository. Another first byte is refused.

import { decrypt, encrypt, hkdfSha256, hmacSha256, hmacSha256Verify, passwordGenerateSalt } from "pqbox";
import { ctx, deriveKey, KDF_COSTS, type KdfCosts, LABELS } from "../cryptography.ts";

export { KDF_COSTS, type KdfCosts };

/** The version byte of an object (format `amphi/2`). */
const VERSION = 2;

export interface Keys {
  /** XChaCha20-Poly1305 key of the contents. */
  content: Uint8Array;
  /** HMAC-SHA-256 key of the object names and the check value. */
  naming: Uint8Array;
}

export class CryptoError extends Error {
  override name = "CryptoError";
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => new Uint8Array((s.match(/^(?:[0-9a-f]{2})*$/) ? (s.match(/../g) ?? []) : []).map((x) => Number.parseInt(x, 16)));

export function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(s: string): Uint8Array {
  const bin = atob(s.replace(/\s/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A fresh 16-byte Argon2id salt. */
export const newSalt = () => passwordGenerateSalt();

/** The keys of a passphrase. `costs` are the format's; only tests pass smaller ones. */
export async function deriveKeys(passphrase: string, salt: Uint8Array, costs: KdfCosts = KDF_COSTS): Promise<Keys> {
  let master: Uint8Array;
  try {
    master = await deriveKey(passphrase.normalize("NFC"), salt, costs);
  } catch {
    throw new CryptoError("The key parameters of this repository are not accepted");
  }
  try {
    return {
      content: hkdfSha256(master, { info: enc.encode(LABELS.syncContentKey) }),
      naming: hkdfSha256(master, { info: enc.encode(LABELS.syncNamingKey) }),
    };
  } finally {
    master.fill(0);
  }
}

/** Stored in amphi.json: tells whether a passphrase is the right one. */
export const checkValue = async (keys: Keys) => hex(hmacSha256(keys.naming, ctx(LABELS.syncCheck)));

/** Whether `check` (from amphi.json) is the check value of these keys, compared in constant time. */
export const checkMatches = (keys: Keys, check: string) => hmacSha256Verify(keys.naming, ctx(LABELS.syncCheck), unhex(check));

const BLOB = /^blobs\/([0-9a-f]{64})(?:\.[a-z0-9]+)?$/;

/** Where a path is stored. A file's name depends on its hash only, not on its extension. */
export async function objectName(keys: Keys, path: string): Promise<string> {
  const blob = BLOB.exec(path);
  return blob ? `media/${hex(hmacSha256(keys.naming, ctx(LABELS.syncMediaName, blob[1] as string)))}` : `objects/${hex(hmacSha256(keys.naming, ctx(LABELS.syncObjectName, path)))}`;
}

/** XChaCha20-Poly1305 (pqbox) with a fresh random nonce, bound to `aad`. */
export async function seal(keys: Keys, aad: Uint8Array, plain: Uint8Array): Promise<Uint8Array> {
  return encrypt(keys.content, plain, { aad });
}

export async function open(keys: Keys, aad: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  try {
    return decrypt(keys.content, sealed, { aad });
  } catch {
    throw new CryptoError("Encrypted data does not open: wrong key, or changed");
  }
}

export async function encryptFile(keys: Keys, path: string, bytes: Uint8Array): Promise<{ name: string; bytes: Uint8Array }> {
  const name = await objectName(keys, path);
  const head = await seal(keys, ctx(LABELS.syncObjectPath, name), enc.encode(path));
  const body = await seal(keys, ctx(LABELS.syncObjectBody, path), bytes);
  const out = new Uint8Array(3 + head.length + body.length);
  out[0] = VERSION;
  new DataView(out.buffer).setUint16(1, head.length);
  out.set(head, 3);
  out.set(body, 3 + head.length);
  return { name, bytes: out };
}

/** Opens an object found at `name`; it may be stored as bytes or as base64 text (which never starts with byte 2). */
export async function decryptFile(keys: Keys, name: string, stored: Uint8Array): Promise<{ path: string; bytes: Uint8Array }> {
  let b = stored;
  if (b[0] !== VERSION) {
    try {
      b = fromBase64(dec.decode(b));
    } catch {
      throw new CryptoError("Not an amphi encrypted object");
    }
  }
  if (b.length < 3) throw new CryptoError("Not an amphi encrypted object");
  if (b[0] !== VERSION) throw new CryptoError(`Encrypted object of an unknown version (${b[0]})`);
  const n = new DataView(b.buffer, b.byteOffset).getUint16(1);
  const path = dec.decode(await open(keys, ctx(LABELS.syncObjectPath, name), b.subarray(3, 3 + n)));
  if ((await objectName(keys, path)) !== name) throw new CryptoError("Encrypted object is not where it belongs");
  return { path, bytes: await open(keys, ctx(LABELS.syncObjectBody, path), b.subarray(3 + n)) };
}
