import { expect, test } from "@playwright/test";
import { look, remove, running, signIn, tab } from "./helpers";

// Applications in the browser, against a real Docker Engine. The three ways don't depend on each other and run side by side.

test("a database from its template: use, back up, change, undo and restore", async ({ page }) => {
  const errors = await signIn(page);
  await page.goto("/applications/new/");
  await expect(page.getByRole("button", { name: /^MariaDB/ })).toHaveAttribute("aria-pressed", "true");
  const password = await page.getByLabel("Password", { exact: true }).inputValue();
  expect(password).toMatch(/^\w{24}$/);
  await look(page, "create-template");
  await page.getByRole("button", { name: "Create application" }).click();
  await expect(page).toHaveURL(/\/application\/\?id=/);
  await running(page);
  await expect(page.getByText(/^127\.0\.0\.1:\d+$/)).toBeVisible();
  await expect(page.getByText(password)).toHaveCount(0);
  await page.getByRole("button", { name: "Show DB_PASSWORD" }).click();
  await expect(page.getByText(password)).toBeVisible();
  await expect(page.getByText(/ MB$/).first()).toBeVisible({ timeout: 30_000 });
  await look(page, "overview");

  await tab(page, "Logs").click();
  await expect(page.getByRole("log").getByText(/ready for connections/).first()).toBeVisible({ timeout: 30_000 });
  await look(page, "logs");
  await tab(page, "Network").click();
  await expect(page.getByText("Your own server")).toBeVisible();
  await look(page, "network");

  // Back up
  await tab(page, "Backups").click();
  await page.getByRole("button", { name: "Back up now" }).click();
  await expect(page.getByText("Complete", { exact: true })).toBeVisible({ timeout: 120_000 });
  await running(page);
  await look(page, "backups");

  // A change that works, then one that doesn't: the old state returns by itself.
  await tab(page, "Settings").click();
  await page.getByLabel("Memory (MB)").fill("768");
  await look(page, "app-settings");
  await page.getByRole("button", { name: "Apply and restart" }).click();
  await expect(page.getByText("Applying the changes…")).toBeVisible();
  await running(page);
  await expect(page.getByLabel("Memory (MB)")).toHaveValue("768");
  await page.getByText("Advanced", { exact: true }).click();
  await page.getByLabel("Command").fill("--no-such-option");
  await page.getByRole("button", { name: "Apply and restart" }).click();
  await expect(page.getByText("The last change was undone")).toBeVisible({ timeout: 90_000 });
  await running(page);
  await expect(page.getByLabel("Command")).toHaveValue("");
  await page.getByText("History", { exact: true }).click();
  await expect(page.getByText("Failed", { exact: true }).first()).toBeVisible();
  await look(page, "undone");

  // Automation
  await tab(page, "Automation").click();
  await page.getByRole("button", { name: "New task" }).click();
  await expect(page.getByLabel("Action").getByRole("option")).toHaveText(["Back up", "Restart", "Start", "Stop"]);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Nightly backup")).toBeVisible();

  // Restore
  await tab(page, "Backups").click();
  await page.getByRole("button", { name: "Backup actions" }).last().click();
  await page.getByRole("menuitem", { name: "Restore…" }).click();
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(page.getByRole("cell", { name: "Before restore", exact: true })).toBeVisible({ timeout: 120_000 });
  await running(page);
  await remove(page);
  expect(errors).toEqual([]);
});

test("a web page from an image, with a secret variable", async ({ page }) => {
  const errors = await signIn(page);
  await page.goto("/applications/new/");
  await page.getByRole("button", { name: "From an image" }).click();
  await page.getByLabel("Image", { exact: true }).fill("nginx:1.29-alpine");
  await page.getByRole("button", { name: "Look up" }).click();
  await expect(page.getByLabel("Port inside")).toHaveValue("80", { timeout: 120_000 });
  await page.getByText("This is a page to open in the browser").click();
  await page.getByRole("button", { name: "Add variable" }).click();
  await page.getByLabel("Variable name").fill("API_TOKEN");
  await page.getByRole("switch", { name: "API_TOKEN is secret" }).click();
  await page.getByLabel("Value of API_TOKEN").fill("not-for-everyone");
  await look(page, "create-image");
  await page.getByRole("button", { name: "Create application" }).click();
  await expect(page).toHaveURL(/\/application\/\?id=/);
  await running(page);
  await expect(page.getByRole("link", { name: "Open", exact: true })).toBeVisible();
  await expect(tab(page, "Backups")).toHaveCount(0);
  await remove(page);
  expect(errors).toEqual([]);
});

test("two services from Compose, found everywhere, deleted and brought back", async ({ page }) => {
  const errors = await signIn(page);
  // What is not allowed is explained with its line.
  await page.goto("/applications/new/");
  await page.getByRole("button", { name: "From Compose" }).click();
  const compose = page.getByLabel("Compose file");
  await compose.fill("services:\n  web:\n    image: nginx:1.29-alpine\n    privileged: true\n");
  await page.getByRole("button", { name: "Check file" }).click();
  await expect(page.getByText("Line 4")).toBeVisible();
  await look(page, "compose-problem");
  await compose.fill("name: shop\nservices:\n  web:\n    image: nginx:1.29-alpine\n    ports: [\"8097:80\"]\n    environment:\n      TOKEN: ${SHOP_TOKEN}\n    depends_on: [cache]\n  cache:\n    image: redis:8-alpine\n    volumes: [cache:/data]\nvolumes:\n  cache:\n");
  await page.getByRole("button", { name: "Check file" }).click();
  await page.getByLabel("SHOP_TOKEN", { exact: true }).fill("token-123");
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("shop");
  await look(page, "create-compose");
  await page.getByRole("button", { name: "Create application" }).click();
  await expect(page).toHaveURL(/\/application\/\?id=/);
  await running(page);
  await expect(page.getByRole("heading", { name: "Services" })).toBeVisible();
  await look(page, "services");

  // Everywhere else: overview row, list, search, activity
  await page.goto("/");
  await expect(page.getByRole("main").getByRole("link", { name: /^shop nginx/ })).toBeVisible();
  await look(page, "home");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByPlaceholder(/Jump to/).fill("shop");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "shop" })).toBeVisible();
  await page.goto("/activity/");
  await expect(page.getByText('Application "shop" created')).toBeVisible();
  await look(page, "activity");

  // Delete with a last backup, and bring it back from there.
  await page.goto("/applications/");
  await page.getByRole("link", { name: "shop" }).click();
  await tab(page, "Settings").click();
  await page.getByRole("button", { name: "Delete application" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("shop");
  await look(page, "delete");
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("Backups of deleted applications")).toBeVisible({ timeout: 120_000 });
  await look(page, "list");
  await page.getByRole("button", { name: "Backup actions" }).click();
  await page.getByRole("menuitem", { name: "Restore…" }).click();
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(page).toHaveURL(/\/application\/\?id=/);
  await running(page);
  await expect(page.getByRole("heading", { name: "shop" })).toBeVisible();
  await remove(page);
  expect(errors).toEqual([]);
});
