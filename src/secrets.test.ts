// A browser whose mode says "passphrase" while no vault is stored (a switch cut
// short, storage cleared or not kept): amphi starts a vault on the device
// instead of waiting for an unlock that never comes. A vault that exists, even
// one that cannot be read, is never touched.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { KeyVaultError } from "llm-connect";
import { createVault } from "./vault.ts";

const CHEAP = { m: 1024, t: 1, p: 1 };
const local = new Map<string, string>();
const original = globalThis.localStorage;
let n = 0;
let name = "";
const make = () => createVault({ dbName: name, kdfCosts: CHEAP });

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  name = `secrets-${n++}`;
  local.clear();
  local.set("amphi-vault-mode", "passphrase");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => void local.set(k, String(v)), removeItem: (k: string) => void local.delete(k) },
  });
});
afterEach(() => {
  Object.defineProperty(globalThis, "localStorage", { value: original, configurable: true, writable: true });
});

/** Every record of a store, as IndexedDB holds it. */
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
      tx.oncomplete = () => (r.result.close(), resolve(out));
    };
  });
}

describe("passphrase mode", () => {
  test("without any vault: a vault on the device, keys can be saved, and a passphrase can be set again", async () => {
    const { prepareVault, vaultMode } = await import("./secrets.ts");
    const v = make();
    await prepareVault(v);
    expect(v.getState()).toBe("unlocked");
    expect(v.hasPassphrase()).toBe(false);
    expect(vaultMode()).toBe("device");
    await v.set("anthropic", "sk-ant-again");
    expect(await v.get("anthropic")).toBe("sk-ant-again");
    // Opens again on the next visit, without a prompt.
    const next = make();
    await prepareVault(next);
    expect(await next.get("anthropic")).toBe("sk-ant-again");
    // Settings can protect it with a passphrase again.
    await next.reset();
    await next.create("a new passphrase", { rememberOnDevice: false });
    expect(next.hasPassphrase()).toBe(true);
  });

  test("a vault behind a passphrase stays locked and untouched", async () => {
    const { prepareVault, vaultMode } = await import("./secrets.ts");
    const first = make();
    await first.load();
    await first.create("the passphrase", { rememberOnDevice: false });
    await first.set("anthropic", "sk-ant-kept");
    const before = [await raw("meta"), await raw("secrets")];
    const v = make();
    await prepareVault(v);
    expect(v.getState()).toBe("locked");
    expect(vaultMode()).toBe("passphrase");
    expect([await raw("meta"), await raw("secrets")]).toEqual(before);
    await v.unlock("the passphrase");
    expect(await v.get("anthropic")).toBe("sk-ant-kept");
  });

  test("a vault that cannot be read is never replaced", async () => {
    const { prepareVault, vaultMode } = await import("./secrets.ts");
    const first = make();
    await first.load();
    await first.create("the passphrase", { rememberOnDevice: false });
    await first.set("anthropic", "sk-ant-kept");
    // A header of a version this amphi does not know.
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.open(name);
      r.onerror = () => reject(r.error);
      r.onsuccess = () => {
        const tx = r.result.transaction("meta", "readwrite");
        tx.objectStore("meta").put(Uint8Array.of(9, 1, 2, 3), "vault");
        tx.oncomplete = () => (r.result.close(), resolve());
      };
    });
    const before = [await raw("meta"), await raw("secrets")];
    const v = make();
    await prepareVault(v);
    expect(v.getState()).toBe("locked");
    expect(vaultMode()).toBe("passphrase");
    expect([await raw("meta"), await raw("secrets")]).toEqual(before);
    let code = "";
    await v.set("anthropic", "sk-ant-new").catch((e) => (code = (e as KeyVaultError).code));
    expect(code).toBe("locked");
  });

  test("a switch that fails half-way keeps every key", async () => {
    const { getSecret, removePassphrase, setSecret, vault, vaultMode } = await import("./secrets.ts");
    await vault.reset();
    await vault.createOnDevice();
    await setSecret("anthropic", "sk-ant-kept");
    await setSecret("github-token", "github_pat_kept");
    local.set("amphi-vault-mode", "device");
    const put = IDBObjectStore.prototype.put;
    let written = 0;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...a: Parameters<typeof put>) {
      if (this.name === "secrets" && ++written === 2) throw new DOMException("full", "QuotaExceededError");
      return put.apply(this, a);
    };
    let failed: boolean;
    try {
      failed = await removePassphrase().then(
        () => false,
        () => true,
      );
    } finally {
      IDBObjectStore.prototype.put = put;
    }
    expect(failed).toBe(true);
    expect(vaultMode()).toBe("device");
    expect(await getSecret("anthropic")).toBe("sk-ant-kept");
    expect(await getSecret("github-token")).toBe("github_pat_kept");
    // And on the next visit.
    const next = createVault({ dbName: "amphi-vault", kdfCosts: CHEAP });
    await next.load();
    expect(await next.get("anthropic")).toBe("sk-ant-kept");
    expect(await next.get("github-token")).toBe("github_pat_kept");
  });

  test("the app's vault: saving a key works, and a vault on the device never locks itself", async () => {
    const { getSecret, resetVault, setSecret, vault, vaultMode } = await import("./secrets.ts");
    // The module loads its vault once: the tests before this one already did.
    await resetVault();
    expect(vault.getState()).toBe("unlocked");
    expect(vaultMode()).toBe("device");
    await setSecret("github-token", "github_pat_again");
    expect(await getSecret("github-token")).toBe("github_pat_again");
    // Its idle time is asked of the vault itself: none without a passphrase.
    const timers: number[] = [];
    const set = globalThis.setTimeout;
    globalThis.setTimeout = ((f: () => void, ms?: number) => (timers.push(ms ?? 0), set(f, ms))) as typeof setTimeout;
    try {
      vault.touch();
    } finally {
      globalThis.setTimeout = set;
    }
    expect(timers).toEqual([]);
  });

  test("the app's vault: storage erased while the app is open leaves no key, and the next one is kept", async () => {
    const { getSecret, resetVault, setSecret, vault } = await import("./secrets.ts");
    await resetVault();
    await setSecret("anthropic", "sk-ant-before");
    globalThis.indexedDB = new IDBFactory();
    expect(await getSecret("anthropic")).toBeNull();
    globalThis.indexedDB = new IDBFactory();
    await setSecret("anthropic", "sk-ant-after");
    expect(vault.getState()).toBe("unlocked");
    expect(await getSecret("anthropic")).toBe("sk-ant-after");
    // And on the next visit.
    const next = createVault({ dbName: "amphi-vault", kdfCosts: CHEAP });
    await next.load();
    expect(await next.get("anthropic")).toBe("sk-ant-after");
  });
});
