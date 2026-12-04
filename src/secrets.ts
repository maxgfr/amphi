// Every secret (AI keys, the GitHub token, the sync passphrase) lives in one
// key vault (src/vault.ts): XChaCha20-Poly1305 under a random vault key, through
// pqbox, never in clear in storage.
//
// Two modes:
// - "device" (default): the vault key is kept in this browser's storage and
//   the vault opens without a prompt. Anyone who can read this browser's
//   storage (a copy of the profile included) can read the secrets too.
// - "passphrase": the vault key is stored only encrypted under a key derived
//   from the user's passphrase (Argon2id), the vault locks itself after 15
//   idle minutes, and a script loaded later cannot read keys while it is locked.
// Switching rewrites the vault: the secrets are read, the vault is reset and
// created again under the new protection with a new key, then the secrets are
// written back.
//
// The mode only says how to create a vault when there is none. Passphrase mode
// without any vault (a switch cut short, storage cleared or not kept) has
// nothing to unlock: it starts a vault on this device, as on a first visit,
// and the passphrase can be set again in Settings. A vault that exists, even
// one that cannot be read, is never replaced here.

import { readLocal, StorageFullError, writeLocal } from "./storage.ts";
import { type AmphiVault, createVault } from "./vault.ts";

export type VaultMode = "device" | "passphrase";
const MODE_KEY = "amphi-vault-mode";
const DB = "amphi-vault";
const AUTO_LOCK_MS = 15 * 60_000;

export function vaultMode(): VaultMode {
  return readLocal(MODE_KEY) === "passphrase" ? "passphrase" : "device";
}

// Only a vault behind a passphrase locks itself: one on the device could not be opened again.
export const vault: AmphiVault = createVault({ dbName: DB, autoLockMs: () => (vault.hasPassphrase() ? AUTO_LOCK_MS : undefined) });

let ready: Promise<void> | null = null;

/** Load `v`; without a vault, create one on this device. Leaves a vault behind a passphrase locked. */
export async function prepareVault(v: AmphiVault): Promise<void> {
  if ((await v.load()) !== "empty") return;
  if (vaultMode() === "passphrase") writeLocal(MODE_KEY, "device");
  await v.createOnDevice();
}

export function loadVault(): Promise<void> {
  ready ??= prepareVault(vault);
  return ready;
}

async function readAll(): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for (const name of await vault.list()) {
    const v = await vault.get(name);
    if (v !== null) out.push([name, v]);
  }
  return out;
}

// The mode is written first: if the storage is full, nothing is touched rather
// than leaving a vault the next visit would open the wrong way.
async function rewrite(secrets: [string, string][], create: () => Promise<void>, mode: VaultMode) {
  const before = vaultMode();
  if (!writeLocal(MODE_KEY, mode)) throw new StorageFullError();
  try {
    await vault.reset();
    await create();
    for (const [name, v] of secrets) await vault.set(name, v);
  } catch (e) {
    writeLocal(MODE_KEY, before);
    throw e;
  }
}

/** Protect every secret with a passphrase from now on. The page reloads to apply the auto-lock. */
export async function protectWithPassphrase(passphrase: string): Promise<void> {
  await loadVault();
  const secrets = await readAll();
  await rewrite(secrets, () => vault.create(passphrase, { rememberOnDevice: false }), "passphrase");
}

/** Back to opening on this device without a prompt (needs the vault unlocked). */
export async function removePassphrase(): Promise<void> {
  const secrets = await readAll();
  await rewrite(secrets, () => vault.createOnDevice(), "device");
}

/** Forgotten passphrase: every secret is deleted and the vault starts again in device mode. */
export async function resetVault(): Promise<void> {
  await vault.reset();
  writeLocal(MODE_KEY, "device");
  await vault.createOnDevice();
}

export const getSecret = async (name: string) => {
  await loadVault();
  return vault.get(name);
};
export const setSecret = async (name: string, value: string) => {
  await loadVault();
  await vault.set(name, value);
};
export const deleteSecret = async (name: string) => {
  await loadVault();
  await vault.delete(name);
};
