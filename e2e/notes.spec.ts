import { expect, type Page, test } from "@playwright/test";
import { courseWithNote, MOCK_AI, mockAi, setUpAi, siteURL, watch } from "./helpers.ts";

test.use({ locale: "en-US" });

const text = (page: Page) => page.getByRole("textbox", { name: "Text", exact: true });
const edit = (page: Page) => page.getByRole("button", { name: "Edit", exact: true });
const save = (page: Page) => page.getByRole("button", { name: "Save", exact: true });

/** The note of `courseWithNote`, open in two tabs. */
async function twoTabs(page: Page) {
  await courseWithNote(page, "first text");
  const lesson = page.url();
  await page.getByRole("link", { name: /Entropy/ }).click();
  await expect(page.getByText("first text")).toBeVisible();
  const other = await page.context().newPage();
  await other.goto(page.url());
  await expect(other.getByText("first text")).toBeVisible();
  return { other, lesson };
}

test("editing a note starts from its text as it is now, not as the screen first showed it", async ({ page }) => {
  const w = await watch(page);
  const { other } = await twoTabs(page);
  await edit(other).click();
  await text(other).fill("changed in another tab");
  await save(other).click();
  await expect(page.getByText("changed in another tab")).toBeVisible();
  await edit(page).click();
  await expect(text(page)).toHaveValue("changed in another tab");
  await w.assertClean();
});

test("a note edited in two tabs at once keeps both texts", async ({ page }) => {
  const { other, lesson } = await twoTabs(page);
  await edit(page).click();
  await edit(other).click();
  await text(other).fill("from the other tab");
  await save(other).click();
  await expect(other.getByText("from the other tab")).toBeVisible();
  await text(page).fill("from this tab");
  await save(page).click();
  await expect(page.getByText("from this tab")).toBeVisible();
  await page.goto(lesson);
  await page.getByRole("link", { name: "Entropy (conflict copy)" }).click();
  await expect(page.getByText("from the other tab")).toBeVisible();
});

test("a text not saved yet is still there after leaving the screen, or closing the new note", async ({ page }) => {
  await courseWithNote(page, "first text");
  const lesson = page.url();
  await page.getByRole("link", { name: /Entropy/ }).click();
  await edit(page).click();
  await text(page).fill("half a sentence");
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await page.goBack();
  await expect(text(page)).toHaveValue("half a sentence");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("first text")).toBeVisible();

  await page.goto(lesson);
  await page.getByRole("button", { name: "Write a note" }).click();
  await page.getByLabel("Text (Markdown)").fill("half a note");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await page.getByRole("button", { name: "Write a note" }).click();
  await expect(page.getByLabel("Text (Markdown)")).toHaveValue("half a note");
});

/** No room left for this site, or room again. */
const setFull = (page: Page, full: boolean) =>
  page.evaluate((v) => {
    const w = window as unknown as { __full: boolean; __put?: typeof IDBObjectStore.prototype.put };
    w.__full = v;
    if (w.__put) return;
    const put = (w.__put = IDBObjectStore.prototype.put);
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      if (w.__full) throw new DOMException("No room left", "QuotaExceededError");
      return put.apply(this, args);
    };
  }, full);

test("a report, a script or a note that cannot be saved stays in its editor, and says so", async ({ page }) => {
  await mockAi(page, () => "## Key ideas\nEntropy measures disorder.");
  await setUpAi(page);
  await courseWithNote(page, "first text");
  const lesson = page.url();
  await page.getByRole("tab", { name: "Studio" }).click();
  await page.getByRole("button", { name: /^Reports/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Generate" }).click();
  await page.getByRole("link", { name: /Summary · Lesson 1/ }).click();
  await edit(page).click();
  const report = page.getByRole("textbox", { name: "Report" });
  await report.fill("An hour of work on the report");
  await setFull(page, true);
  await save(page).click();
  await expect(page.getByText(/This could not be saved, copy it before you leave: .*No room left/)).toBeVisible();
  await expect(report).toHaveValue("An hour of work on the report");
  await setFull(page, false);
  await save(page).click();
  await expect(report).toBeHidden();
  await expect(page.getByText("An hour of work on the report")).toBeVisible();

  // The script of an audio summary, put in place of the report.
  await page.evaluate(async () => {
    const id = location.hash.split("/")[2] ?? "";
    const db = await new Promise<IDBDatabase>((resolve) => {
      const r = indexedDB.open("amphi");
      r.onsuccess = () => resolve(r.result);
    });
    const store = db.transaction("artifacts", "readwrite").objectStore("artifacts");
    await new Promise<void>((resolve) => {
      const r = store.get(id);
      r.onsuccess = () => (store.put({ ...r.result, type: "audio", data: { paragraphs: ["Entropy measures disorder."] } }).onsuccess = () => resolve());
    });
    db.close();
  });
  await page.reload();
  await page.getByRole("button", { name: "Edit the script" }).click();
  const script = page.getByRole("textbox", { name: "Script" });
  await script.fill("An hour of work on the script");
  await setFull(page, true);
  await save(page).click();
  await expect(page.getByText(/This could not be saved/)).toBeVisible();
  await expect(script).toHaveValue("An hour of work on the script");
  await page.getByRole("button", { name: "Cancel" }).click();

  await setFull(page, false);
  await page.goto(lesson);
  await page.getByRole("tab", { name: "Sources" }).click();
  await page.getByRole("link", { name: /Entropy/ }).click();
  await edit(page).click();
  await text(page).fill("An hour of work on the note");
  await setFull(page, true);
  await save(page).click();
  await expect(page.getByRole("alert")).toContainText("This could not be saved");
  await expect(text(page)).toHaveValue("An hour of work on the note");
});

/** A report made from the note of `courseWithNote`, open; returns the lesson's address. */
async function openReport(page: Page) {
  await setUpAi(page);
  await courseWithNote(page);
  const lesson = page.url();
  await page.getByRole("tab", { name: "Studio" }).click();
  await page.getByRole("button", { name: /^Reports/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Generate" }).click();
  await page.getByRole("link", { name: /Summary · Lesson 1/ }).click();
  await expect(page.getByText("Entropy measures disorder.")).toBeVisible();
  return lesson;
}

test("a report edited in two tabs at once keeps both texts", async ({ page }) => {
  await mockAi(page, () => "## Key ideas\nEntropy measures disorder.");
  const lesson = await openReport(page);
  const other = await page.context().newPage();
  await other.goto(page.url());
  await edit(page).click();
  await edit(other).click();
  await other.getByRole("textbox", { name: "Report" }).fill("from the other tab");
  await save(other).click();
  await expect(other.getByText("from the other tab")).toBeVisible();
  await page.getByRole("textbox", { name: "Report" }).fill("from this tab");
  await save(page).click();
  await expect(page.getByText("from this tab")).toBeVisible();
  await page.goto(lesson);
  await page.getByRole("tab", { name: "Studio" }).click();
  await page.getByRole("link", { name: /Summary · Lesson 1 \(conflict copy\)/ }).click();
  await expect(page.getByText("from the other tab")).toBeVisible();
});

test("a regeneration that fails, or is cut short, leaves the version before it to read", async ({ page }) => {
  await mockAi(page, () => "## Key ideas\nEntropy measures disorder.");
  await openReport(page);
  await page.route(`${MOCK_AI}/chat/completions`, (route) => route.fulfill({ status: 400, json: { error: { message: "No credit left" } } }));
  await page.getByRole("button", { name: "Regenerate" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Regenerate" }).click();
  await expect(page.getByRole("alert")).toContainText("No credit left");
  await expect(page.getByText("Entropy measures disorder.")).toBeVisible();

  await page.unroute(`${MOCK_AI}/chat/completions`);
  await page.route(`${MOCK_AI}/chat/completions`, () => {});
  await page.getByRole("button", { name: "Regenerate" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Regenerate" }).click();
  await expect(page.getByRole("status")).toContainText("Generating");
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("The generation was interrupted");
  await expect(page.getByText("Entropy measures disorder.")).toBeVisible();
});

test("a conversation deleted while its answer comes stays deleted", async ({ page }) => {
  const calls = await mockAi(page, () => "It never decreases.", () => 3000);
  await setUpAi(page);
  await courseWithNote(page);
  const lesson = page.url();
  const other = await page.context().newPage();
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("button", { name: "Ask about these sources" }).click();
  await page.getByLabel("Your question").fill("What about entropy?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => calls.length).toBe(1);
  await other.goto(lesson);
  await other.getByRole("tab", { name: "Chat" }).click();
  await other.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(other.getByText("No conversation yet")).toBeVisible();
  await page.waitForTimeout(3500);
  await other.reload();
  await expect(other.getByText("No conversation yet")).toBeVisible();
  // In the trash, with its answer.
  await other.goto(`${siteURL}#/trash`);
  await other.getByRole("button", { name: /Restore/ }).first().click();
  await other.goto(lesson);
  await other.getByRole("tab", { name: "Chat" }).click();
  await other.getByRole("button", { name: /What about entropy/ }).click();
  await expect(other.getByText("It never decreases.")).toBeVisible();
});
