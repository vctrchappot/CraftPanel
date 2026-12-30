import { expect, test, type Page } from "@playwright/test";
import { OrbitMock } from "../../packages/workloads/src/testing";
import { look, signIn, tab } from "../e2e-applications/helpers";

// A connected platform in the browser, against the contract-checked mock of Orbit. No Docker: this computer has none here.

const mock = new OrbitMock({ stepMs: 300 });
test.beforeAll(async () => { await mock.listen(); });
test.afterAll(async () => { await mock.close(); });

const badge = (page: Page, text: string) => expect(page.getByRole("main").getByText(text, { exact: true }).first()).toBeVisible({ timeout: 30_000 });
const workload = () => [...mock.workloads.values()].at(-1)!;

test("connect a platform, run an application there, change it and let go of it", async ({ page }) => {
  const errors = await signIn(page);

  // Nothing about platforms until one is connected.
  await page.goto("/settings/?tab=applications");
  await page.getByRole("switch", { name: "Applications" }).click();
  await expect(page.getByRole("heading", { name: "Platforms" })).toBeVisible();
  await page.goto("/applications/new/");
  await expect(page.getByLabel("Name", { exact: true })).toBeVisible();
  await expect(page.getByText("Runs on")).toHaveCount(0);

  await page.goto("/settings/?tab=applications");
  await page.getByRole("button", { name: "Connect" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Home lab");
  await dialog.getByLabel("Address").fill(mock.url);
  await dialog.getByLabel("Credential").fill("chv_wrong");
  await dialog.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByText("The platform doesn't accept this credential")).toBeVisible();
  await dialog.getByLabel("Credential").fill(mock.credential);
  await look(page, "platform-connect");
  await dialog.getByRole("button", { name: "Connect" }).click();
  await badge(page, "Connected");
  await look(page, "platform-settings");
  errors.length = 0; // The refused credential above is a 400 in the console.

  // Where it runs is a choice now, and what can't run there says why.
  await page.goto("/applications/new/");
  await expect(page.getByRole("button", { name: /^Home lab/ })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("Port on this computer")).toHaveCount(0);
  await page.getByRole("button", { name: /^Redis/ }).click();
  await expect(page.getByText("Home lab can't run it like this")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create application" })).toBeDisabled();
  await look(page, "platform-unsupported");
  await page.getByRole("button", { name: /^MariaDB/ }).click();
  await expect(page.getByText("Home lab can't run it like this")).toHaveCount(0);
  await expect(page.getByLabel("Node").getByRole("option")).toHaveCount(3);
  await look(page, "platform-create");
  await page.getByRole("button", { name: "Create application" }).click();
  await expect(page).toHaveURL(/\/application\/\?id=/, { timeout: 30_000 });

  // It waits for somebody over there, then goes on by itself.
  await expect(page.getByText("The setup waits for approval on Home lab")).toBeVisible();
  await badge(page, "Waiting");
  await look(page, "platform-waiting");
  mock.approveAll();
  await badge(page, "Running");
  await expect(page.getByText("Kept by Home lab")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Addresses" })).toBeVisible();
  await expect(tab(page, "Network")).toHaveCount(0);
  await look(page, "platform-overview");
  await tab(page, "Logs").click();
  await expect(page.getByRole("log")).toBeVisible();

  // Backups are the platform's.
  await tab(page, "Backups").click();
  await page.getByRole("button", { name: "Back up now" }).click();
  await page.getByRole("button", { name: "Backup actions" }).first().click({ timeout: 60_000 });
  await expect(page.getByRole("menuitem", { name: "Download" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await look(page, "platform-backups");

  // A change is proposed, taken back, proposed again.
  await tab(page, "Settings").click();
  await expect(page.getByText("Start with this computer")).toHaveCount(0);
  await expect(page.getByLabel("On port")).toHaveCount(0);
  for (const again of [false, true]) {
    await page.getByLabel("Memory (MB)").fill("768");
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(page.getByText("The change waits for approval on Home lab")).toBeVisible();
    if (!again) {
      await look(page, "platform-app-settings");
      await page.getByRole("button", { name: "Take back" }).click();
      await expect(page.getByText("The change waits for approval on Home lab")).toHaveCount(0);
      await expect(page.getByLabel("Memory (MB)")).not.toHaveValue("768");
    }
  }
  mock.approveAll();
  await expect.poll(() => workload().workload.containers[0]!.resources.memory_mb, { timeout: 30_000 }).toBe(768);
  await badge(page, "Running");

  // The list says where, and an outage is no failure.
  await page.goto("/applications/");
  await expect(page.getByRole("columnheader", { name: "Runs on" })).toBeVisible();
  await look(page, "platform-list");
  const port = Number(new URL(mock.url).port);
  await mock.close();
  await badge(page, "Connection lost");
  await expect(page.getByText(/What runs there keeps running/)).toBeVisible();
  await look(page, "platform-offline");
  await mock.listen(port);
  await badge(page, "Running");

  // Only CraftPanel lets go; it stays there.
  await page.getByRole("link", { name: "MariaDB" }).click();
  await tab(page, "Settings").click();
  await page.getByRole("button", { name: "Delete application" }).click();
  await page.getByRole("switch", { name: "Only remove it from CraftPanel" }).click();
  await dialog.getByRole("textbox").fill("MariaDB");
  await look(page, "platform-delete");
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByText("No applications yet")).toBeVisible();
  expect(workload().workload.desired_state).toBe("running");

  expect(mock.violations).toEqual([]);
  expect(errors).toEqual([]);
});
