import { expect, type Page, test } from "@playwright/test";
import { courseWithNote, watch } from "./helpers.ts";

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
