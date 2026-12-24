import { afterAll, expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { fresh, getMeta, peek, put, putRaw, resetDbForTests, setMeta } from "../data/db.ts";
import { setSecret } from "../secrets.ts";
import { FakeGitHub } from "./fake-github.ts";
import { saveConfig, startAutoSync, type SyncConfig, syncNow, TOKEN_SECRET } from "./run.ts";

// Just enough of a page for automatic sync to start.
const globals = globalThis as unknown as Record<string, unknown>;
const before = { fetch: globals.fetch, window: globals.window, document: globals.document };
afterAll(() => {
  for (const [k, v] of Object.entries(before)) {
    if (v === undefined) delete globals[k];
    else globals[k] = v;
  }
});

const note = (courseId: string, text: string) => put("sources", { ...fresh(), courseId, kind: "text", title: "Notes", text, status: "ready" });

test("automatic sync turned off, or the repository disconnected, in another tab sends nothing more from this one", async () => {
  globalThis.indexedDB = new IDBFactory();
  resetDbForTests();
  const fake = new FakeGitHub();
  const sent = () => [...fake.files().values()].map((bytes) => new TextDecoder().decode(bytes)).join("\n");
  const page = new EventTarget();
  Object.assign(globals, { fetch: fake.fetch, window: page, document: Object.assign(new EventTarget(), { visibilityState: "visible" }) });
  /** What brings an automatic sync, and the time it takes. */
  const online = async (done: () => boolean) => {
    page.dispatchEvent(new Event("online"));
    for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(10);
  };
  await setSecret(TOKEN_SECRET, fake.token);
  await saveConfig({ owner: fake.owner, repo: fake.repo, branch: "", folder: "amphi", mode: "plain", media: true, auto: true });
  startAutoSync();
  const c = await put("courses", { ...fresh(), kind: "course", title: "Law" });
  await note(c.id, "sent while it is on");
  await online(() => sent().includes("sent while it is on"));
  expect(sent()).toContain("sent while it is on");

  // Another tab writes the settings; this one still holds those it read at its start.
  const config = (await getMeta<SyncConfig>("sync-config"))!;
  await setMeta("sync-config", { ...config, auto: false });
  await note(c.id, "written once it is off");
  await online(() => sent().includes("written once it is off"));
  expect(sent()).not.toContain("written once it is off");
  // Asked for by the student, it still syncs.
  await syncNow();
  expect(sent()).toContain("written once it is off");

  // A file it cannot read is remembered with the result: Settings and the icon say so.
  fake.commitFiles({ "amphi/courses/later-bbbbbbbb/course.json": '{"id":"bbbbbbbb-2"}' });
  await syncNow();
  expect(await getMeta<Record<string, unknown>>("sync-last")).toMatchObject({ problems: ["courses/later-bbbbbbbb/course.json"] });

  await setMeta("sync-config", null);
  await note(c.id, "written once disconnected");
  expect(await syncNow()).toBeNull();
  expect(sent()).not.toContain("written once disconnected");
});

test("a repository disconnected while a sync is under way gets nothing more", async () => {
  globalThis.indexedDB = new IDBFactory();
  resetDbForTests();
  const fake = new FakeGitHub();
  let disconnected = false;
  globals.fetch = async (url: string, init: RequestInit) => {
    // Another tab disconnects as this one reads the repository.
    if (url.includes("/git/trees/")) {
      disconnected = true;
      await setMeta("sync-config", null);
    }
    return fake.fetch(url, init);
  };
  await setSecret(TOKEN_SECRET, fake.token);
  await saveConfig({ owner: fake.owner, repo: fake.repo, branch: "", folder: "amphi", mode: "plain", media: true, auto: false });
  await note("c", "written before");
  expect(await syncNow()).toBeNull();
  expect(disconnected).toBe(true);
  expect([...fake.files().keys()]).toEqual(["README.md"]);
});

test("the trash waits for a sync that could read everything: what is restored elsewhere is not deleted for good", async () => {
  globalThis.indexedDB = new IDBFactory();
  resetDbForTests();
  const fake = new FakeGitHub();
  globals.fetch = fake.fetch;
  await setSecret(TOKEN_SECRET, fake.token);
  await saveConfig({ owner: fake.owner, repo: fake.repo, branch: "", folder: "amphi", mode: "plain", media: true, auto: false });
  const c = await put("courses", { ...fresh(), kind: "course", title: "Law" });
  expect(await syncNow()).not.toBeNull();
  await putRaw("courses", { ...c, trashedAt: Date.now() - 31 * 86_400_000 });
  // Restored on another device, by a version of amphi this one cannot read.
  const path = [...fake.files().keys()].find((p) => p.endsWith("/course.json"))!;
  const { title: _, ...unknown } = c;
  fake.commitFiles({ [path]: JSON.stringify({ ...unknown, updatedAt: c.updatedAt + 1 }) });
  expect((await syncNow())?.problems).toHaveLength(1);
  expect(await peek("courses", c.id)).toBeDefined();
  // Once it can be read, the restored course is back.
  fake.commitFiles({ [path]: JSON.stringify({ ...c, updatedAt: c.updatedAt + 2 }) });
  await syncNow();
  expect((await peek("courses", c.id))?.trashedAt).toBeUndefined();
});
