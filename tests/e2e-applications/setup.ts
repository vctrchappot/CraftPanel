import { expect, test } from "@playwright/test";
import { look, signIn } from "./helpers";

test("the section is off until the owner switches it on", async ({ page }) => {
  const errors = await signIn(page);
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Primary" });
  await expect(nav.getByRole("link", { name: "Servers" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Applications" })).toHaveCount(0);
  await page.goto("/settings/?tab=applications");
  await page.getByRole("switch", { name: "Applications" }).click();
  await expect(page.getByText(/Docker .* answers/)).toBeVisible({ timeout: 30_000 });
  await expect(nav.getByRole("link", { name: "Applications" })).toBeVisible();
  await look(page, "settings");
  await nav.getByRole("link", { name: "Applications" }).click();
  await expect(page.getByText("No applications yet")).toBeVisible();
  expect(errors).toEqual([]);
});
