// amphi's key vault, on pqbox: llm-connect's `KeyVault` interface (so its
// `vaultStorage` and `useKeyVault` work unchanged), with amphi's own format,
// following pqbox's integration guide (labels and `ctx` in src/cryptography.ts).
//
// - A random 32-byte vault key (pqbox `generateKey`). Each secret is encrypted
//   with XChaCha20-Poly1305 under it, with a fresh nonce on every write and
//   ctx(vault id, secret's name) as associated data, so a record moved to
//   another name or another vault fails to open.
// - Passphrase: the vault key is also stored encrypted under a key derived
//   from the passphrase with Argon2id (pqbox `passwordDeriveKey`, in a worker;
//   a fresh salt is stored with it, the costs are constants of the format,
//   never read from storage). A wrong passphrase fails to open it.
// - On this device (`createOnDevice`, or `rememberOnDevice`): the vault key is
//   stored as it is in this browser's IndexedDB, so the vault opens without a
//   prompt. That protects nothing from someone who can read this browser's
//   storage (a copy of the profile included): it only keeps the secrets out of
//   plain text and lets amphi switch to a passphrase without changing format.
// - `lock()` (or `autoLockMs` without use) drops the vault key from memory.
//
// Records, format 1 (byte 1 first; any other first byte is refused):
//   header  1 | 0 (device) | id (16)                          on this device only
//           1 | 1 (passphrase) | id (16) | salt (16) | wrap    wrap = encrypt(vault key, ctx(id))
//   device  1 | vault key (32)
//   secret  1 | encrypt(secret, ctx(id, name))
// pqbox is loaded on first use.

import { type KeyVault, KeyVaultError, type KeyVaultState, type UnlockOptions } from "llm-connect";
import { ctx, deriveKey, KDF_COSTS, type KdfCosts, LABELS, pqbox } from "./cryptography.ts";

const V = 1;
const DB_VERSION = 2; // 1 was llm-connect's own format, dropped on upgrade
const META = "meta";
const SECRETS = "secrets";
const HEADER_ID = "vault";
const DEVICE_ID = "device";
const KEY_BYTES = 32;
const ID_BYTES = 16;
const SALT_BYTES = 16;

interface Header {
  id: Uint8Array;
  /** Null when the vault opens on this device only. */
  salt: Uint8Array | null;
  /** The vault key, encrypted under the passphrase key; null without a passphrase. */
  wrap: Uint8Array | null;
}

const utf8 = new TextEncoder();
const isBytes = (x: unknown): x is Uint8Array => x instanceof Uint8Array;
const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
};

/** The body of a record of format 1, or `unsupported` / `tampered`. */
function body(value: unknown, what: string): Uint8Array {
  if (!isBytes(value) || value.length < 1) throw new KeyVaultError("tampered", `Malformed ${what}`);
  if (value[0] !== V) throw new KeyVaultError("unsupported", `${what} of an unknown version (${value[0]})`);
  return value.subarray(1);
}

function parseHeader(value: unknown): Header {
  const b = body(value, "vault header");
  const mode = b[0];
  const id = b.slice(1, 1 + ID_BYTES);
  if (mode === 0 && b.length === 1 + ID_BYTES) return { id, salt: null, wrap: null };
  if (mode === 1 && b.length > 1 + ID_BYTES + SALT_BYTES) return { id, salt: b.slice(1 + ID_BYTES, 1 + ID_BYTES + SALT_BYTES), wrap: b.slice(1 + ID_BYTES + SALT_BYTES) };
  throw new KeyVaultError("tampered", "Malformed vault header");
}

const encodeHeader = (h: Header) => (h.salt && h.wrap ? join(Uint8Array.of(V, 1), h.id, h.salt, h.wrap) : join(Uint8Array.of(V, 0), h.id));

function normalizePassphrase(passphrase: string): string {
  // A lone surrogate would encode as U+FFFD, so two passphrases would derive the same key.
  if (typeof passphrase !== "string" || /\p{Cs}/u.test(passphrase)) throw new KeyVaultError("invalid-input", "The passphrase is not well-formed text");
  const normalized = passphrase.normalize("NFKC");
  if (!normalized) throw new KeyVaultError("invalid-input", "The passphrase is empty");
  return normalized;
}

function checkName(name: string) {
  if (typeof name !== "string" || !name) throw new KeyVaultError("invalid-input", "A secret needs a name");
}

interface Backend {
  persistent: boolean;
  get(store: string, key: string): Promise<unknown>;
  put(store: string, key: string, value: unknown): Promise<void>;
  /** Writes only when `key` is absent; whether it wrote. */
  add(store: string, key: string, value: unknown): Promise<boolean>;
  delete(store: string, key: string): Promise<void>;
  keys(store: string): Promise<string[]>;
  clear(): Promise<void>;
  /** Everything replaced by these records, all of it or (when it fails) nothing. */
  replace(meta: [string, Uint8Array][], secrets: [string, Uint8Array][]): Promise<void>;
}

function memoryBackend(): Backend {
  const stores: Record<string, Map<string, unknown>> = { [META]: new Map(), [SECRETS]: new Map() };
  const of = (s: string) => stores[s] as Map<string, unknown>;
  return {
    persistent: false,
    get: async (s, k) => of(s).get(k),
    put: async (s, k, v) => void of(s).set(k, v),
    add: async (s, k, v) => (of(s).has(k) ? false : (of(s).set(k, v), true)),
    delete: async (s, k) => void of(s).delete(k),
    keys: async (s) => [...of(s).keys()],
    clear: async () => Object.values(stores).forEach((m) => m.clear()),
    replace: async (meta, secrets) => {
      stores[META] = new Map(meta);
      stores[SECRETS] = new Map(secrets);
    },
  };
}

/** IndexedDB, opened for each operation (so nothing blocks another tab's upgrade), or null when unusable. */
async function indexedDbBackend(dbName: string): Promise<Backend | null> {
  const openDb = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(dbName, DB_VERSION);
      request.onupgradeneeded = () => {
        const d = request.result;
        for (const name of Array.from(d.objectStoreNames)) d.deleteObjectStore(name); // a copy: the list is live
        d.createObjectStore(META);
        d.createObjectStore(SECRETS);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  async function run<T>(stores: string[], mode: IDBTransactionMode, body: (tx: IDBTransaction) => IDBRequest | undefined): Promise<T> {
    const d = await openDb();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = d.transaction(stores, mode);
        let request: IDBRequest | undefined;
        try {
          request = body(tx);
        } catch (e) {
          // Without this, what was asked before the failure would be committed.
          tx.abort();
          throw e;
        }
        tx.oncomplete = () => resolve(request?.result as T);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      d.close();
    }
  }
  try {
    if (!globalThis.indexedDB) return null;
    (await openDb()).close();
  } catch {
    // Blocked (some private modes): the vault lives in memory.
    return null;
  }
  return {
    persistent: true,
    get: (s, k) => run([s], "readonly", (tx) => tx.objectStore(s).get(k)),
    put: async (s, k, v) => void (await run([s], "readwrite", (tx) => tx.objectStore(s).put(v, k))),
    async add(s, k, v) {
      let added = false;
      await run([s], "readwrite", (tx) => {
        const objects = tx.objectStore(s);
        const existing = objects.getKey(k);
        existing.onsuccess = () => {
          if (existing.result !== undefined) return;
          objects.add(v, k);
          added = true;
        };
        return undefined;
      });
      return added;
    },
    delete: async (s, k) => void (await run([s], "readwrite", (tx) => tx.objectStore(s).delete(k))),
    keys: async (s) => ((await run<IDBValidKey[]>([s], "readonly", (tx) => tx.objectStore(s).getAllKeys())) ?? []).filter((k): k is string => typeof k === "string"),
    clear: async () =>
      void (await run([META, SECRETS], "readwrite", (tx) => {
        tx.objectStore(META).clear();
        tx.objectStore(SECRETS).clear();
        return undefined;
      })),
    replace: async (meta, secrets) =>
      void (await run([META, SECRETS], "readwrite", (tx) => {
        for (const [name, records] of [[META, meta], [SECRETS, secrets]] as const) {
          const objects = tx.objectStore(name);
          objects.clear();
          for (const [k, v] of records) objects.put(v, k);
        }
        return undefined;
      })),
  };
}

export interface AmphiVault extends KeyVault {
  /** Create a vault that opens on this device without a passphrase. */
  createOnDevice(): Promise<void>;
  /**
   * Write the open vault again with a new id and a new key, behind `passphrase`
   * or (null) opening on this device, every secret kept. One transaction: a
   * failure leaves the vault as it was.
   */
  recreate(passphrase: string | null): Promise<void>;
  /** Whether the vault is protected by a passphrase (false before `load` or without a vault). */
  hasPassphrase(): boolean;
}

export interface AmphiVaultOptions {
  dbName: string;
  /** Idle time before the vault locks itself, or none; a function is asked again on every use. */
  autoLockMs?: number | (() => number | undefined);
  /** Argon2id costs: the format's (KDF_COSTS) unless a test passes small ones. Never stored. */
  kdfCosts?: KdfCosts;
}

export function createVault({ dbName, autoLockMs, kdfCosts = KDF_COSTS }: AmphiVaultOptions): AmphiVault {
  let state: KeyVaultState = "loading";
  let backend: Backend | null = null;
  let header: Header | null = null;
  let vaultKey: Uint8Array | null = null;
  /** Bumped by every lock: an operation started before it does not hand out plaintext. */
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let loading: Promise<void> | null = null;
  const listeners = new Set<(s: KeyVaultState) => void>();
  /** Says to the other tabs that the vault was written again; no key goes through it. */
  const tabs = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(dbName);
  tabs?.addEventListener("message", () => void load().then(follow).catch(() => {}));

  function setState(next: KeyVaultState) {
    if (state === next) return;
    state = next;
    for (const l of listeners) l(state);
  }
  function stopTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }
  function touch() {
    const idle = typeof autoLockMs === "function" ? autoLockMs() : autoLockMs;
    stopTimer();
    if (!idle || state !== "unlocked") return;
    timer = setTimeout(lock, idle);
  }
  function wipe() {
    generation++;
    stopTimer();
    vaultKey?.fill(0);
    vaultKey = null;
  }
  function lock() {
    wipe();
    if (state === "unlocked") setState(header ? "locked" : "empty");
  }
  function opened(key: Uint8Array) {
    vaultKey = key;
    generation++;
    setState("unlocked");
    touch();
  }
  async function storage<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (e) {
      if (e instanceof KeyVaultError) throw e;
      throw new KeyVaultError("storage", e instanceof Error ? e.message : "Storage failed");
    }
  }
  const store = () => backend as Backend;

  async function passphraseKey(passphrase: string, salt: Uint8Array): Promise<Uint8Array> {
    try {
      return await deriveKey(normalizePassphrase(passphrase), salt, kdfCosts);
    } catch (e) {
      if (e instanceof KeyVaultError) throw e;
      throw new KeyVaultError("unsupported", "The passphrase key could not be derived");
    }
  }
  /** The header of a vault with this passphrase: `raw` encrypted under a key derived from it, with a fresh salt. */
  async function protectedHeader(id: Uint8Array, raw: Uint8Array, passphrase: string): Promise<Header> {
    const pq = await pqbox();
    const salt = pq.passwordGenerateSalt();
    const kek = await passphraseKey(passphrase, salt);
    try {
      return { id, salt, wrap: pq.encrypt(kek, raw, { aad: ctx(LABELS.vaultKeyWrap, id) }) };
    } finally {
      kek.fill(0);
    }
  }
  /** The vault key of `h`, or `wrong-passphrase` (a changed header reads the same). */
  async function unwrap(h: Header, passphrase: string): Promise<Uint8Array> {
    if (!h.salt || !h.wrap) throw new KeyVaultError("invalid-input", "This vault has no passphrase");
    const pq = await pqbox();
    const kek = await passphraseKey(passphrase, h.salt);
    let raw: Uint8Array;
    try {
      raw = pq.decrypt(kek, h.wrap, { aad: ctx(LABELS.vaultKeyWrap, h.id) });
    } catch {
      throw new KeyVaultError("wrong-passphrase", "Wrong passphrase");
    } finally {
      kek.fill(0);
    }
    if (raw.length !== KEY_BYTES) throw new KeyVaultError("tampered", "Bad vault key");
    return raw;
  }
  async function readHeader(): Promise<Header | null> {
    const value = await backend?.get(META, HEADER_ID);
    return value === undefined ? null : parseHeader(value);
  }
  async function rememberDevice(key: Uint8Array) {
    if (backend?.persistent) await storage(() => store().put(META, DEVICE_ID, join(Uint8Array.of(V), key)));
  }
  async function forgetDevice() {
    if (backend) await storage(() => store().delete(META, DEVICE_ID));
  }
  async function applyDeviceOption(key: Uint8Array, options?: UnlockOptions) {
    if (options?.rememberOnDevice === true) await rememberDevice(key);
    else if (options?.rememberOnDevice === false) await forgetDevice();
  }
  async function unlockWithDevice() {
    const record = await backend?.get(META, DEVICE_ID);
    if (record === undefined) return;
    const key = body(record, "device key");
    if (key.length === KEY_BYTES) opened(key.slice());
  }

  function load(): Promise<KeyVaultState> {
    loading ??= (async () => {
      backend = (await indexedDbBackend(dbName)) ?? memoryBackend();
      try {
        header = await readHeader();
      } catch {
        // Unreadable, malformed or of another version: locked, and unlock says why.
        header = null;
        setState("locked");
        return;
      }
      setState(header ? "locked" : "empty");
      if (header) await unlockWithDevice().catch(() => {});
    })();
    return loading.then(() => state);
  }
  /**
   * Another tab may have written the vault again (`recreate`, `reset`): the key held here opens
   * nothing of it, and would seal secrets that nobody can open. Start from what is stored now.
   */
  async function follow() {
    if (!store().persistent) return;
    const stored = await readHeader();
    if (stored && header && stored.id.every((b, i) => b === header?.id[i])) {
      header = stored; // maybe under another passphrase, for the same key
      return;
    }
    if (!stored && !header) return;
    wipe();
    header = stored;
    setState(stored ? "locked" : "empty");
    if (stored) await unlockWithDevice().catch(() => {});
  }
  async function unlocked() {
    await load();
    if (state === "unlocked") await follow();
    if (state !== "unlocked" || !vaultKey || !header) throw new KeyVaultError("locked", "The vault is locked");
    return { key: vaultKey, id: header.id, at: generation };
  }
  async function seal(key: Uint8Array, id: Uint8Array, name: string, plain: Uint8Array): Promise<Uint8Array> {
    return join(Uint8Array.of(V), (await pqbox()).encrypt(key, plain, { aad: ctx(LABELS.vaultSecret, id, name) }));
  }
  async function unseal(key: Uint8Array, id: Uint8Array, name: string, record: unknown): Promise<Uint8Array> {
    const ct = body(record, `secret ${name}`);
    const pq = await pqbox();
    try {
      return pq.decrypt(key, ct, { aad: ctx(LABELS.vaultSecret, id, name) });
    } catch {
      throw new KeyVaultError("tampered", "Authentication failed");
    }
  }
  function stillUnlocked(at: number) {
    if (at !== generation) throw new KeyVaultError("locked", "The vault was locked");
  }
  async function reset() {
    await load();
    wipe();
    await storage(() => store().clear());
    header = null;
    setState("empty");
    tabs?.postMessage("changed");
  }
  /** Write a new header with a fresh vault key; `protect` adds the passphrase or nothing. */
  async function make(protect: (id: Uint8Array, raw: Uint8Array) => Promise<Header>, onDevice: boolean) {
    await load();
    if (state !== "empty") throw new KeyVaultError("exists", "A vault exists already");
    const pq = await pqbox();
    const id = pq.generateKey().slice(0, ID_BYTES);
    const raw = pq.generateKey();
    const next = await protect(id, raw);
    const added = await storage(() => store().add(META, HEADER_ID, encodeHeader(next)));
    if (!added) {
      header = await readHeader().catch(() => null);
      setState("locked");
      throw new KeyVaultError("exists", "A vault exists already");
    }
    // Stale records of a vault reset elsewhere would never open.
    for (const name of await store().keys(SECRETS)) await store().delete(SECRETS, name);
    header = next;
    if (onDevice) await rememberDevice(raw);
    else await forgetDevice();
    opened(raw);
    tabs?.postMessage("changed");
  }

  async function recreate(passphrase: string | null) {
    if (passphrase !== null) normalizePassphrase(passphrase);
    const { key, id: oldId, at } = await unlocked();
    const pq = await pqbox();
    const id = pq.generateKey().slice(0, ID_BYTES);
    const raw = pq.generateKey();
    const secrets: [string, Uint8Array][] = [];
    for (const name of await store().keys(SECRETS)) {
      const plain = await unseal(key, oldId, name, await store().get(SECRETS, name));
      secrets.push([name, await seal(raw, id, name, plain)]);
      plain.fill(0);
    }
    const next = passphrase === null ? { id, salt: null, wrap: null } : await protectedHeader(id, raw, passphrase);
    stillUnlocked(at);
    const meta: [string, Uint8Array][] = [[HEADER_ID, encodeHeader(next)]];
    if (passphrase === null && store().persistent) meta.push([DEVICE_ID, join(Uint8Array.of(V), raw)]);
    await storage(() => store().replace(meta, secrets));
    wipe();
    header = next;
    opened(raw);
    tabs?.postMessage("changed");
  }

  return {
    getState: () => state,
    get isLocked() {
      return state !== "unlocked";
    },
    get persistent() {
      return !!backend?.persistent;
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(state);
      return () => {
        listeners.delete(listener);
      };
    },
    load,
    hasPassphrase: () => !!header?.salt,
    recreate,
    createOnDevice: () => make(async (id) => ({ id, salt: null, wrap: null }), true),
    async create(passphrase, options) {
      normalizePassphrase(passphrase);
      await make((id, raw) => protectedHeader(id, raw, passphrase), options?.rememberOnDevice === true);
    },
    async unlock(passphrase, options) {
      await load();
      const stored = await readHeader();
      if (!stored) {
        header = null;
        setState("empty");
        throw new KeyVaultError("no-vault", "No vault on this device");
      }
      const raw = await unwrap(stored, passphrase);
      header = stored;
      await applyDeviceOption(raw, options);
      opened(raw);
    },
    lock,
    touch,
    async changePassphrase(oldPassphrase, newPassphrase) {
      await load();
      const stored = await readHeader();
      if (!stored) throw new KeyVaultError("no-vault", "No vault on this device");
      normalizePassphrase(newPassphrase);
      const raw = await unwrap(stored, oldPassphrase);
      try {
        const next = await protectedHeader(stored.id, raw, newPassphrase);
        await storage(() => store().put(META, HEADER_ID, encodeHeader(next)));
        header = next;
      } finally {
        raw.fill(0);
      }
      touch();
    },
    async isRememberedOnDevice() {
      await load();
      return (await backend?.get(META, DEVICE_ID)) !== undefined;
    },
    async forgetDevice() {
      await load();
      if (header && !header.salt) throw new KeyVaultError("invalid-input", "Without a passphrase, the device copy is the only way to open this vault");
      await forgetDevice();
    },
    async get(name) {
      checkName(name);
      const { key, id, at } = await unlocked();
      const record = await store().get(SECRETS, name);
      if (record === undefined) return null;
      const plain = await unseal(key, id, name, record);
      stillUnlocked(at);
      touch();
      const secret = new TextDecoder().decode(plain);
      plain.fill(0);
      return secret;
    },
    async set(name, secret) {
      checkName(name);
      if (typeof secret !== "string") throw new KeyVaultError("invalid-input", "A secret is a string");
      const { key, id, at } = await unlocked();
      const bytes = utf8.encode(secret);
      const record = await seal(key, id, name, bytes);
      bytes.fill(0);
      stillUnlocked(at);
      await storage(() => store().put(SECRETS, name, record));
      touch();
    },
    async delete(name) {
      checkName(name);
      await load();
      await storage(() => store().delete(SECRETS, name));
      touch();
    },
    async list() {
      await load();
      touch();
      return (await store().keys(SECRETS)).sort();
    },
    reset,
    destroy: reset,
  };
}
