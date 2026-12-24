import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { fixture, MOCK_AI, mockAi, setUpAi, siteURL, watch } from "./helpers.ts";

// Chromium's fake microphone (a beep) and no permission prompt.
test.use({ locale: "en-US", launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] } });

async function newCourse(page: Page, title = "Thermodynamics") {
  await page.goto(`${siteURL}#/courses`);
  await page.getByRole("button", { name: "New course" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Title").fill(title);
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
}

const timer = (page: Page) => page.getByRole("timer", { name: "Recorded time" });

test("a lecture is recorded with a marker, then transcribed by the provider and read along", async ({ page }) => {
  const w = await watch(page);
  await mockAi(page, () => "");
  const uploads: { type: string; size: number }[] = [];
  await page.route(`${MOCK_AI}/audio/transcriptions`, async (route) => {
    const body = route.request().postDataBuffer() ?? Buffer.alloc(0);
    const type = /Content-Type: (audio\/[\w-]+)/.exec(body.toString("latin1"))?.[1] ?? "";
    uploads.push({ type, size: body.length });
    await route.fulfill({
      json: {
        task: "transcribe",
        language: "english",
        duration: 4,
        text: "Entropy measures disorder. It never decreases.",
        segments: [
          { id: 0, seek: 0, start: 0, end: 2, text: " Entropy measures disorder.", tokens: [], temperature: 0, avg_logprob: 0, compression_ratio: 1, no_speech_prob: 0 },
          { id: 1, seek: 0, start: 2, end: 4, text: " It never decreases.", tokens: [], temperature: 0, avg_logprob: 0, compression_ratio: 1, no_speech_prob: 0 },
        ],
      },
    });
  });
  await setUpAi(page);
  await newCourse(page);

  await page.getByRole("link", { name: "Record a lecture" }).click();
  await expect(page.getByRole("heading", { name: "Record a lecture" })).toBeVisible();
  await expect(page.getByLabel("Lesson")).toHaveValue("new");
  await page.getByRole("button", { name: "Start recording" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Recording" })).toBeVisible();
  await expect(timer(page)).toHaveText("0:02", { timeout: 10_000 });
  await page.getByRole("button", { name: "Important" }).click();
  await expect(page.getByRole("list", { name: "Marked moments" }).getByText("0:02")).toBeVisible();
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Paused" })).toBeVisible();
  await page.getByRole("button", { name: "Resume" }).click();
  await expect(timer(page)).toHaveText("0:04", { timeout: 10_000 });
  await page.getByRole("button", { name: "Stop and save" }).click();

  // The source, in a new lesson dated today, waiting for transcription.
  await expect(page.getByRole("heading", { name: /Recording of/ })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Lesson 1" })).toBeVisible();
  await expect(page.locator(".meta").first()).toContainText(/0:0[4-5] · .* · waiting for transcription/);
  await expect(page.getByLabel("Marked moments")).toContainText("0:02");

  // The provider, announced before anything is sent.
  await page.getByLabel("Engine").selectOption("cloud");
  await expect(page.getByLabel("Transcription model")).toBeVisible();
  await page.getByLabel("Transcription model").fill("whisper-1");
  await expect(page.getByText(/is sent to 127\.0\.0\.1:9 and transcribed by whisper-1/)).toBeVisible();
  expect(uploads).toEqual([]);
  await page.getByRole("button", { name: "Send and transcribe" }).click();

  await expect(page.getByText("It never decreases.")).toBeVisible();
  expect(uploads).toHaveLength(1);
  expect(uploads[0]!.type).toMatch(/^audio\/(webm|mp4)$/);
  await expect(page.getByRole("button", { name: "Send and transcribe" })).toHaveCount(0);

  // A line of the transcript plays the recording from its time.
  await page.getByRole("listitem").filter({ hasText: "It never decreases." }).getByRole("button", { name: "0:02" }).click();
  await expect.poll(() => page.locator("audio").evaluate((a: HTMLAudioElement) => a.currentTime)).toBeGreaterThanOrEqual(2);

  // The engine choice is remembered.
  expect(await page.evaluate(() => localStorage.getItem("amphi-stt-engine"))).toBe("cloud");
  await w.assertClean();
});

test("a recording cut short by a closed tab is recovered from what reached the disk", async ({ page }) => {
  const w = await watch(page);
  await newCourse(page, "Law");
  await page.getByRole("link", { name: "Record a lecture" }).click();
  await page.getByRole("button", { name: "Start recording" }).click();
  // The first chunk reaches IndexedDB after ten seconds.
  await expect(timer(page)).toHaveText("0:11", { timeout: 20_000 });
  await page.reload();

  await expect(page.getByText(/was interrupted \(about 0:1\d saved\)/)).toBeVisible();
  await page.getByRole("button", { name: "Recover the recording" }).click();
  await expect(page.getByRole("heading", { name: /Recording of/ })).toBeVisible();
  await expect(page.locator(".meta").first()).toContainText(/0:1\d · .* · waiting for transcription/);
  await expect(page.getByLabel("Engine")).toBeVisible();
  // Nothing left to recover.
  await page.goBack();
  await expect(page.getByRole("button", { name: "Start recording" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Recover the recording" })).toHaveCount(0);
  await w.assertClean();
});

test("a tab closed as the first ten seconds were being counted loses none of them", async ({ page }) => {
  await newCourse(page, "Law");
  const courseId = /#\/c\/([^/?]+)/.exec(page.url())?.[1] ?? "";
  // What such a tab leaves: the chunk, and a draft that does not count it yet.
  await page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open("amphi");
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const tx = db.transaction("meta", "readwrite");
    const now = Date.now();
    tx.objectStore("meta").put({ id: "cut", courseId: id, mime: "audio/webm", startedAt: now - 10_000, elapsed: 9.8, markers: [], chunks: 0, updatedAt: now }, "recording");
    tx.objectStore("meta").put(new Blob(["ten seconds"], { type: "audio/webm" }), "recording:cut:0");
    await new Promise((resolve) => (tx.oncomplete = resolve));
    db.close();
  }, courseId);
  await page.getByRole("link", { name: "Record a lecture" }).click();
  await expect(page.getByText(/was interrupted \(about 0:09 saved\)/)).toBeVisible();
  await page.getByRole("button", { name: "Recover the recording" }).click();
  await expect(page.getByRole("heading", { name: /Recording of/ })).toBeVisible();
});

test("a recording waiting for its turn is not sent to another provider than the one agreed to", async ({ page }) => {
  const other = "http://127.0.0.1:10/v1";
  await mockAi(page, () => "");
  const sent: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  for (const base of [MOCK_AI, other])
    await page.route(`${base}/audio/transcriptions`, async (route) => {
      sent.push(base);
      if (base === MOCK_AI) await held;
      await route.fulfill({ json: { task: "transcribe", language: "english", duration: 1, text: "Heard.", segments: [{ id: 0, seek: 0, start: 0, end: 1, text: " Heard.", tokens: [], temperature: 0, avg_logprob: 0, compression_ratio: 1, no_speech_prob: 0 }] } });
    });
  await setUpAi(page);
  await newCourse(page);
  const course = page.url();
  for (const name of ["one.wav", "two.wav"]) {
    await page.goto(course);
    await page.getByRole("tab", { name: "Sources" }).click();
    await page.locator("input[type=file]").setInputFiles({ name, mimeType: "audio/wav", buffer: readFileSync(fixture("speech.wav")) });
    await page.getByRole("link", { name: new RegExp(name.slice(0, 3)) }).click();
    await page.getByLabel("Engine").selectOption("cloud");
    await page.getByLabel("Transcription model").fill("whisper-1");
    await page.getByRole("button", { name: "Send and transcribe" }).click();
  }
  await expect(page.getByText("Waiting for the transcription before it…")).toBeVisible();
  const second = page.url();
  await expect.poll(() => sent).toEqual([MOCK_AI]);
  await page.goto(`${siteURL}#/settings/ai`);
  await page.getByLabel("Server address").fill(other);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toHaveText("Saved.");
  await page.goto(second);
  release();
  await expect(page.getByText("Waiting for the transcription before it…")).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(sent).toEqual([MOCK_AI]);
  await expect(page.getByRole("alert")).toContainText("Your AI provider changed since you agreed to send this");
  await expect(page.getByText(/is sent to 127\.0\.0\.1:10/)).toBeVisible();
  await page.getByRole("button", { name: "Send and transcribe" }).click();
  await expect(page.getByText("Heard.")).toBeVisible();
  expect(sent).toEqual([MOCK_AI, other]);
});
