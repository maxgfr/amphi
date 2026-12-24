// When sync runs and what it says. Light on purpose (the shell imports it for
// its status icon): the engine, GitHub client and crypto load on first sync.
//
// Automatic sync, when on: at start, ~30 s after the last change, when the
// page is hidden (the user leaves), when the network comes back, and after a
// rate limit's wait. One sync at a time across tabs (Web Locks). The settings
// are read again at each sync, and other tabs told when they change: what was
// turned off or disconnected in one tab stops in all of them.

import { useSyncExternalStore } from "react";
import { getMeta, onChange, purgeTrash, setMeta, stripDeleted } from "../data/db.ts";
import { getSecret } from "../secrets.ts";
import type { Mode, SyncResult } from "./engine.ts";
import type { SyncErrorKind } from "./github.ts";

export interface SyncConfig {
  owner: string;
  repo: string;
  /** "" for the repository's default branch. */
  branch: string;
  folder: string;
  /** The mode at connection. The repository's amphi.json decides, but never lowers "encrypted" to "plain". */
  mode: Mode;
  media: boolean;
  auto: boolean;
  /** The student agreed to sync with a repository anyone can read. */
  publicOk?: boolean;
}

export const TOKEN_SECRET = "github-token";
export const PASSPHRASE_SECRET = "sync-passphrase";
const CONFIG_KEY = "sync-config";
const LAST_KEY = "sync-last";
export const DEBOUNCE_MS = 30_000;

interface Last {
  at?: number;
  mode?: Mode;
  skipped?: { id: string; size: number }[];
  /** Files of the repository the last sync could not read. */
  problems?: string[];
  error?: { kind: SyncErrorKind | "other"; message: string; retryAfterMs?: number; at: number };
}

export interface SyncStatus extends Last {
  loaded: boolean;
  config: SyncConfig | null;
  running: boolean;
  /** Records changed here since the last sync. */
  pending: number;
}

let status: SyncStatus = { loaded: false, config: null, running: false, pending: 0 };
const listeners = new Set<() => void>();
function set(patch: Partial<SyncStatus>) {
  status = { ...status, ...patch };
  for (const fn of listeners) fn();
}

export function useSyncStatus(): SyncStatus {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => status,
    () => status,
  );
}

export const stateKeyOf = (c: Pick<SyncConfig, "owner" | "repo" | "branch" | "folder">) => `sync-state:${c.owner.toLowerCase()}/${c.repo.toLowerCase()}#${c.branch}:${c.folder}`;

async function refreshPending() {
  const c = status.config;
  if (!c) return set({ pending: 0 });
  const [{ pendingChanges }, { dbStore }] = await Promise.all([import("./engine.ts"), import("./store.ts")]);
  set({ pending: await pendingChanges(dbStore, stateKeyOf(c)) });
}

let loading: Promise<void> | null = null;
export function loadSync(): Promise<void> {
  loading ??= (async () => {
    const config = (await getMeta<SyncConfig>(CONFIG_KEY)) ?? null;
    const last = (await getMeta<Last>(LAST_KEY)) ?? {};
    set({ loaded: true, config, ...last });
    await refreshPending();
  })();
  return loading;
}

const EMPTY: Record<keyof Last, undefined> = { at: undefined, mode: undefined, skipped: undefined, problems: undefined, error: undefined };

// Settings changed in another tab.
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("amphi-sync");
channel?.addEventListener("message", () => {
  if (!status.loaded) return;
  void (async () => {
    const config = (await getMeta<SyncConfig>(CONFIG_KEY)) ?? null;
    const last = (await getMeta<Last>(LAST_KEY)) ?? {};
    set({ config, ...EMPTY, ...last });
    if (!config?.auto) cancelTimers();
    await refreshPending();
  })().catch(() => {});
});

export async function saveConfig(config: SyncConfig | null): Promise<void> {
  await setMeta(CONFIG_KEY, config);
  if (!config) await setMeta(LAST_KEY, {});
  channel?.postMessage("config");
  if (!config?.auto) cancelTimers();
  set({ config, ...(config ? {} : EMPTY) });
  await refreshPending();
}

/** Disconnected, or connected elsewhere, while a sync ran. */
class Disconnected extends Error {}

let running: Promise<SyncResult | null> | null = null;
let applying = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let changeTimer: ReturnType<typeof setTimeout> | null = null;

function later(ms: number) {
  if (changeTimer) clearTimeout(changeTimer);
  changeTimer = setTimeout(() => void autoSync(), ms);
}
function cancelTimers() {
  for (const timer of [changeTimer, retryTimer]) if (timer) clearTimeout(timer);
}

async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks ? locks.request("amphi-sync", fn) : fn();
}

async function runOnce(auto: boolean): Promise<SyncResult | null> {
  if (!status.config) return null;
  set({ running: true });
  try {
    const result = await withLock(async () => {
      // As stored, not as this tab knows them: another tab may have turned sync off or disconnected.
      const c = (await getMeta<SyncConfig>(CONFIG_KEY)) ?? null;
      if (JSON.stringify(c) !== JSON.stringify(status.config)) set({ config: c });
      if (!c || (auto && !c.auto)) return null;
      let token: string | null;
      let passphrase: string | null;
      try {
        token = await getSecret(TOKEN_SECRET);
        passphrase = await getSecret(PASSPHRASE_SECRET);
      } catch {
        const { SyncError } = await import("./github.ts");
        throw new SyncError("locked", "The key vault is locked");
      }
      const [{ sync }, { github, SyncError }, { dbStore }] = await Promise.all([import("./engine.ts"), import("./github.ts"), import("./store.ts")]);
      if (!token) throw new SyncError("auth", "No GitHub token on this device");
      const gh = github({ owner: c.owner, repo: c.repo, branch: c.branch, folder: c.folder, token });
      const commit: typeof gh.commit = async (...change) => {
        const now = await getMeta<SyncConfig>(CONFIG_KEY);
        if (!now || stateKeyOf(now) !== stateKeyOf(c)) throw new Disconnected();
        return gh.commit(...change);
      };
      applying = true;
      try {
        return await sync({
          gh: { ...gh, commit },
          store: dbStore,
          stateKey: stateKeyOf(c),
          mode: c.mode,
          passphrase: passphrase ?? undefined,
          publicOk: c.publicOk,
          media: c.media,
        });
      } catch (e) {
        if (e instanceof Disconnected) return null;
        throw e;
      } finally {
        applying = false;
      }
    });
    if (!result) return null;
    const last: Last = { at: Date.now(), mode: result.mode, skipped: result.skipped, problems: result.problems };
    await setMeta(LAST_KEY, last);
    set({ ...last, error: undefined });
    // Only now: a restore made on another device has arrived and is not purged under it. It may be in what could not be read.
    if (!result.problems.length) await purgeTrash().catch(() => {});
    // Edits made during the sync go with the next one.
    await refreshPending().catch(() => {});
    if (status.config?.auto && status.pending > result.held) later(DEBOUNCE_MS);
    return result;
  } catch (e) {
    const err = e as { name?: string; kind?: SyncErrorKind; message?: string; retryAfterMs?: number };
    const error: Last["error"] = { kind: err.name === "SyncError" && err.kind ? err.kind : "other", message: String(err.message ?? e), retryAfterMs: err.retryAfterMs, at: Date.now() };
    await setMeta(LAST_KEY, { at: status.at, mode: status.mode, skipped: status.skipped, problems: status.problems, error } satisfies Last);
    set({ error });
    if (status.config?.auto && (error.kind === "rate-limited" || error.kind === "network")) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => void autoSync(), Math.min(Math.max(error.retryAfterMs ?? 60_000, 5_000), 3_600_000));
    }
    return null;
  } finally {
    set({ running: false });
    await refreshPending().catch(() => {});
  }
}

function run(auto: boolean): Promise<SyncResult | null> {
  const p = (running ?? Promise.resolve(null)).catch(() => null).then(() => runOnce(auto));
  running = p;
  void p.finally(() => {
    if (running === p) running = null;
  });
  return p;
}
/** Syncs now, as asked by the student; while a sync runs, waits for it and runs once more. */
export const syncNow = () => run(false);
/** The same when amphi starts it by itself: only while automatic sync is on. */
const autoSync = () => run(true);

let started = false;
/** Called once by the shell. */
export function startAutoSync(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  const auto = () => Boolean(status.config?.auto);
  void loadSync().then(() => {
    if (auto()) void autoSync();
    // Without sync the trash is emptied of what is old at start; with it, after each round.
    if (!status.config) void purgeTrash().catch(() => {});
    else void stripDeleted().catch(() => {});
  });
  onChange(() => {
    if (applying) return;
    void refreshPending().catch(() => {});
    if (auto()) later(DEBOUNCE_MS);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && auto() && status.pending > 0) void autoSync();
  });
  window.addEventListener("online", () => {
    if (auto()) void autoSync();
  });
}
