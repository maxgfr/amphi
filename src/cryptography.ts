// amphi's cryptography conventions, after pqbox's integration guide
// (https://github.com/maxgfr/pqbox/blob/main/docs/INTEGRATION.md): every
// label in one place, the `ctx` encoding of associated data and MAC inputs,
// and the Argon2id derivation, run off the page's thread.
//
// Labels are `amphi/v<N>/<purpose>`, N being the version of the format they
// belong to (sync: amphi.json `amphi/2`, objects starting with byte 2; key
// vault: records starting with byte 1). Changing a label, a cost or a field
// order is a new format version.

/** Every label amphi uses, each for one purpose only. */
export const LABELS = {
  /** HKDF info: the sync content key (XChaCha20-Poly1305), from the passphrase key. */
  syncContentKey: "amphi/v2/sync-content-key",
  /** HKDF info: the sync naming key (HMAC-SHA-256), from the passphrase key. */
  syncNamingKey: "amphi/v2/sync-naming-key",
  /** HMAC input: the passphrase check value in amphi.json. */
  syncCheck: "amphi/v2/sync-check",
  /** HMAC input: the name of a record's object, from its path. */
  syncObjectName: "amphi/v2/sync-object-name",
  /** HMAC input: the name of a file's object, from its sha-256. */
  syncMediaName: "amphi/v2/sync-media-name",
  /** AEAD associated data: an object's path, bound to the object's name. */
  syncObjectPath: "amphi/v2/sync-object-path",
  /** AEAD associated data: an object's content, bound to its path. */
  syncObjectBody: "amphi/v2/sync-object-body",
  /** AEAD associated data: the vault key encrypted under the passphrase key, bound to the vault id. */
  vaultKeyWrap: "amphi/v1/vault-key-wrap",
  /** AEAD associated data: a secret, bound to the vault id and its name. */
  vaultSecret: "amphi/v1/vault-secret",
} as const;

/**
 * Argon2id costs of every password-derived key, constants of the formats that
 * use them (sync `amphi/2`, vault 1): pqbox's defaults, 64 MiB, 3 passes,
 * 1 lane, 32-byte key. Never read from stored data.
 */
export interface KdfCosts {
  /** Memory in KiB. */
  m: number;
  t: number;
  p: number;
}
export const KDF_COSTS: KdfCosts = Object.freeze({ m: 65_536, t: 3, p: 1 });

const utf8 = new TextEncoder();

/** `UTF-8(label) ‖ 0x00 ‖ for each field: u32_be(length) ‖ field`: no two inputs give the same bytes. */
export function ctx(label: string, ...fields: (Uint8Array | string)[]): Uint8Array {
  const head = utf8.encode(label);
  const parts = fields.map((f) => (typeof f === "string" ? utf8.encode(f) : f));
  const out = new Uint8Array(head.length + 1 + parts.reduce((n, f) => n + 4 + f.length, 0));
  out.set(head, 0);
  const view = new DataView(out.buffer);
  let i = head.length + 1; // out[head.length] is the 0x00 separator
  for (const f of parts) {
    view.setUint32(i, f.length);
    out.set(f, i + 4);
    i += 4 + f.length;
  }
  return out;
}

type Pqbox = typeof import("pqbox");
let pqboxModule: Promise<Pqbox> | null = null;
/** pqbox, loaded on first use (about 1 MB of WebAssembly). */
export const pqbox = (): Promise<Pqbox> => (pqboxModule ??= import("pqbox"));

/** What the Argon2id worker answers. */
export type KdfReply = { key: Uint8Array } | { error: string };

export class KdfError extends Error {
  override name = "KdfError";
}

/**
 * A 32-byte key from a password and a stored salt (pqbox `passwordDeriveKey`,
 * Argon2id). In a page it runs in a worker (src/workers/kdf.ts), so the 64 MiB
 * and the time it takes do not freeze the interface; elsewhere (tests) inline.
 */
export async function deriveKey(password: string, salt: Uint8Array, costs: KdfCosts = KDF_COSTS): Promise<Uint8Array> {
  if (typeof window === "undefined" || typeof Worker === "undefined") {
    const pq = await pqbox();
    try {
      return pq.passwordDeriveKey(password, salt, { mCost: costs.m, tCost: costs.t, pCost: costs.p });
    } catch (e) {
      throw new KdfError((e as Error).message);
    }
  }
  const { scriptURL } = await import("./trusted.ts");
  const worker = new Worker(scriptURL("./kdf.js"), { type: "module", name: "amphi-kdf" });
  try {
    const reply = await new Promise<KdfReply>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<KdfReply>) => resolve(e.data);
      worker.onerror = (e) => reject(new KdfError(e.message || "The key derivation failed"));
      worker.postMessage({ password, salt, costs });
    });
    if ("error" in reply) throw new KdfError(reply.error);
    return reply.key;
  } finally {
    // A new worker each time: its 64 MiB of WebAssembly memory goes with it.
    worker.terminate();
  }
}
