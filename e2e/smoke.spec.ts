import { expect, test } from "@playwright/test";
import { courseWithNote, MOCK_AI, mockAi, setUpAi, siteURL, watch } from "./helpers.ts";

test.use({ locale: "en-US" });

test("the app opens clean, in three languages", async ({ page }) => {
  const w = await watch(page);
  await page.goto(siteURL);
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Create a course" })).toBeVisible();
  await page.getByRole("button", { name: "FR" }).click();
  await expect(page.getByRole("heading", { name: "Aujourd'hui" })).toBeVisible();
  await page.getByRole("button", { name: "DE" }).click();
  await expect(page.getByRole("heading", { name: "Heute" })).toBeVisible();
  await w.assertClean();
});

test.describe("a French browser", () => {
  test.use({ locale: "fr-FR" });

  test("the app opens in English, and in French once it is picked", async ({ page }) => {
    await page.goto(siteURL);
    await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("amphi-lang"))).toBeNull();
    await page.getByRole("button", { name: "FR" }).click();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Aujourd'hui" })).toBeVisible();
  });

  test("the French page opens the app in French for that visit, and a language picked there wins", async ({ page }) => {
    const html = page.locator("html");
    await page.goto(`${siteURL}about/fr/index.html`);
    await page.getByRole("link", { name: "Ouvrir amphi" }).click();
    await expect(html).toHaveAttribute("lang", "fr");
    expect(await page.evaluate(() => localStorage.getItem("amphi-lang"))).toBeNull();
    await page.goto(`${siteURL}?lang=fr&kept=1`);
    await expect(html).toHaveAttribute("lang", "fr");
    await page.getByRole("button", { name: "EN", exact: true }).click();
    await expect(page).toHaveURL(/\?kept=1/);
    await page.reload();
    await expect(html).toHaveAttribute("lang", "en");
    await page.goto(`${siteURL}?lang=xx`);
    await expect(html).toHaveAttribute("lang", "en");
  });
});

test.describe("west of Greenwich, in the evening", () => {
  test.use({ timezoneId: "America/Los_Angeles" });

  test("an exam keeps its date and a new lesson is dated today", async ({ page }) => {
    // Already the 4th in UTC.
    await page.clock.setFixedTime(new Date("2026-11-03T20:00:00-08:00"));
    await page.goto(`${siteURL}#/courses`);
    await page.getByRole("button", { name: "New course" }).click();
    const form = page.getByRole("dialog");
    await form.getByLabel("Title").fill("Optics");
    await form.getByLabel("Exam date (optional)").fill("2026-11-10");
    await form.getByRole("button", { name: "Create" }).click();
    await expect(page.getByText("Exam in 7 days · Nov 10, 2026")).toBeVisible();
    await page.getByRole("button", { name: "New lesson" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Lesson 1" })).toBeVisible();
    await page.getByRole("main").getByRole("link", { name: "Optics" }).click();
    await expect(page.getByRole("main").getByText("Nov 3, 2026")).toBeVisible();
  });
});

test("a browser that refuses its storage is said so, not left on an empty screen", async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem("allowed")) return;
    IDBFactory.prototype.open = () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    };
  });
  await page.goto(siteURL);
  await expect(page.getByRole("alert")).toContainText("amphi cannot read or write in this browser's storage");
  // Once allowed again, everything is back.
  await page.evaluate(() => sessionStorage.setItem("allowed", "1"));
  await page.getByRole("main").getByRole("button", { name: "Reload" }).click();
  await expect(page.getByRole("link", { name: "Create a course" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a report cites its sources, and a chat answer is summarised into a note", async ({ page }) => {
  const w = await watch(page);
  const calls = await mockAi(page, (c) => {
    if (c.system.includes("summarise a study conversation")) return "## Clarified\n- Entropy never decreases (Entropy, §1).";
    if (c.system.includes("study assistant")) return "Entropy never decreases in an isolated system [S1 §1].";
    return "## Key ideas\nEntropy measures disorder [S1 §1]. It never decreases [S1 §1, S1 §1].";
  });
  await setUpAi(page);
  await courseWithNote(page);

  await page.getByRole("tab", { name: "Studio" }).click();
  await page.getByRole("button", { name: /^Reports/ }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText("is sent to 127.0.0.1:9.")).toBeVisible();
  await sheet.getByRole("button", { name: "Generate" }).click();
  await page.getByRole("link", { name: /Summary · Lesson 1/ }).click();
  await expect(page.getByText("Entropy measures disorder")).toBeVisible();
  // Grouped labels become links too.
  await expect(page.getByRole("button", { name: "S1 §1" })).toHaveCount(3);
  // A citation shows its passage over the page, which stays where it was.
  const summary = page.url();
  await page.getByRole("button", { name: "S1 §1" }).first().click();
  const passage = page.getByRole("dialog");
  await expect(passage.getByRole("heading", { name: "Entropy" })).toBeVisible();
  await expect(passage.getByText("Entropy measures disorder")).toBeVisible();
  expect(page.url()).toBe(summary);
  await passage.getByRole("button", { name: "Close" }).click();
  await expect(passage).toBeHidden();
  // From the sheet, the whole source is one click away.
  await page.getByRole("button", { name: "S1 §1" }).first().click();
  await passage.getByRole("link", { name: "Open the source" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Entropy" })).toBeVisible();
  await expect(passage).toBeHidden();
  await page.getByRole("button", { name: "Back" }).click();
  await expect(page).toHaveURL(summary);

  await page.getByRole("link", { name: "Lesson 1" }).click();
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("button", { name: "Ask about these sources" }).click();
  await expect(page.getByText("Passages of 1 source go to 127.0.0.1:9 with each question.")).toBeVisible();
  await page.getByLabel("Your question").fill("Can entropy decrease?");
  await page.getByLabel("Your question").press("Enter");
  await expect(page.getByText("never decreases in an isolated system")).toBeVisible();
  const chat = page.url();
  await page.locator(".messages").getByRole("button", { name: "S1 §1" }).click();
  await expect(page.getByRole("dialog").getByText("Entropy measures disorder")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  expect(page.url()).toBe(chat);
  await expect(page.getByText("never decreases in an isolated system")).toBeVisible();
  expect(calls.find((c) => c.stream)?.last).toBe("Can entropy decrease?");
  await page.getByRole("button", { name: "Summarise the exchange" }).click();
  await expect(page.getByText("Also saved as a note among the sources.")).toBeVisible();
  await page.getByRole("tab", { name: "Sources" }).click();
  await expect(page.getByRole("link", { name: /Exchange summary/ })).toBeVisible();
  await w.assertClean();
});

test("when another site of the origin has filled the storage, saving says the settings will not last", async ({ page }) => {
  // maxgfr.github.io, the old address, is shared by every project page: their writes count against one quota.
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    };
  });
  await page.goto(`${siteURL}#/settings/ai`);
  await page.getByRole("button", { name: "On my machine" }).click();
  await page.getByLabel("Server address").fill(MOCK_AI);
  await page.getByLabel("Model", { exact: true }).fill("mock");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toHaveText("Storage for this site is full: your change will be lost on reload.");
});
