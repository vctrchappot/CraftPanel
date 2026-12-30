import { expect, type Page } from "@playwright/test";

export const tab = (page: Page, name: string) => page.getByRole("navigation", { name: "Application sections" }).getByRole("link", { name, exact: true });
export const running = (page: Page) => expect(page.getByRole("main").getByText("Running", { exact: true }).first()).toBeVisible({ timeout: 90_000 });

/** The page in both themes on a phone and a desktop; nothing may stick out. */
export async function look(page: Page, name: string) {
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(250);
      await page.screenshot({ path: `test-results/screens/app-${name}-${width}-${theme}.png`, fullPage: true });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${name} at ${width}px`).toBeLessThanOrEqual(0);
  }
}

/** Signs in through the API and leaves the session where the dashboard keeps it. Returns what went wrong in the browser. */
export async function signIn(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  const { setupRequired } = await (await page.request.get("/api/auth/state")).json();
  const login = await page.request.post(setupRequired ? "/api/auth/setup" : "/api/auth/login", { data: { username: "owner", password: "e2e-password-123" } });
  expect(login.ok()).toBe(true);
  await page.goto("/login/");
  await page.evaluate((token) => { localStorage.setItem("cp-session", token); localStorage.setItem("theme", "system"); }, (await login.json()).csrfToken);
  return errors;
}

/** Leaves nothing behind in Docker. */
export async function remove(page: Page) {
  const id = new URL(page.url()).searchParams.get("id")!;
  const headers = { "x-csrf-token": await page.evaluate(() => localStorage.getItem("cp-session")!) };
  expect((await page.request.delete(`/api/applications/${id}?backup=0`, { headers })).ok()).toBe(true);
}
