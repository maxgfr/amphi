import { beforeEach, describe, expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { KeyVaultError } from "llm-connect";
import { createVault } from "./vault.ts";

const CHEAP = { m: 1024, t: 1, p: 1 };
let n = 0;
let name = "";
const make = (autoLockMs?: number) => createVault({ dbName: name, kdfCosts: CHEAP, autoLockMs });

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  name = `vault-${n++}`;
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(KeyVaultError);
    return (e as KeyVaultError).code;
  }
  throw new Error("expected a KeyVaultError");
}

/** The raw stores, as IndexedDB holds them. */
function raw(store: string): Promise<Map<string, unknown>> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(name);
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const tx = r.result.transaction(store, "readonly");
      const out = new Map<string, unknown>();
      const c = tx.objectStore(store).openCursor();
      c.onsuccess = () => {
        if (!c.result) return;
        out.set(String(c.result.key), c.result.value);
        c.result.continue();
      };
      tx.oncomplete = () => {
        r.result.close();
        resolve(out);
      };
    };
  });
}

async function rawPut(store: string, key: string, value: unknown) {
  await new Promise<void>((resolve, reject) => {
    const r = indexedDB.open(name);
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const tx = r.result.transaction(store, "readwrite");
      tx.objectStore(store).put(value, key);
      tx.oncomplete = () => {
        r.result.close();
        resolve();
      };
    };
  });
}

describe("vault on the device", () => {
  test("round trip; opens again without a prompt; secrets are never stored in clear", async () => {
    const a = make();
    expect(await a.load()).toBe("empty");
    await a.createOnDevice();
    expect(a.getState()).toBe("unlocked");
    expect(a.hasPassphrase()).toBe(false);
    await a.set("openai", "sk-very-secret");
    expect(await a.get("openai")).toBe("sk-very-secret");
    expect(await a.get("missing")).toBeNull();
    expect(await a.list()).toEqual(["openai"]);

    const b = make();
    expect(await b.load()).toBe("unlocked");
    expect(await b.get("openai")).toBe("sk-very-secret");

    const secrets = await raw("secrets");
    const record = secrets.get("openai") as Uint8Array;
    expect(record[0]).toBe(1); // the format version
    expect(new TextDecoder().decode(record)).not.toContain("very-secret");
    const device = (await raw("meta")).get("device") as Uint8Array;
    expect([device[0], device.length]).toEqual([1, 33]);
    expect(await code(b.forgetDevice())).toBe("invalid-input");
  });

  test("a changed record, a record moved to another name and a record of another version are refused", async () => {
    const v = make();
    await v.load();
    await v.createOnDevice();
    await v.set("a", "alpha");
    await v.set("b", "beta");
    const secrets = await raw("secrets");
    const a = secrets.get("a") as Uint8Array;
    const flipped = a.slice();
    flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 1;
    await rawPut("secrets", "a", flipped);
    expect(await code(v.get("a"))).toBe("tampered");
    await rawPut("secrets", "b", a);
    expect(await code(v.get("b"))).toBe("tampered");
    for (const version of [0, 2, 0xff]) {
      const other = a.slice();
      other[0] = version;
      await rawPut("secrets", "a", other);
      expect(await code(v.get("a"))).toBe("unsupported");
    }
    await rawPut("secrets", "a", { v: 1, ct: a.subarray(1) });
    expect(await code(v.get("a"))).toBe("tampered");
  });

  test("another vault's key does not open these records", async () => {
    const v = make();
    await v.load();
    await v.createOnDevice();
    await v.set("a", "alpha");
    const record = (await raw("secrets")).get("a");
    await v.reset();
    await v.createOnDevice();
    await rawPut("secrets", "a", record);
    expect(await code(v.get("a"))).toBe("tampered");
  });
});

describe("vault behind a passphrase", () => {
  const PASS = "correct horse battery staple";

  test("locks, refuses a wrong passphrase, opens with the right one", async () => {
    const a = make();
    await a.load();
    await a.create(PASS, { rememberOnDevice: false });
    expect(a.hasPassphrase()).toBe(true);
    await a.set("github", "ghp_token");
    a.lock();
    expect(a.getState()).toBe("locked");
    expect(await code(a.get("github"))).toBe("locked");
    expect(await a.list()).toEqual(["github"]);

    const b = make();
    expect(await b.load()).toBe("locked");
    expect(await code(b.unlock("wrong passphrase"))).toBe("wrong-passphrase");
    expect(await code(b.unlock(""))).toBe("invalid-input");
    await b.unlock(PASS);
    expect(await b.get("github")).toBe("ghp_token");
    expect((await raw("meta")).has("device")).toBe(false);
    // 1 | 1 (passphrase) | id (16) | salt (16) | wrap: the Argon2id costs are the format's, never stored.
    const header = (await raw("meta")).get("vault") as Uint8Array;
    expect([header[0], header[1]]).toEqual([1, 1]);
    expect(header.length).toBeLessThan(1 + 1 + 16 + 16 + 100);
  });

  test("a changed key wrap is refused; a new passphrase replaces the old one", async () => {
    const v = make();
    await v.load();
    await v.create(PASS);
    await v.set("k", "value");
    await v.changePassphrase(PASS, "another long passphrase");
    v.lock();
    expect(await code(v.unlock(PASS))).toBe("wrong-passphrase");
    await v.unlock("another long passphrase");
    expect(await v.get("k")).toBe("value");

    const header = ((await raw("meta")).get("vault") as Uint8Array).slice();
    header[header.length - 1] = (header[header.length - 1] ?? 0) ^ 1;
    await rawPut("meta", "vault", header);
    v.lock();
    expect(await code(v.unlock("another long passphrase"))).toBe("wrong-passphrase");
  });

  test("written again behind a passphrase, then on the device: every secret follows, the old key opens nothing", async () => {
    const v = make();
    await v.load();
    await v.createOnDevice();
    await v.set("a", "one");
    await v.set("b", "two");
    const old = await raw("secrets");
    await v.recreate(PASS);
    expect(await v.get("a")).toBe("one");
    expect(await v.isRememberedOnDevice()).toBe(false);
    expect((await raw("secrets")).get("a")).not.toEqual(old.get("a"));
    const locked = make();
    expect(await locked.load()).toBe("locked");
    expect(await code(locked.recreate(null))).toBe("locked");
    await locked.unlock(PASS);
    await locked.recreate(null);
    expect(locked.hasPassphrase()).toBe(false);
    const next = make();
    expect(await next.load()).toBe("unlocked");
    expect([await next.get("a"), await next.get("b")]).toEqual(["one", "two"]);
  });

  test("written again in one tab, it locks in the others, which cannot write under the old key", async () => {
    const [a, b] = [make(), make()];
    await a.load();
    await a.createOnDevice();
    await a.set("github", "ghp_token");
    expect(await b.load()).toBe("unlocked");
    await a.recreate(PASS);
    // Before any message arrives.
    expect(await code(b.set("openai", "sk-typed-in-b"))).toBe("locked");
    expect(await a.list()).toEqual(["github"]);
    await b.unlock(PASS);
    expect(await b.get("github")).toBe("ghp_token");

    // Nothing is asked of the other tab: it follows by itself, with a passphrase or without.
    await a.recreate("another long passphrase");
    await Bun.sleep(50);
    expect(b.getState()).toBe("locked");
    await a.recreate(null);
    await Bun.sleep(50);
    expect(b.getState()).toBe("unlocked");
    expect(await b.get("github")).toBe("ghp_token");
    await a.reset();
    await Bun.sleep(50);
    expect(b.getState()).toBe("empty");
  });

  test("another passphrase for the same key leaves the other tabs open", async () => {
    const [a, b] = [make(), make()];
    await a.load();
    await a.create(PASS);
    await b.load();
    await b.unlock(PASS);
    await a.changePassphrase(PASS, "another long passphrase");
    await b.set("k", "value");
    expect(b.getState()).toBe("unlocked");
    expect(await a.get("k")).toBe("value");
  });

  test("a header of another version is not opened", async () => {
    const v = make();
    await v.load();
    await v.create(PASS);
    const header = ((await raw("meta")).get("vault") as Uint8Array).slice();
    header[0] = 2;
    await rawPut("meta", "vault", header);
    const w = make();
    expect(await w.load()).toBe("locked");
    expect(await code(w.unlock(PASS))).toBe("unsupported");
    await w.reset();
    expect(w.getState()).toBe("empty");
  });

  test("auto-lock after idle time", async () => {
    const v = make(20);
    await v.load();
    await v.create(PASS);
    await Bun.sleep(60);
    expect(v.getState()).toBe("locked");
  });

  test("an idle time given as a function is asked on every use: none, no auto-lock", async () => {
    let idle: number | undefined;
    const v = createVault({ dbName: name, kdfCosts: CHEAP, autoLockMs: () => idle });
    await v.load();
    await v.create(PASS);
    await Bun.sleep(40);
    expect(v.getState()).toBe("unlocked");
    idle = 20;
    v.touch();
    await Bun.sleep(60);
    expect(v.getState()).toBe("locked");
  });
});

test("the store of the previous format (llm-connect's vault) is dropped on upgrade", async () => {
  await new Promise<void>((resolve) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("meta").put({ format: "llm-connect-vault/1" }, "vault");
      r.result.createObjectStore("secrets");
    };
    r.onsuccess = () => {
      r.result.close();
      resolve();
    };
  });
  expect(await make().load()).toBe("empty");
});
