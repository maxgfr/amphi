import { beforeEach, expect, test } from "bun:test";
import { forceCloseDatabase, IDBFactory } from "fake-indexeddb";
import { openDB, unwrap } from "idb";
import { db, emptyTrash, fresh, get, list, listAll, listBlobIds, listTrash, purgeTrash, put, putBlob, putRaw, remove, removeCourse, resetDbForTests, restore, trash, update } from "./db.ts";

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetDbForTests();
});

test("records are written, read, updated and deleted as tombstones", async () => {
  const c = await put("courses", { ...fresh(1), kind: "course", title: "Physics" });
  expect(c.updatedAt).toBeGreaterThan(1);
  await update("courses", c.id, { title: "Physics II" });
  expect((await get("courses", c.id))?.title).toBe("Physics II");
  await remove("courses", c.id);
  expect(await get("courses", c.id)).toBeUndefined();
  expect(await list("courses")).toEqual([]);
  const all = await listAll("courses");
  expect(all[0]?.deletedAt).toBeNumber();
});

test("two changes of one record at once are both kept", async () => {
  const c = await put("courses", { ...fresh(), kind: "course", title: "Physics" });
  await Promise.all([update("courses", c.id, { title: "Physics II" }), update("courses", c.id, { language: "fr" })]);
  expect(await get("courses", c.id)).toMatchObject({ title: "Physics II", language: "fr" });
});

test("a database that failed to open is opened again at the next try", async () => {
  // Any failure will do: here, a database of a later version.
  const later = await openDB("amphi", 99);
  later.close();
  expect(await list("courses").catch((e: Error) => e.name)).toBe("VersionError");
  globalThis.indexedDB = new IDBFactory();
  expect(await list("courses")).toEqual([]);
});

test("a connection the browser closed is opened again", async () => {
  await put("courses", { ...fresh(), kind: "course", title: "Physics" });
  forceCloseDatabase(unwrap(await db()) as never);
  await Bun.sleep(5);
  expect((await list("courses")).map((c) => c.title)).toEqual(["Physics"]);
});

test("deleting a course deletes what is in it", async () => {
  const c = await put("courses", { ...fresh(), kind: "course", title: "Law" });
  const l = await put("lessons", { ...fresh(), courseId: c.id, title: "1", order: 1 });
  await put("sources", { ...fresh(), courseId: c.id, lessonId: l.id, kind: "text", title: "n", text: "x", status: "ready" });
  await removeCourse(c.id);
  expect(await list("lessons")).toEqual([]);
  expect(await list("sources")).toEqual([]);
  expect((await listAll("sources")).length).toBe(1);
});

test("the same file is stored once", async () => {
  const a = await putBlob(new Blob(["hello"], { type: "text/plain" }));
  const b = await putBlob(new Blob(["hello"], { type: "text/plain" }));
  expect(a).toBe(b);
  expect(a).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
});

const DAY = 86_400_000;

async function lawCourse() {
  const c = await put("courses", { ...fresh(), kind: "course", title: "Law" });
  const l = await put("lessons", { ...fresh(), courseId: c.id, title: "1", order: 1 });
  const s = await put("sources", { ...fresh(), courseId: c.id, lessonId: l.id, kind: "text", title: "n", text: "x", status: "ready" });
  return { c, l, s };
}

test("a course goes to the trash with what is in it, and comes back the same", async () => {
  const { c, l, s } = await lawCourse();
  expect(await trash("courses", c.id)).toBe(true);
  expect(await get("courses", c.id)).toBeUndefined();
  expect(await list("sources")).toEqual([]);
  expect((await listAll("sources"))[0]).toMatchObject({ trashedWith: c.id });
  expect(await update("lessons", l.id, { title: "2" })).toBeUndefined();
  const [entry, ...others] = await listTrash();
  expect(others).toEqual([]);
  expect(entry).toMatchObject({ table: "courses", items: 2 });
  await restore("sources", s.id);
  expect((await get("courses", c.id))?.title).toBe("Law");
  expect((await get("sources", s.id))?.trashedWith).toBeUndefined();
  expect(await listTrash()).toEqual([]);
});

test("what was thrown away before its course stays in the trash when the course comes back", async () => {
  const { c, l, s } = await lawCourse();
  await trash("lessons", l.id);
  await trash("courses", c.id);
  expect((await listTrash()).map((e) => e.table)).toEqual(["courses", "lessons"]);
  await restore("courses", c.id);
  expect(await get("lessons", l.id)).toBeUndefined();
  await trash("courses", c.id);
  // Restoring the lesson brings back the course it sits in.
  await restore("lessons", l.id);
  expect(await get("courses", c.id)).toBeDefined();
  expect(await get("sources", s.id)).toBeDefined();
});

test("the trash is purged after 30 days, and deleting a course takes its trash with it", async () => {
  const { c, l, s } = await lawCourse();
  await trash("sources", s.id, Date.now() - 31 * DAY);
  const fresher = await put("sources", { ...fresh(), courseId: c.id, kind: "text", title: "m", text: "y", status: "ready" });
  await trash("sources", fresher.id);
  await purgeTrash();
  expect((await listAll("sources")).find((r) => r.id === s.id)?.deletedAt).toBeNumber();
  expect((await listTrash()).map((e) => e.record.id)).toEqual([fresher.id]);
  await removeCourse(c.id);
  expect((await listAll("sources")).every((r) => r.deletedAt)).toBe(true);
  expect((await listAll("lessons")).find((r) => r.id === l.id)?.deletedAt).toBeNumber();
  await emptyTrash();
  expect(await listTrash()).toEqual([]);
});

test("what is deleted for good leaves neither its text nor its file; a file still used stays", async () => {
  const c = await put("courses", { ...fresh(), kind: "course", title: "Law" });
  const [alone, shared, justMade] = [await putBlob(new Blob(["alone"])), await putBlob(new Blob(["shared"])), await putBlob(new Blob(["just made"]))];
  // Stored two days ago, but the last one.
  const d = await db();
  for (const id of [alone, shared]) await d.put("blobs", { ...(await d.get("blobs", id))!, createdAt: Date.now() - 2 * DAY });
  const source = (title: string, blobId: string) => put("sources", { ...fresh(), courseId: c.id, kind: "pdf", title, text: `text of ${title}`, blobId, status: "ready" });
  const gone = await source("gone", alone);
  const also = await source("also gone", shared);
  await source("kept", shared);
  await trash("sources", gone.id);
  await trash("sources", also.id);
  await purgeTrash();
  expect((await listBlobIds()).sort()).toEqual([alone, shared, justMade].sort());
  await emptyTrash();
  expect((await listBlobIds()).sort()).toEqual([shared, justMade].sort());
  expect(JSON.stringify((await listAll("sources")).filter((s) => s.deletedAt))).not.toContain("gone");
});

test("what an earlier version deleted, its text left in the record, is reduced too, and stays deleted", async () => {
  const at = Date.now() - 90 * DAY;
  const old = { id: "s1", createdAt: at, updatedAt: at + 5, deletedAt: at + 5, courseId: "c", kind: "text" as const, title: "Diary", text: "a private thought", status: "ready" as const };
  await putRaw("sources", old);
  const { s } = await lawCourse();
  await purgeTrash();
  const all = await listAll("sources");
  // The same times: there is nothing more to sync.
  expect(all.find((r) => r.id === "s1")).toEqual({ id: "s1", createdAt: at, updatedAt: at + 5, deletedAt: at + 5 } as never);
  expect(all.find((r) => r.id === s.id)).toEqual(s);
});
