import { expect, test } from "@playwright/test";
import { courseWithNote, MOCK_AI, siteURL, watch } from "./helpers.ts";

// The key vault (src/vault.ts, pqbox): a key saved on the device survives a
// switch to a passphrase, the vault then asks for it after a reload, refuses a
// wrong one, and goes back to opening on the device.
test("the key vault: saved key, passphrase protection, unlock, back to the device", async ({ page }) => {
  const watched = await watch(page);
  await page.goto(`${siteURL}#/settings/ai`);
  await page.getByRole("button", { name: "On my machine" }).click();
  await page.getByLabel("Server address").fill(MOCK_AI);
  await page.getByLabel("Model", { exact: true }).fill("mock");
  await page.getByLabel(/^API key/).fill("sk-kept-in-the-vault");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toHaveText("Saved.");

  await page.goto(`${siteURL}#/settings/security`);
  await page.getByLabel("New passphrase").fill("a long enough passphrase");
  await page.getByLabel("Again").fill("a long enough passphrase");
  await page.getByRole("button", { name: "Protect with a passphrase" }).click();

  // The page reloads and the vault is locked.
  await expect(page.getByRole("heading", { name: "Unlock your keys" })).toBeVisible({ timeout: 30_000 });
  await page.getByLabel("Passphrase").fill("not the passphrase");
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByText("Wrong passphrase.")).toBeVisible({ timeout: 30_000 });
  await page.getByLabel("Passphrase").fill("a long enough passphrase");
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByRole("heading", { name: "Unlock your keys" })).toBeHidden({ timeout: 30_000 });

  await page.goto(`${siteURL}#/settings/ai`);
  await expect(page.getByLabel(/^API key/)).toHaveValue("sk-kept-in-the-vault");

  await page.goto(`${siteURL}#/settings/security`);
  await expect(page.getByText("open only with your passphrase")).toBeVisible();
  // The page reloads by itself once the vault is rewritten.
  await Promise.all([page.waitForEvent("load", { timeout: 30_000 }), page.getByRole("button", { name: "Open without a passphrase on this device" }).click()]);
  await expect(page.getByRole("button", { name: "Protect with a passphrase" })).toBeVisible({ timeout: 30_000 });
  await page.goto(`${siteURL}#/settings/ai`);
  await expect(page.getByLabel(/^API key/)).toHaveValue("sk-kept-in-the-vault");
  await watched.assertClean();
});

test("behind a passphrase: locked after 15 idle minutes, over the note being written, and never over the recorder", async ({ page }) => {
  await page.clock.install();
  await page.goto(`${siteURL}#/settings/security`);
  await page.getByLabel("New passphrase").fill("a long enough passphrase");
  await page.getByLabel("Again").fill("a long enough passphrase");
  await page.getByRole("button", { name: "Protect with a passphrase" }).click();
  const heading = page.getByRole("heading", { name: "Unlock your keys" });
  await expect(heading).toBeVisible({ timeout: 30_000 });
  const unlock = async () => {
    await page.getByLabel("Passphrase").fill("a long enough passphrase");
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(heading).toBeHidden({ timeout: 30_000 });
  };
  await unlock();

  await courseWithNote(page);
  await page.getByRole("button", { name: "Write a note" }).click();
  const note = page.getByLabel("Text (Markdown)");
  await note.fill("a");
  // Someone who writes for 20 minutes is not idle.
  for (let i = 0; i < 4; i++) {
    await page.clock.fastForward("05:00");
    await note.press("End");
  }
  await expect(heading).toBeHidden();
  await note.fill("a long note");
  await page.clock.fastForward("16:00");
  await expect(heading).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(heading).toBeVisible();
  await unlock();
  await expect(note).toHaveValue("a long note");
  await page.keyboard.press("Escape");

  await page.getByRole("link", { name: "Record", exact: true }).click();
  await expect(page.getByRole("button", { name: "Start recording" })).toBeVisible();
  await page.clock.fastForward("16:00");
  await expect(page.getByRole("button", { name: "Start recording" })).toBeVisible();
  await expect(heading).toBeHidden();
  await page.getByRole("link", { name: "Courses", exact: true }).click();
  await expect(heading).toBeVisible();
});
