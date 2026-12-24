// IndexedDB through idb: one store per table, a blob store keyed by content
// hash, and change notifications (this tab and the others) so screens re-read
// what they show.

import { type DBSchema, type IDBPDatabase, openDB } from "idb";
import type { Base, BlobRecord, Id, Table, Tables } from "./schema.ts";
import { blobRefs, TABLES, tombstone, TRASH_DAYS } from "./schema.ts";

const NAME = "amphi";
const VERSION = 1;

interface AmphiDB extends DBSchema {
  courses: { key: string; value: Tables["courses"] };
  lessons: { key: string; value: Tables["lessons"]; indexes: { courseId: string } };
  sources: { key: string; value: Tables["sources"]; indexes: { courseId: string; lessonId: string } };
  chats: { key: string; value: Tables["chats"]; indexes: { courseId: string; lessonId: string } };
  artifacts: { key: string; value: Tables["artifacts"]; indexes: { courseId: string; lessonId: string } };
  concepts: { key: string; value: Tables["concepts"]; indexes: { courseId: string } };
  events: { key: string; value: Tables["events"]; indexes: { courseId: string } };
  blobs: { key: string; value: BlobRecord };
  meta: { key: string; value: unknown };
}

let opened: Promise<IDBPDatabase<AmphiDB>> | null = null;

// Whether the browser refuses what is kept here (storage blocked, a damaged or
// newer database): without it, a screen that reads waits for ever.
let refused = false;
const watchers = new Set<() => void>();

export const storageRefused = () => refused;

export function onStorageRefused(fn: () => void): () => void {
  watchers.add(fn);
  return () => watchers.delete(fn);
}

function setRefused(v: boolean) {
  if (refused === v) return;
  refused = v;
  for (const fn of watchers) fn();
}

/** A read that failed: said on every screen when the storage is what failed. */
export function readFailed(e: unknown) {
  if (typeof DOMException !== "undefined" && e instanceof DOMException) setRefused(true);
}

export function db(): Promise<IDBPDatabase<AmphiDB>> {
  if (opened) return opened;
  // A connection that failed to open or that is gone is forgotten: the next read or write opens another.
  const forget = () => {
    if (opened === p) opened = null;
  };
  // Some browsers throw at once rather than fail the opening.
  const open = async () => openDB<AmphiDB>(NAME, VERSION, {
    upgrade(d) {
      d.createObjectStore("courses", { keyPath: "id" });
      d.createObjectStore("lessons", { keyPath: "id" }).createIndex("courseId", "courseId");
      for (const name of ["sources", "chats", "artifacts"] as const) {
        const s = d.createObjectStore(name, { keyPath: "id" });
        s.createIndex("courseId", "courseId");
        s.createIndex("lessonId", "lessonId");
      }
      d.createObjectStore("concepts", { keyPath: "id" }).createIndex("courseId", "courseId");
      d.createObjectStore("events", { keyPath: "id" }).createIndex("courseId", "courseId");
      d.createObjectStore("blobs", { keyPath: "id" });
      d.createObjectStore("meta");
    },
    blocking() {
      // A newer version opened in another tab: let it upgrade.
      void p.then((x) => x.close());
      forget();
    },
    // The browser closed it: iOS does so to a page left in the background.
    terminated: forget,
  });
  const p: Promise<IDBPDatabase<AmphiDB>> = open();
  p.then(
    () => setRefused(false),
    () => {
      forget();
      setRefused(true);
    },
  );
  opened = p;
  return p;
}

/** For tests: forget the open connection (fake-indexeddb is reset between files). */
export function resetDbForTests() {
  opened = null;
}

// Change notifications. `changes` counts per table so hooks can tell what moved.
type Listener = (table: Table | "blobs") => void;
const listeners = new Set<Listener>();
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("amphi-db");
channel?.addEventListener("message", (e: MessageEvent<Table | "blobs">) => {
  for (const fn of listeners) fn(e.data);
});

export function onChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function changed(table: Table | "blobs") {
  for (const fn of listeners) fn(table);
  channel?.postMessage(table);
}

export const newId = (): Id => crypto.randomUUID();

/** A new record's base fields. */
export function fresh(now = Date.now()): Base {
  return { id: newId(), createdAt: now, updatedAt: now };
}

const live = (r: Base) => !r.deletedAt && !r.trashedAt;

export async function get<T extends Table>(table: T, id: Id): Promise<Tables[T] | undefined> {
  const r = await peek(table, id);
  return r && !r.trashedAt ? r : undefined;
}

/** A record, even in the trash (restoring it, a job finishing on it). */
export async function peek<T extends Table>(table: T, id: Id): Promise<Tables[T] | undefined> {
  const r = (await (await db()).get(table, id)) as Tables[T] | undefined;
  return r && !r.deletedAt ? r : undefined;
}

/** A record as stored, a tombstone included (sync, import). */
export async function getRaw<T extends Table>(table: T, id: Id): Promise<Tables[T] | undefined> {
  return (await (await db()).get(table, id)) as Tables[T] | undefined;
}

type Index = "courseId" | "lessonId";

/** Records of a table, optionally through an index; tombstones never, the trash only when asked. */
async function read<T extends Table>(table: T, index: Index | undefined, value: Id | undefined, trashed: boolean): Promise<Tables[T][]> {
  const d = await db();
  const rows = (index && value !== undefined ? await d.getAllFromIndex(table as "sources", index as "courseId", value) : await d.getAll(table)) as Tables[T][];
  return rows.filter((r) => (trashed ? !r.deletedAt : live(r)));
}

/** Live records of a table, optionally through an index. */
export function list<T extends Table>(table: T, index?: Index, value?: Id): Promise<Tables[T][]> {
  return read(table, index, value, false);
}

/** Every record, tombstones included (sync, export). */
export async function listAll<T extends Table>(table: T): Promise<Tables[T][]> {
  return (await (await db()).getAll(table)) as Tables[T][];
}

const stamped = <R extends Base>(r: R): R => ({ ...r, updatedAt: Math.max(Date.now(), r.updatedAt + 1) });

/** Write a record, stamping `updatedAt`. */
export async function put<T extends Table>(table: T, record: Tables[T]): Promise<Tables[T]> {
  const r = stamped(record);
  await (await db()).put(table, r as never);
  changed(table);
  return r;
}

/** Read a record and write what `edit` makes of it in one transaction: of two changes at once, neither undoes the other. */
async function change<T extends Table>(table: T, id: Id, edit: (cur: Tables[T]) => Tables[T] | undefined): Promise<Tables[T] | undefined> {
  const tx = (await db()).transaction(table as "courses", "readwrite");
  const cur = (await tx.store.get(id)) as unknown as Tables[T] | undefined;
  const next = cur && edit(cur);
  await Promise.all([next && tx.store.put(next as never), tx.done]);
  if (next) changed(table);
  return next;
}

/** Change some fields of a record. */
export function update<T extends Table>(table: T, id: Id, patch: Partial<Tables[T]>): Promise<Tables[T] | undefined> {
  return change(table, id, (cur) => (live(cur) ? stamped({ ...cur, ...patch }) : undefined));
}

/** Write a record as it came from elsewhere (sync, import), keeping its times. */
export async function putRaw<T extends Table>(table: T, record: Tables[T]): Promise<void> {
  await (await db()).put(table, record as never);
  changed(table);
}

/** Delete as a tombstone, so the deletion syncs; what the record held is gone. */
export async function remove(table: Table, id: Id): Promise<void> {
  await change(table, id, (cur) => (cur.deletedAt ? undefined : (stamped(tombstone({ ...cur, deletedAt: Date.now() })) as never)));
}

/** Delete a course or a topic and everything in it, the trash included. */
export async function removeCourse(courseId: Id): Promise<void> {
  for (const table of TABLES) {
    if (table === "courses") continue;
    for (const r of await read(table, "courseId", courseId, true)) await remove(table, r.id);
  }
  await remove("courses", courseId);
}

/** Delete a lesson and what belongs to it alone, the trash included. */
export async function removeLesson(lessonId: Id): Promise<void> {
  for (const table of LESSON_TABLES) {
    for (const r of await read(table, "lessonId", lessonId, true)) await remove(table, r.id);
  }
  await remove("lessons", lessonId);
}

// The trash. A course or a lesson goes with what is in it: each of those
// records carries the same `trashedAt` and the container's id, so restoring
// brings back exactly that batch, not what had been thrown away before.

const LESSON_TABLES = ["sources", "chats", "artifacts"] as const;
const DAY = 86_400_000;

function batchOf(table: Table): { tables: readonly Table[]; index: Index } | undefined {
  if (table === "courses") return { tables: TABLES.filter((t) => t !== "courses"), index: "courseId" };
  if (table === "lessons") return { tables: LESSON_TABLES, index: "lessonId" };
  return undefined;
}

function untrashed<R extends Base>(r: R): R {
  const copy = { ...r };
  delete copy.trashedAt;
  delete copy.trashedWith;
  return copy;
}

/** Move a record to the trash, with what is in it. False when there was nothing to move. */
export async function trash(table: Table, id: Id, now = Date.now()): Promise<boolean> {
  const cur = await get(table, id);
  if (!cur) return false;
  await put(table, { ...cur, trashedAt: now } as never);
  const batch = batchOf(table);
  if (batch) for (const t of batch.tables) for (const r of await list(t, batch.index, id)) await put(t, { ...r, trashedAt: now, trashedWith: id } as never);
  return true;
}

/** Take a record out of the trash with its batch; the course or lesson it sits in comes back first. */
export async function restore(table: Table, id: Id): Promise<void> {
  const cur = await peek(table, id);
  if (!cur?.trashedAt) return;
  if (cur.trashedWith) return restore((await peek("lessons", cur.trashedWith)) ? "lessons" : "courses", cur.trashedWith);
  const within = cur as Base & { courseId?: Id; lessonId?: Id };
  if (within.lessonId) await restore("lessons", within.lessonId);
  if (within.courseId && table !== "courses") await restore("courses", within.courseId);
  await put(table, untrashed(cur) as never);
  const batch = batchOf(table);
  if (!batch) return;
  for (const t of batch.tables) {
    for (const r of await read(t, batch.index, id, true)) if (r.trashedWith === id && r.trashedAt === cur.trashedAt) await put(t, untrashed(r) as never);
  }
}

export interface TrashEntry {
  table: Table;
  record: Tables[Table];
  /** Records that went with it. */
  items: number;
  /** When it is deleted for good. */
  purgeAt: number;
}

/** What the trash holds, newest first: the records thrown away, each with its batch counted. */
export async function listTrash(): Promise<TrashEntry[]> {
  const entries: TrashEntry[] = [];
  const items = new Map<Id, number>();
  for (const table of TABLES) {
    for (const r of await read(table, undefined, undefined, true)) {
      if (!r.trashedAt) continue;
      if (r.trashedWith) items.set(r.trashedWith, (items.get(r.trashedWith) ?? 0) + 1);
      else entries.push({ table, record: r, items: 0, purgeAt: r.trashedAt + TRASH_DAYS * DAY });
    }
  }
  for (const e of entries) e.items = items.get(e.record.id) ?? 0;
  return entries.sort((a, b) => b.record.trashedAt! - a.record.trashedAt!);
}

/** Delete for good something in the trash, with its batch. */
export async function purge(table: Table, id: Id): Promise<void> {
  if (!(await peek(table, id))?.trashedAt) return;
  if (table === "courses") return removeCourse(id);
  if (table === "lessons") return removeLesson(id);
  await remove(table, id);
}

/** Delete for good what has been in the trash for TRASH_DAYS, and what went with a container already gone. */
export async function purgeTrash(now = Date.now()): Promise<void> {
  for (const e of await listTrash()) if (e.purgeAt <= now) await purge(e.table, e.record.id);
  for (const table of TABLES) {
    for (const r of await read(table, undefined, undefined, true)) {
      if (r.trashedWith && !(await peek("courses", r.trashedWith)) && !(await peek("lessons", r.trashedWith))) await remove(table, r.id);
    }
  }
  await stripDeleted();
  await freeBlobs(now);
}

/**
 * Reduce the records earlier versions deleted with their text left in them. Their times stay: nothing
 * more to sync, as the text never left the device with a deletion.
 */
export async function stripDeleted(): Promise<void> {
  const tx = (await db()).transaction([...TABLES], "readwrite");
  for (const table of TABLES) {
    const store = tx.objectStore(table);
    for (const r of await store.getAll()) if (r.deletedAt && Object.keys(r).length > 4) await store.put(tombstone(r) as never);
  }
  await tx.done;
}

export async function emptyTrash(): Promise<void> {
  for (const e of await listTrash()) await purge(e.table, e.record.id);
  await freeBlobs();
}

/** Delete the files no record points to any more, trash included; one stored in the last day may belong to something being made. */
async function freeBlobs(now = Date.now()): Promise<void> {
  const stores: (Table | "blobs")[] = [...TABLES, "blobs"];
  const tx = (await db()).transaction(stores, "readwrite");
  const refs = new Set<Id>();
  for (const table of TABLES) for (const r of await tx.objectStore(table).getAll()) if (!r.deletedAt) blobRefs(r, refs);
  const blobs = tx.objectStore("blobs");
  let freed = false;
  for (const id of await blobs.getAllKeys()) {
    if (refs.has(id) || ((await blobs.get(id))?.createdAt ?? 0) > now - DAY) continue;
    await blobs.delete(id);
    freed = true;
  }
  await tx.done;
  if (freed) changed("blobs");
}

// A content address (deduplication, `blobs/<sha256>` in sync, Cursus's file
// ids), not a security check: WebCrypto hashes it without copying a lecture
// video of several hundred MB into WebAssembly memory, which never shrinks.
async function sha256(data: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await data.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Keep a file; the same bytes are stored once. Returns its id. */
export async function putBlob(data: Blob, mime = data.type || "application/octet-stream"): Promise<Id> {
  const id = await sha256(data);
  const d = await db();
  // An old file is written again: it may have been about to go, with nothing pointing to it (freeBlobs).
  if (((await d.get("blobs", id))?.createdAt ?? 0) < Date.now() - DAY / 2) {
    await d.put("blobs", { id, mime, size: data.size, data, createdAt: Date.now() });
    changed("blobs");
  }
  return id;
}

export async function getBlob(id: Id): Promise<BlobRecord | undefined> {
  return (await db()).get("blobs", id);
}

export async function listBlobIds(): Promise<Id[]> {
  return (await db()).getAllKeys("blobs");
}

export async function getMeta<V>(key: string): Promise<V | undefined> {
  return (await (await db()).get("meta", key)) as V | undefined;
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  await (await db()).put("meta", value, key);
}

export async function deleteMeta(key: string): Promise<void> {
  await (await db()).delete("meta", key);
}

/** Ask the browser not to evict our data under storage pressure. */
export async function persist(): Promise<boolean> {
  try {
    return (await navigator.storage?.persisted?.()) || ((await navigator.storage?.persist?.()) ?? false);
  } catch {
    return false;
  }
}
