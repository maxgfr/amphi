import { describe, expect, test } from "bun:test";
import { strToU8, zipSync } from "fflate";
import type { Base, Course, Source } from "../data/schema.ts";
import { fakeFolder } from "./fake-folder.ts";
import { exportZip, ImportError, importZip, readFolder, writeFolder } from "./local.ts";
import { Device } from "./test-device.ts";

const T = 1_700_000_000_000;

async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ImportError);
    return (e as Error).message;
  }
  throw new Error("expected an ImportError");
}

describe("zip", () => {
  test("export → import on another device gives the same records and files; importing again changes nothing", async () => {
    const a = new Device();
    const c = a.edit<Course>("courses", { id: crypto.randomUUID(), createdAt: T, updatedAt: T, kind: "course", title: "Optics" });
    const pdf = await a.putBlob(new Uint8Array([1, 2, 3]), "application/pdf");
    const s = a.edit<Source>("sources", { id: crypto.randomUUID(), createdAt: T, updatedAt: T, courseId: c.id, kind: "pdf", title: "Slides", blobId: pdf, pages: [{ n: 1, text: "Light" }], status: "ready" });
    const zip = await exportZip(a);
    const b = new Device();
    const r = await importZip(b, zip);
    expect(r).toEqual({ records: 2, files: 1, problems: [] });
    expect(b.get("courses", c.id)).toEqual(c);
    expect(b.get("sources", s.id)).toEqual(s);
    expect(b.blobs.get(pdf)?.bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect((await importZip(b, zip)).records).toBe(0);
  });

  test("untrusted zips: not a zip, no amphi.json, unsafe paths, encrypted, bad records and files", async () => {
    const d = new Device();
    const zip = (files: Record<string, string | Uint8Array>) => new Blob([zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === "string" ? strToU8(v) : v]))) as Uint8Array<ArrayBuffer>]);
    const header = JSON.stringify({ format: "amphi/2", mode: "plain", created: T });
    expect(await failure(importZip(d, new Blob(["hello"])))).toBe("This file is not a zip");
    expect(await failure(importZip(d, zip({ "a.txt": "x" })))).toContain("amphi.json is missing");
    expect(await failure(importZip(d, zip({ "amphi.json": header, "../evil/course.json": "{}" })))).toContain("Unsafe path");
    expect(await failure(importZip(d, zip({ "amphi.json": JSON.stringify({ format: "amphi/2", mode: "encrypted", created: T }) })))).toContain("encrypted");
    expect(await failure(importZip(d, zip({ "amphi.json": JSON.stringify({ format: "amphi/9", mode: "plain", created: T }) })))).toContain("newer amphi");
    // Inside one top folder works; a bad record and a file whose hash does not match are left out.
    const r = await importZip(
      d,
      zip({
        "backup/amphi.json": header,
        "backup/courses/x-1/course.json": JSON.stringify({ id: "1", createdAt: T, updatedAt: T, kind: "course", title: "Ok" }),
        "backup/courses/y-2/course.json": JSON.stringify({ id: "2", title: "No times" }),
        [`backup/blobs/${"a".repeat(64)}.pdf`]: new Uint8Array([9]),
      }),
    );
    expect(r.records).toBe(1);
    expect(r.problems.sort()).toEqual([`blobs/${"a".repeat(64)}.pdf`, "courses/y-2/course.json"]);
  });
});

test("what a backup made here would lack is known before it is made", async () => {
  // Alone in needing it: the other tests do not depend on this name.
  const { missingFiles } = await import("./local.ts");
  const d = new Device();
  const c = d.edit<Course>("courses", { id: crypto.randomUUID(), createdAt: T, updatedAt: T, kind: "course", title: "Optics" });
  const here = await d.putBlob(new Uint8Array([1]), "application/pdf");
  const source = (title: string, blobId: string, more: Partial<Source> = {}) => d.edit<Source>("sources", { id: crypto.randomUUID(), createdAt: T, updatedAt: T, courseId: c.id, kind: "recording", title, blobId, status: "ready", ...more });
  source("Slides", here);
  expect(await missingFiles(d)).toEqual([]);
  // Recorded on another device, which syncs without its files.
  source("Lecture 1", "a".repeat(64));
  source("In the trash", "b".repeat(64), { trashedAt: T });
  source("Deleted", "c".repeat(64), { deletedAt: T });
  expect(await missingFiles(d)).toEqual(["In the trash", "Lecture 1"]);
});

describe("folder", () => {
  const plain = JSON.stringify({ format: "amphi/2", mode: "plain", created: T });
  /** Files of another device, not read here yet: a course with a source, its text, and the course's concepts. */
  const elsewhere = {
    "courses/physics-bbbbbbbb/course.json": JSON.stringify({ id: "bbbbbbbb-2", createdAt: T, updatedAt: T, title: "Physics" }),
    "courses/physics-bbbbbbbb/sources/notes-cccccccc/source.json": JSON.stringify({ id: "cccccccc-3", createdAt: T, updatedAt: T, courseId: "bbbbbbbb-2", title: "Notes", kind: "text", status: "ready" }),
    "courses/physics-bbbbbbbb/sources/notes-cccccccc/text.md": "Waves",
    "courses/physics-bbbbbbbb/concepts.jsonl": `${JSON.stringify({ id: "k1", createdAt: T, updatedAt: T, courseId: "bbbbbbbb-2", title: "Waves", summary: "", order: 0, prerequisites: [] })}\n`,
  };
  const course = (d: Device, title: string, id = "aaaaaaaa-1") => d.edit<Course>("courses", { id, createdAt: T, updatedAt: T, title } as Course);

  test("a folder whose amphi.json cannot be read, is not a header, is of another format or encrypted is left untouched", async () => {
    const d = new Device();
    course(d, "Maths");
    const headers: [string, string][] = [
      ["not json{", "cannot be read"],
      [JSON.stringify({ hello: "world" }), "not an amphi header"],
      [JSON.stringify({ format: "amphi/9", mode: "plain", created: T }), "another amphi format (amphi/9)"],
      [JSON.stringify({ format: "amphi/1", mode: "plain", created: T }), "another amphi format (amphi/1)"],
      [JSON.stringify({ format: "amphi/2", mode: "encrypted", created: T }), "encrypted"],
    ];
    for (const [h, why] of headers) {
      const f = fakeFolder({ "amphi.json": h, ...elsewhere });
      const before = f.list();
      const message = await failure(writeFolder(d, f.handle));
      expect(message).toContain(why);
      expect(message).toContain("nothing was written");
      expect(f.list()).toEqual(before);
    }
  });

  test("files of records this device does not have, and files amphi did not name, stay", async () => {
    const d = new Device();
    course(d, "Maths");
    const strangers = {
      "notes.txt": "mine",
      // Named like amphi's files, but not amphi's records.
      "courses/mine/course.json": JSON.stringify({ not: "amphi" }),
      "courses/mine/chats/broken.json": "not json{",
      // This device's course, under a name amphi never gives it.
      "courses/renamed-by-hand/course.json": JSON.stringify({ id: "aaaaaaaa-1", createdAt: T, updatedAt: T, title: "Maths" }),
      // One line of a record this device does not have keeps the whole file.
      "courses/old-aaaaaaaa/concepts.jsonl": `${JSON.stringify({ id: "k9", createdAt: T, updatedAt: T, courseId: "aaaaaaaa-1", title: "Other", summary: "", order: 0, prerequisites: [] })}\n`,
    };
    for (const header of [plain, undefined]) {
      const f = fakeFolder({ ...(header ? { "amphi.json": header } : {}), ...elsewhere, ...strangers });
      const r = await writeFolder(d, f.handle);
      expect(r.removed).toBe(0);
      const after = f.list();
      for (const [p, v] of Object.entries({ ...elsewhere, ...strangers })) expect(after.get(p)).toBe(v);
      expect(after.has("courses/maths-aaaaaaaa/course.json")).toBe(true);
      if (header) expect(after.get("amphi.json")).toBe(header);
      else expect(JSON.parse(after.get("amphi.json") ?? "")).toMatchObject({ format: "amphi/2", mode: "plain" });
      // Reading it back brings in the other device's records.
      const b = new Device();
      await readFolder(b, f.handle);
      expect(b.get<Course>("courses", "bbbbbbbb-2")?.title).toBe("Physics");
      expect(b.get<Source & { text: string }>("sources", "cccccccc-3")?.text).toBe("Waves");
    }
  });

  test("files of records renamed, moved or deleted here go, with their parts; a newer copy written elsewhere stays", async () => {
    const d = new Device();
    course(d, "Maths");
    const s = d.edit<Source>("sources", { id: "dddddddd-4", createdAt: T, updatedAt: T, courseId: "aaaaaaaa-1", kind: "text", title: "Algebra", text: "x + 1", status: "ready" } as Source);
    d.edit<Base & Record<string, unknown>>("concepts", { id: "k2", createdAt: T, updatedAt: T, courseId: "aaaaaaaa-1", title: "Sets", summary: "", order: 0, prerequisites: [] });
    const f = fakeFolder({ "amphi.json": plain, ...elsewhere });
    expect((await writeFolder(d, f.handle)).removed).toBe(0);
    expect(f.list().get("courses/maths-aaaaaaaa/sources/algebra-dddddddd/text.md")).toBe("x + 1");

    // Renamed here: the course's folder moves, everything under the old one goes.
    course(d, "Mathematics");
    // Deleted here: the source goes, its text with it.
    d.edit<Source>("sources", { ...s, deletedAt: Date.now() });
    const r = await writeFolder(d, f.handle);
    const after = f.list();
    expect([...after.keys()].filter((p) => p.startsWith("courses/maths-"))).toEqual([]);
    expect(after.has("courses/mathematics-aaaaaaaa/course.json")).toBe(true);
    expect(after.has("courses/mathematics-aaaaaaaa/concepts.jsonl")).toBe(true);
    expect([...after.keys()].some((p) => p.includes("algebra-dddddddd"))).toBe(false);
    expect(r.removed).toBe(4); // course.json, concepts.jsonl, source.json, text.md
    for (const [p, v] of Object.entries(elsewhere)) expect(after.get(p)).toBe(v);

    // Renamed on another device after this one's last edit: the folder's copy is newer, so it stays.
    const newer = JSON.stringify({ id: "aaaaaaaa-1", createdAt: T, updatedAt: Date.now() + 60_000, title: "Algebra and sets" });
    f.put("courses/algebra-and-sets-aaaaaaaa/course.json", newer);
    expect((await writeFolder(d, f.handle)).removed).toBe(0);
    expect(f.list().get("courses/algebra-and-sets-aaaaaaaa/course.json")).toBe(newer);
  });

  test("a note edited on another device since is not written over by the older text, and reading brings it here", async () => {
    const a = new Device();
    const b = new Device();
    course(a, "Maths");
    const s = a.edit<Source>("sources", { id: "dddddddd-4", createdAt: T, updatedAt: T, courseId: "aaaaaaaa-1", kind: "text", title: "Algebra", text: "x + 1", status: "ready" } as Source);
    const f = fakeFolder();
    await writeFolder(a, f.handle);
    await readFolder(b, f.handle);
    const text = "courses/maths-aaaaaaaa/sources/algebra-dddddddd/text.md";
    b.edit<Source>("sources", { ...s, text: "x + 1, edited on B" });
    expect(await writeFolder(b, f.handle)).toMatchObject({ newer: 0 });
    // A never read the folder again.
    expect(await writeFolder(a, f.handle)).toMatchObject({ written: 0, removed: 0, newer: 1 });
    expect(f.list().get(text)).toBe("x + 1, edited on B");
    // Renamed on B, its files moved: A does not bring the old ones back.
    b.edit<Source>("sources", { ...s, title: "Linear algebra", text: "x + 1, edited on B" });
    await writeFolder(b, f.handle);
    await writeFolder(a, f.handle);
    expect([...f.list().keys()].filter((p) => p.endsWith("/text.md"))).toEqual(["courses/maths-aaaaaaaa/sources/linear-algebra-dddddddd/text.md"]);
    await readFolder(a, f.handle);
    expect(a.get<Source & { text: string }>("sources", s.id)?.text).toBe("x + 1, edited on B");
    expect(await writeFolder(a, f.handle)).toMatchObject({ written: 0, newer: 0 });
  });

  test("a transcript another device made since stays, with its recording", async () => {
    const a = new Device();
    const b = new Device();
    const c = a.edit<Course>("courses", { id: crypto.randomUUID(), createdAt: T, updatedAt: T, kind: "course", title: "Law" });
    const s = a.edit<Source>("sources", { id: crypto.randomUUID(), createdAt: T, updatedAt: T, courseId: c.id, kind: "recording", title: "Lecture", status: "pending" });
    const { handle: dir, list } = fakeFolder();
    await writeFolder(a, dir);
    await readFolder(b, dir);
    b.edit<Source>("sources", { ...s, updatedAt: s.updatedAt + 1, status: "ready", transcript: { segments: [{ start: 0, end: 1, text: "Good morning" }], engine: "Test" } });
    await writeFolder(b, dir);
    const transcripts = () => [...list().keys()].filter((p) => p.includes("/transcript."));
    expect(transcripts()).toHaveLength(2);
    const r = await writeFolder(a, dir);
    expect(r).toMatchObject({ newer: 1, removed: 0 });
    expect(transcripts()).toHaveLength(2);
  });

  test("what another device added to a shared file, or deleted, stays when this one writes", async () => {
    const a = new Device();
    const b = new Device();
    course(a, "Maths");
    const concept = (id: string) => ({ id, createdAt: T, updatedAt: T, courseId: "aaaaaaaa-1", title: id, summary: "", order: 0, prerequisites: [] });
    a.edit("concepts", concept("k1"));
    const gone = a.edit("concepts", concept("k2"));
    const f = fakeFolder();
    await writeFolder(a, f.handle);
    await readFolder(b, f.handle);
    b.edit("concepts", concept("k3"));
    b.edit("concepts", { ...gone, deletedAt: Date.now() });
    await writeFolder(b, f.handle);
    a.edit("concepts", concept("k0"));
    await writeFolder(a, f.handle);
    const ids = (p: string) => (f.list().get(p) ?? "").trim().split("\n").map((l) => (JSON.parse(l) as Base).id);
    expect(ids("courses/maths-aaaaaaaa/concepts.jsonl")).toEqual(["k0", "k1", "k3"]);
    expect(ids("deleted/concepts.jsonl")).toEqual(["k2"]);
    const c = new Device();
    await readFolder(c, f.handle);
    expect(c.live("concepts").map((r) => r.id).sort()).toEqual(["k0", "k1", "k3"]);
  });

  test("a file standing for this device's note that cannot be read is left as it is, with its text", async () => {
    const d = new Device();
    course(d, "Maths");
    const s = d.edit<Source>("sources", { id: "dddddddd-4", createdAt: T, updatedAt: T, courseId: "aaaaaaaa-1", kind: "text", title: "Algebra", text: "x + 1", status: "ready" } as Source);
    const f = fakeFolder();
    await writeFolder(d, f.handle);
    const dir = "courses/maths-aaaaaaaa/sources/algebra-dddddddd";
    // Written by a newer amphi, which keeps the status in another form.
    const newer = JSON.stringify({ ...s, text: undefined, status: { step: 1 } });
    f.put(`${dir}/source.json`, newer);
    f.put(`${dir}/text.md`, "The newer text.");
    expect(await writeFolder(d, f.handle)).toMatchObject({ written: 0, removed: 0, unread: [`${dir}/source.json`] });
    expect(f.list().get(`${dir}/source.json`)).toBe(newer);
    expect(f.list().get(`${dir}/text.md`)).toBe("The newer text.");
  });
});
