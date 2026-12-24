// The same file tree as GitHub (src/sync/files.ts), on this computer: a zip
// to download and import anywhere, and a mirror in a folder through the File
// System Access API (Chromium browsers only). Both are plain, never encrypted:
// they stay on the user's own disk.
//
// What comes back in (a zip, a folder) is untrusted: paths are checked, sizes
// capped before unpacking, every record checked by its schema (files.ts) and
// every file by its hash, then merged by `updatedAt`.

import type { Base, Table } from "../data/schema.ts";
import { TABLES } from "../data/schema.ts";
import { mergeRecords, type LocalStore } from "./engine.ts";
import { blobPath, blobRefs, checkRecord, classify, courseDirFor, decode, encode, encodeRecords, FORMAT, HEADER, type Header, headerSchema, idIn, namedFor, ownerOf, readLines, type RecordsByTable, sameLines, type Snapshot } from "./files.ts";

/** Biggest backup read back, unpacked. */
export const MAX_IMPORT_BYTES = 4 * 1000 * 1000 * 1000;

export interface ImportReport {
  records: number;
  files: number;
  /** Entries left out: unreadable, invalid or with a wrong hash. */
  problems: string[];
}

export class ImportError extends Error {
  override name = "ImportError";
}

async function recordsOf(store: LocalStore): Promise<RecordsByTable> {
  const out: RecordsByTable = {};
  for (const t of TABLES) out[t as Table] = await store.all(t);
  return out;
}

/** Blob ids live and trashed records point to, that this device has. */
async function liveBlobs(store: LocalStore, records: RecordsByTable): Promise<string[]> {
  const refs = new Set<string>();
  for (const t of TABLES) for (const r of records[t] ?? []) if (!r.deletedAt) blobRefs(r, refs);
  const have = new Set(await store.blobIds());
  return [...refs].filter((id) => have.has(id)).sort();
}

/**
 * The titles of live and trashed records whose files this device does not
 * have (a recording made on another one, with files left out of sync): a
 * backup made here would hold their text only.
 */
export async function missingFiles(store: LocalStore): Promise<string[]> {
  const have = new Set(await store.blobIds());
  const titles: string[] = [];
  for (const t of TABLES)
    for (const r of await store.all(t)) if (!r.deletedAt && [...blobRefs(r)].some((id) => !have.has(id))) titles.push(String((r as Base & { title?: unknown }).title ?? r.id));
  return titles.sort((a, b) => a.localeCompare(b));
}

const header = (now: number): Header => ({ format: FORMAT, mode: "plain", created: now });

/** Everything, files included, as one zip. */
export async function exportZip(store: LocalStore): Promise<Blob> {
  const { zipSync } = await import("fflate");
  const records = await recordsOf(store);
  const snapshot: Snapshot = { records, blobs: [] };
  for (const id of await liveBlobs(store, records)) {
    const [info, bytes] = await Promise.all([store.blobInfo(id), store.blobBytes(id)]);
    if (info && bytes) snapshot.blobs.push({ id, mime: info.mime, bytes });
  }
  const files = encode(snapshot, header(store.now()));
  // Media are compressed already: stored as they are.
  const tree = Object.fromEntries([...files].map(([p, b]) => [p, [b, { level: p.startsWith("blobs/") ? 0 : 6 }] as const]));
  return new Blob([zipSync(tree as never) as Uint8Array<ArrayBuffer>], { type: "application/zip" });
}

const safePath = (p: string) => p.length <= 400 && !p.startsWith("/") && !p.includes("\\") && !p.split("/").some((s) => s === ".." || s === ".") && !p.includes("\0");

/** The tree may sit at the zip's root or inside one top folder (a zip made by hand). */
function rooted(files: Map<string, Uint8Array>): Map<string, Uint8Array> {
  if (files.has(HEADER)) return files;
  const top = [...files.keys()].find((p) => p.endsWith(`/${HEADER}`) && p.split("/").length === 2);
  if (!top) throw new ImportError("This is not an amphi backup: amphi.json is missing");
  const prefix = top.slice(0, -HEADER.length);
  return new Map([...files].filter(([p]) => p.startsWith(prefix)).map(([p, b]) => [p.slice(prefix.length), b]));
}

/** An amphi.json, or why it is not one. */
function readHeader(bytes: Uint8Array | undefined): Header | "unreadable" | "not-header" {
  let h: unknown;
  try {
    h = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return "unreadable";
  }
  const parsed = headerSchema.safeParse(h);
  return parsed.success ? parsed.data : "not-header";
}

/** Merges a tree of files into this device. */
export async function importTree(store: LocalStore, raw: Map<string, Uint8Array>): Promise<ImportReport> {
  const files = rooted(raw);
  const h = readHeader(files.get(HEADER));
  if (h === "unreadable") throw new ImportError("amphi.json cannot be read");
  if (h === "not-header") throw new ImportError("amphi.json is not an amphi header");
  if (h.format !== FORMAT) throw new ImportError(`This backup was made by a newer amphi (${h.format})`);
  if (h.mode !== "plain") throw new ImportError("This folder is encrypted: connect it as a GitHub repository instead");
  const decoded = decode(files);
  const problems = [...decoded.problems];
  let n = 0;
  for (const b of decoded.blobs) {
    if ((await store.putBlob(b.bytes, b.mime)) === b.id) n++;
    else problems.push(blobPath(b.id, b.mime));
  }
  const { applied } = await mergeRecords(store, decoded.records);
  return { records: applied, files: n, problems };
}

export async function importZip(store: LocalStore, file: Blob): Promise<ImportReport> {
  if (file.size > MAX_IMPORT_BYTES) throw new ImportError("This file is too large");
  const { unzipSync } = await import("fflate");
  let total = 0;
  let out: Record<string, Uint8Array>;
  try {
    out = unzipSync(new Uint8Array(await file.arrayBuffer()), {
      filter: (f) => {
        if (f.name.endsWith("/")) return false;
        if (!safePath(f.name)) throw new ImportError(`Unsafe path in the zip: ${f.name.slice(0, 80)}`);
        total += f.originalSize;
        if (total > MAX_IMPORT_BYTES) throw new ImportError("This backup is too large once unpacked");
        return true;
      },
    });
  } catch (e) {
    if (e instanceof ImportError) throw e;
    throw new ImportError("This file is not a zip");
  }
  return importTree(store, new Map(Object.entries(out)));
}

// ---- a folder on this computer (Chromium)

type Dir = FileSystemDirectoryHandle & {
  values(): AsyncIterable<FileSystemHandle>;
  queryPermission?(o: { mode: "readwrite" }): Promise<PermissionState>;
  requestPermission?(o: { mode: "readwrite" }): Promise<PermissionState>;
};

export const folderSupported = () => typeof window !== "undefined" && "showDirectoryPicker" in window;

export async function pickFolder(): Promise<FileSystemDirectoryHandle> {
  const pick = (window as unknown as { showDirectoryPicker(o: { mode: "readwrite"; id?: string }): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
  return pick({ mode: "readwrite", id: "amphi" });
}

/** Asks again for access to a folder chosen in an earlier visit (needs a click). */
export async function allowed(dir: FileSystemDirectoryHandle): Promise<boolean> {
  const d = dir as Dir;
  if ((await d.queryPermission?.({ mode: "readwrite" })) === "granted") return true;
  return (await d.requestPermission?.({ mode: "readwrite" })) === "granted";
}

async function walk(dir: Dir, base = "", out = new Map<string, FileSystemFileHandle>()): Promise<Map<string, FileSystemFileHandle>> {
  for await (const h of dir.values()) {
    if (h.name.startsWith(".")) continue;
    if (h.kind === "file") out.set(base + h.name, h as FileSystemFileHandle);
    else await walk(h as Dir, `${base}${h.name}/`, out);
  }
  return out;
}

async function fileAt(root: FileSystemDirectoryHandle, path: string): Promise<FileSystemFileHandle> {
  const segs = path.split("/");
  let d = root;
  for (const s of segs.slice(0, -1)) d = await d.getDirectoryHandle(s, { create: true });
  return d.getFileHandle(segs.at(-1) ?? "", { create: true });
}

async function removeAt(root: FileSystemDirectoryHandle, path: string): Promise<void> {
  const segs = path.split("/");
  const dirs: FileSystemDirectoryHandle[] = [root];
  for (const s of segs.slice(0, -1)) dirs.push(await (dirs.at(-1) as FileSystemDirectoryHandle).getDirectoryHandle(s));
  await (dirs.at(-1) as FileSystemDirectoryHandle).removeEntry(segs.at(-1) ?? "");
  // Folders left empty go too.
  for (let i = segs.length - 2; i >= 0; i--) {
    const d = dirs[i + 1] as Dir;
    for await (const _ of d.values()) return;
    await (dirs[i] as FileSystemDirectoryHandle).removeEntry(segs[i] ?? "");
  }
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The name encodeRecords gave a record file: its folder for course.json, lesson.json and source.json, its own name otherwise. */
function recordName(path: string): string {
  const segs = path.split("/");
  const file = segs.at(-1) ?? "";
  return /^(?:course|lesson|source)\.json$/.test(file) ? (segs.at(-2) ?? "") : file.slice(0, -".json".length);
}

/**
 * The files of the folder this device may remove, decided on the folder as it
 * is, before anything is written. Only files amphi wrote for records this
 * device has, as recent as the folder's copy, and moved, renamed or deleted
 * here since: a record of another device not read yet, a file amphi cannot
 * read or whose name is not the one amphi gives that record, stays.
 */
async function removable(existing: Map<string, FileSystemFileHandle>, want: Map<string, Uint8Array>, left: Set<string>, records: RecordsByTable): Promise<string[]> {
  const mine = new Map<string, Base>();
  for (const t of TABLES) for (const r of records[t] ?? []) mine.set(`${t}/${r.id}`, r);
  const known = (table: Table, v: unknown): Base | null => {
    const r = checkRecord(table, v);
    const m = r && mine.get(`${table}/${r.id}`);
    return r && m && m.updatedAt >= r.updatedAt ? r : null;
  };
  const text = async (p: string) => new TextDecoder("utf-8", { fatal: true }).decode(await (existing.get(p) as FileSystemFileHandle).getFile().then((f) => f.arrayBuffer()));
  const out = new Set<string>();
  const leftovers: string[] = [];
  for (const p of existing.keys()) {
    if (want.has(p)) continue;
    const k = classify(p);
    if (!k || k.kind === "header" || k.kind === "blob") continue;
    if (k.kind === "part" || k.kind === "copy") {
      leftovers.push(p);
      continue;
    }
    try {
      if (k.kind === "record") {
        const r = known(k.table, JSON.parse(await text(p)));
        if (r && namedFor(recordName(p), r.id)) out.add(p);
      } else {
        const lines = (await text(p)).split("\n").filter((l) => l.trim());
        const dir = /^courses\/([^/]+)\//.exec(p)?.[1];
        const ours = (l: string) => {
          const r = known(k.table, JSON.parse(l));
          return !!r && (dir === undefined || courseDirFor(dir, String((r as Base & { courseId?: unknown }).courseId)));
        };
        if (lines.length && lines.every(ours)) out.add(p);
      }
    } catch {
      // Not readable as amphi wrote it: not amphi's to remove.
    }
  }
  // A source's text, pages and transcript, and a readable copy, go with their record: removed, or written again without them.
  // One left as it is (`ahead`) keeps them.
  for (const p of leftovers) {
    const owner = ownerOf(p);
    if (owner && !left.has(owner) && (want.has(owner) || out.has(owner))) out.add(p);
  }
  // Parts first, so an interrupted write never leaves one without its record.
  return [...out].sort((a, b) => Number(classify(a)?.kind === "record") - Number(classify(b)?.kind === "record"));
}

export interface FolderReport {
  written: number;
  removed: number;
  /** Records newer in the folder than here, left as they are there. */
  newer: number;
  /** Files standing for records of this device that cannot be read, left as they are too. */
  unread: string[];
}

/**
 * What the folder holds that this device's files would undo, as another device
 * may have written there since it was last read here: a record newer than
 * here, or one that cannot be read, keeps its files (`left`); in a file of
 * JSON lines, so do the lines of records newer than here, not known here or
 * that cannot be read (put into `files`).
 */
async function ahead(existing: Map<string, FileSystemFileHandle>, files: Map<string, string>, records: RecordsByTable): Promise<{ left: Set<string>; newer: number; unread: string[] }> {
  const mine = new Map<string, number>();
  for (const t of TABLES) for (const r of records[t] ?? []) mine.set(`${t}/${r.id}`, r.updatedAt);
  const newer = new Set<string>();
  const unread = new Set<string>();
  /** The records of those that cannot be read. */
  const theirs = new Set<string>();
  const lines = new Map<string, { all: string[]; kept: string[] }>();
  for (const [p, h] of existing) {
    const k = classify(p);
    if (k?.kind !== "record" && k?.kind !== "lines") continue;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(await (await h.getFile()).arrayBuffer());
    } catch {
      if (files.has(p)) unread.add(p);
      continue;
    }
    // A file of one record is read as one line.
    const all = readLines(k.table, k.kind === "lines" ? text : text.replace(/[\r\n]+/g, " "));
    const kept = all.filter(({ line, record }) => {
      const key = `${k.table}/${record?.id ?? idIn(line) ?? ""}`;
      const at = mine.get(key);
      if (!record) {
        if (at !== undefined) theirs.add(key);
        if (at !== undefined || (k.kind === "record" && files.has(p))) unread.add(p);
        return true;
      }
      if (at !== undefined && record.updatedAt > at) newer.add(key);
      return at === undefined || record.updatedAt > at;
    });
    if (k.kind === "lines") lines.set(p, { all: all.map((l) => l.line), kept: kept.map((l) => l.line) });
  }
  const byId = (a: string, b: string) => {
    const [x, y] = [idIn(a) ?? "", idIn(b) ?? ""];
    return x < y ? -1 : x > y ? 1 : 0;
  };
  const stays = (key: string) => newer.has(key) || theirs.has(key);
  const left = new Set<string>(unread);
  for (const [p, text] of files) {
    const k = classify(p);
    const there = lines.get(p);
    if (k?.kind === "record" && stays(`${k.table}/${idIn(text) ?? ""}`)) left.add(p);
    if (k?.kind !== "lines" || (left.has(p) && !there)) continue;
    const ours = readLines(k.table, text).filter((l) => !stays(`${k.table}/${l.record?.id ?? ""}`));
    const all = [...ours.map((l) => l.line), ...(there?.kept ?? [])];
    if (!all.length || (there && sameLines(all, there.all))) left.add(p);
    else {
      left.delete(p);
      files.set(p, `${all.sort(byId).join("\n")}\n`);
    }
  }
  for (const p of files.keys()) if (left.has(ownerOf(p) ?? "")) left.add(p);
  return { left, newer: newer.size, unread: [...unread] };
}

/**
 * Makes the folder hold this device's data: changed files written, files of
 * records moved, renamed or deleted here removed (`removable`), except where
 * the folder is ahead of this device (`ahead`). A folder whose amphi.json
 * cannot be read, or is of another format, is left untouched.
 */
export async function writeFolder(store: LocalStore, dir: FileSystemDirectoryHandle): Promise<FolderReport> {
  const existing = await walk(dir as Dir);
  const enc = new TextEncoder();
  const want = new Map<string, Uint8Array>();
  const prev = existing.get(HEADER);
  if (prev) {
    const bytes = new Uint8Array(await (await prev.getFile()).arrayBuffer());
    const h = readHeader(bytes);
    if (h === "unreadable") throw new ImportError("The folder's amphi.json cannot be read: nothing was written");
    if (h === "not-header") throw new ImportError("The folder's amphi.json is not an amphi header: nothing was written");
    if (h.format !== FORMAT) throw new ImportError(`The folder holds another amphi format (${h.format}): nothing was written`);
    if (h.mode !== "plain") throw new ImportError("The folder is encrypted: nothing was written. Connect it as a GitHub repository instead");
    want.set(HEADER, bytes);
  } else want.set(HEADER, enc.encode(`${JSON.stringify(header(store.now()), null, 2)}\n`));
  const records = await recordsOf(store);
  const files = encodeRecords(records);
  const { left, newer, unread } = await ahead(existing, files, records);
  for (const [p, text] of files) want.set(p, enc.encode(text));
  const remove = await removable(existing, want, left, records);
  let written = 0;
  let removed = 0;
  const write = async (path: string, bytes: Uint8Array) => {
    const w = await (await fileAt(dir, path)).createWritable();
    await w.write(bytes as Uint8Array<ArrayBuffer>);
    await w.close();
    written++;
  };
  for (const [p, bytes] of want) {
    if (left.has(p)) continue;
    const h = existing.get(p);
    if (h && same(new Uint8Array(await (await h.getFile()).arrayBuffer()), bytes)) continue;
    await write(p, bytes);
  }
  const blobs = new Set<string>();
  for (const id of await liveBlobs(store, records)) {
    const info = await store.blobInfo(id);
    if (!info) continue;
    const p = blobPath(id, info.mime);
    blobs.add(p);
    if (existing.has(p)) continue;
    const bytes = await store.blobBytes(id);
    if (bytes) await write(p, bytes);
  }
  for (const p of remove) {
    await removeAt(dir, p);
    removed++;
  }
  return { written, removed, newer, unread };
}

/** Merges what a folder holds into this device. */
export async function readFolder(store: LocalStore, dir: FileSystemDirectoryHandle): Promise<ImportReport> {
  const files = new Map<string, Uint8Array>();
  let total = 0;
  for (const [p, h] of await walk(dir as Dir)) {
    if (!classify(p)) continue;
    const f = await h.getFile();
    total += f.size;
    if (total > MAX_IMPORT_BYTES) throw new ImportError("This folder is too large");
    files.set(p, new Uint8Array(await f.arrayBuffer()));
  }
  return importTree(store, files);
}
