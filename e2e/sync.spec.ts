import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import { FakeGitHub } from "../src/sync/fake-github.ts";
import { courseWithNote, siteURL, watch } from "./helpers.ts";

// Two browser contexts are two devices; both talk to one in-memory GitHub,
// answered through page routes, so nothing leaves the machine.
const GITHUB = "https://api.github.com";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, accept, x-github-api-version",
  "access-control-allow-methods": "GET, POST, PATCH, PUT, DELETE",
  "access-control-expose-headers": "*",
};

async function device(ctx: BrowserContext, fake: FakeGitHub) {
  await ctx.route(`${GITHUB}/**`, async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const res = await fake.handle(new Request(req.url(), { method: req.method(), headers: await req.allHeaders(), body: req.method() === "GET" ? undefined : (req.postDataBuffer() as Uint8Array<ArrayBuffer> | null) }));
    return route.fulfill({ status: res.status, headers: { ...Object.fromEntries(res.headers), ...CORS }, body: Buffer.from(await res.arrayBuffer()) });
  });
  const page = await ctx.newPage();
  return { page, watched: await watch(page, { allow: [GITHUB] }) };
}

async function fillRepo(page: Page, fake: FakeGitHub) {
  await page.goto(`${siteURL}#/settings/sync`);
  await page.getByLabel(/^Repository/).fill(`https://github.com/${fake.owner}/${fake.repo}`);
  await page.getByLabel(/^Token/).fill(fake.token);
  await page.getByRole("button", { name: "Check" }).click();
}

const synced = (page: Page) => expect(page.getByRole("status")).toContainText("Synced", { timeout: 30_000 });

test("a course made on one device reaches another through a GitHub repository, and back", async ({ browser }) => {
  const fake = new FakeGitHub({ empty: true });
  const a = await device(await browser.newContext(), fake);
  await courseWithNote(a.page);
  await fillRepo(a.page, fake);
  await expect(a.page.getByText("amphi has not written here yet")).toBeVisible();
  await expect(a.page.getByRole("button", { name: "Readable files" })).toHaveAttribute("aria-pressed", "true");
  await a.page.getByRole("button", { name: "Connect and sync" }).click();
  await synced(a.page);
  const files = [...fake.files().keys()];
  expect(files).toContain("amphi/amphi.json");
  const note = files.find((p) => p.endsWith("/text.md"));
  expect(note).toMatch(/^amphi\/courses\/thermodynamics-[0-9a-f]{8}\/lessons\/[^/]+\/sources\/entropy-[0-9a-f]{8}\/text\.md$/);
  expect(fake.text(note ?? "")).toContain("Entropy measures disorder.");
  // The shell shows how sync stands.
  await expect(a.page.locator(".sync-badge")).toHaveAttribute("data-state", "ok");

  const b = await device(await browser.newContext(), fake);
  await fillRepo(b.page, fake);
  await expect(b.page.getByText("already holds amphi data, in readable files")).toBeVisible();
  await b.page.getByRole("button", { name: "Connect and sync" }).click();
  await synced(b.page);
  await b.page.goto(`${siteURL}#/courses`);
  await expect(b.page.getByRole("main").getByText("Thermodynamics")).toBeVisible();

  // B adds a course; A gets it.
  await b.page.getByRole("button", { name: "New course" }).click();
  await b.page.getByRole("dialog").getByLabel("Title").fill("Optics");
  await b.page.getByRole("dialog").getByRole("button", { name: "Create" }).click();
  await expect(b.page.getByRole("heading", { name: "Optics" })).toBeVisible();
  await b.page.goto(`${siteURL}#/settings/sync`);
  await expect(b.page.getByRole("status")).toContainText("1 change waiting");
  await b.page.getByRole("button", { name: "Sync now" }).click();
  // Not just "Syncing…", which has nothing waiting either: the course is there.
  await expect(b.page.getByRole("status")).toHaveText(/^Synced [^.]*\.$/, { timeout: 30_000 });
  expect([...fake.files().keys()].some((p) => p.startsWith("amphi/courses/optics-"))).toBe(true);
  await a.page.goto(`${siteURL}#/settings/sync`);
  await a.page.getByRole("button", { name: "Sync now" }).click();
  // "Synced" may still be the one before the click: the course itself says it arrived.
  await a.page.goto(`${siteURL}#/courses`);
  await expect(a.page.getByRole("main").getByText("Optics")).toBeVisible({ timeout: 30_000 });

  await a.watched.assertClean();
  await b.watched.assertClean();
});

test("end-to-end encrypted: the repository holds opaque objects; another device needs the passphrase", async ({ browser }) => {
  const fake = new FakeGitHub();
  const pass = "correct horse battery staple";
  const a = await device(await browser.newContext(), fake);
  await courseWithNote(a.page);
  await fillRepo(a.page, fake);
  await a.page.getByRole("button", { name: "End-to-end encrypted" }).click();
  await a.page.getByLabel(/^Passphrase(?! again)/).fill(pass);
  await a.page.getByLabel("Passphrase again").fill(pass);
  await a.page.getByRole("button", { name: "Connect and sync" }).click();
  await synced(a.page);
  await expect(a.page.getByText("End-to-end encrypted", { exact: true })).toBeVisible();
  const files = [...fake.files()];
  expect(files.filter(([p]) => p.startsWith("amphi/")).every(([p]) => p === "amphi/amphi.json" || /^amphi\/objects\/[0-9a-f]{64}$/.test(p))).toBe(true);
  for (const [, bytes] of files) expect(Buffer.from(bytes).toString()).not.toContain("Thermodynamics");
  expect(JSON.parse(fake.text("amphi/amphi.json") ?? "")).toMatchObject({ format: "amphi/2", mode: "encrypted", kdf: { name: "argon2id" } });

  const b = await device(await browser.newContext(), fake);
  await fillRepo(b.page, fake);
  await expect(b.page.getByText("end-to-end encrypted. Type its passphrase")).toBeVisible();
  await b.page.getByLabel(/^Passphrase(?! again)/).fill("not the passphrase");
  await b.page.getByRole("button", { name: "Connect and sync" }).click();
  await expect(b.page.getByText("This passphrase does not open this repository.")).toBeVisible();
  await b.page.getByLabel(/^Passphrase(?! again)/).fill(pass);
  await b.page.getByRole("button", { name: "Connect and sync" }).click();
  await synced(b.page);
  await b.page.goto(`${siteURL}#/courses`);
  await expect(b.page.getByRole("main").getByText("Thermodynamics")).toBeVisible();

  await a.watched.assertClean();
  await b.watched.assertClean();
});

test("a repository with a file this amphi cannot read is not said to be synced", async ({ browser }) => {
  const fake = new FakeGitHub();
  const times = { createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 };
  fake.commitFiles({
    "amphi/amphi.json": JSON.stringify({ format: "amphi/2", mode: "plain", created: 1_700_000_000_000 }),
    "amphi/courses/optics-aaaaaaaa/course.json": JSON.stringify({ ...times, id: "aaaaaaaa-1", kind: "course", title: "Optics" }),
    "amphi/courses/later-bbbbbbbb/course.json": JSON.stringify({ ...times, id: "bbbbbbbb-2", kind: "course", title: { from: "a later amphi" } }),
  });
  const a = await device(await browser.newContext(), fake);
  await fillRepo(a.page, fake);
  await a.page.getByRole("button", { name: "Connect and sync" }).click();
  await expect(a.page.getByRole("status")).toContainText("Synced in part", { timeout: 30_000 });
  await expect(a.page.getByRole("alert")).toContainText("1 file(s) of the repository could not be read");
  await a.page.getByText("Which ones").click();
  await expect(a.page.getByText("courses/later-bbbbbbbb/course.json")).toBeVisible();
  await expect(a.page.locator(".sync-badge")).toHaveAttribute("data-state", "error");
  await a.page.goto(`${siteURL}#/courses`);
  await expect(a.page.getByRole("main").getByText("Optics")).toBeVisible();
  await a.watched.assertClean();
});

test("a public repository: nothing is sent before the student agrees, at the start and when it becomes public later", async ({ browser }) => {
  const fake = new FakeGitHub();
  fake.isPrivate = false;
  const a = await device(await browser.newContext(), fake);
  await courseWithNote(a.page);
  await fillRepo(a.page, fake);
  await expect(a.page.getByRole("alert")).toContainText("This repository is public. Anyone on the internet will be able to read your courses");
  const connect = a.page.getByRole("button", { name: "Connect and sync" });
  await expect(connect).toBeDisabled();
  await a.page.getByLabel("I understand, and want to use this public repository").check();
  await connect.click();
  await synced(a.page);
  expect([...fake.files().keys()]).toContain("amphi/amphi.json");

  // Connected while private, made public since.
  const other = new FakeGitHub();
  const b = await device(await browser.newContext(), other);
  await courseWithNote(b.page);
  await fillRepo(b.page, other);
  await b.page.getByRole("button", { name: "Connect and sync" }).click();
  await synced(b.page);
  other.isPrivate = false;
  const commits = other.count("POST /git/commits");
  await b.page.goto(`${siteURL}#/courses`);
  await b.page.getByRole("button", { name: "New course" }).click();
  await b.page.getByRole("dialog").getByLabel("Title").fill("Optics");
  await b.page.getByRole("dialog").getByRole("button", { name: "Create" }).click();
  // The new course opens once it is stored: going elsewhere before that is undone.
  await expect(b.page.getByRole("heading", { name: "Optics" })).toBeVisible();
  await b.page.goto(`${siteURL}#/settings/sync`);
  await b.page.getByRole("button", { name: "Sync now" }).click();
  await expect(b.page.getByRole("alert")).toContainText("sync is paused and nothing more is sent", { timeout: 30_000 });
  await expect(b.page.getByText("Sync is paused: the repository is public, anyone can see it.")).toBeVisible();
  expect(other.count("POST /git/commits")).toBe(commits);
  await b.page.getByRole("button", { name: "Go on with this public repository" }).click();
  await expect.poll(() => [...other.files().keys()].some((p) => p.startsWith("amphi/courses/optics-")), { timeout: 30_000 }).toBe(true);

  await a.watched.assertClean();
  await b.watched.assertClean();
});

test("a zip that would lack a recording says which one before it is made", async ({ page }) => {
  const w = await watch(page);
  // The course of a device that keeps its recordings to itself.
  const times = { createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 };
  const json = (v: unknown) => strToU8(JSON.stringify(v));
  const zip = zipSync({
    "amphi.json": json({ format: "amphi/2", mode: "plain", created: 1_700_000_000_000 }),
    "courses/optics-aaaaaaaa/course.json": json({ ...times, id: "aaaaaaaa-1", kind: "course", title: "Optics" }),
    "courses/optics-aaaaaaaa/sources/lecture-bbbbbbbb/source.json": json({ ...times, id: "bbbbbbbb-2", courseId: "aaaaaaaa-1", kind: "recording", title: "First lecture", blobId: "a".repeat(64), status: "ready" }),
  });
  await page.goto(`${siteURL}#/settings/sync`);
  await page.getByLabel("Zip to import").setInputFiles({ name: "amphi.zip", mimeType: "application/zip", buffer: Buffer.from(zip) });
  await expect(page.getByText(/^Imported: 2 record/)).toBeVisible();
  let downloads = 0;
  page.on("download", () => downloads++);
  await page.getByRole("button", { name: "Export a zip" }).click();
  await expect(page.getByRole("alert")).toContainText("No backup was made yet");
  await expect(page.getByRole("alert")).toContainText("First lecture");
  expect(downloads).toBe(0);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export without these files" }).click();
  await download;
  await expect(page.getByRole("alert")).toHaveCount(0);
  await w.assertClean();
});

test("a zip backup opens in a fresh browser", async ({ browser }) => {
  const a = await browser.newContext();
  const pa = await a.newPage();
  const wa = await watch(pa);
  await courseWithNote(pa);
  await pa.goto(`${siteURL}#/settings/sync`);
  const download = pa.waitForEvent("download");
  await pa.getByRole("button", { name: "Export a zip" }).click();
  const zip = await (await download).path();
  expect((await download).suggestedFilename()).toMatch(/^amphi-\d{4}-\d{2}-\d{2}\.zip$/);

  const c = await browser.newContext();
  const pc = await c.newPage();
  const wc = await watch(pc);
  await pc.goto(`${siteURL}#/settings/sync`);
  await pc.getByLabel("Zip to import").setInputFiles(zip);
  await expect(pc.getByText(/^Imported: \d+ record/)).toBeVisible();
  await pc.goto(`${siteURL}#/courses`);
  await pc.getByRole("main").getByText("Thermodynamics").click();
  await expect(pc.getByRole("tab", { name: "Sources 1" })).toBeVisible();

  await wa.assertClean();
  await wc.assertClean();
});

test("the repository changed while the one before it was being checked is not the one connected", async ({ browser }) => {
  const fake = new FakeGitHub();
  const a = await device(await browser.newContext(), fake);
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await a.page.route(`${GITHUB}/repos/${fake.owner}/${fake.repo}`, async (route) => {
    await held;
    await route.fallback();
  });
  await fillRepo(a.page, fake);
  await expect(a.page.getByRole("button", { name: "Checking…" })).toBeVisible();
  await a.page.getByLabel(/^Repository/).fill("ada/other-notes");
  answer();
  await expect(a.page.getByRole("button", { name: "Check", exact: true })).toBeEnabled();
  await a.page.waitForTimeout(500);
  await expect(a.page.getByRole("button", { name: "Connect and sync" })).toHaveCount(0);
});
