import fs from "node:fs";
import path from "node:path";
import { devices, expect, test, type Page } from "@playwright/test";
import { scriptedModel } from "./model.mts";

// Every page, tab, menu and dialog of the dashboard on phones, with a real Minecraft server and an application behind it.
// Nothing may stick out of the screen, no field may make iOS zoom in, and everything must be big enough for a finger.

const SCREENS = [
  { name: "phone-320", width: 320, height: 568 },
  { name: "phone-390", width: 390, height: 844 },
  { name: "landscape-844", width: 844, height: 390 },
];
test.use({ actionTimeout: 15_000, navigationTimeout: 15_000 });
const LONG = "Friends & Family Survival with a long name 2026";
// Release lines before connected platforms have no mock; there the pages of an application are left out.
const platforms = new URL("../../packages/workloads/src/testing.ts", import.meta.url);
const mock = fs.existsSync(platforms) ? new ((await import(platforms.href)) as typeof import("../../packages/workloads/src/testing")).OrbitMock({ stepMs: 50 }) : null;
let model: Awaited<ReturnType<typeof scriptedModel>>;
test.beforeAll(async () => { await mock?.listen(); model = await scriptedModel(); });
test.afterAll(async () => { await mock?.close(); await model.close(); });

/** Runs in the page: what is wrong on this screen. */
function inspect(): string[] {
  const width = document.documentElement.clientWidth;
  const found: string[] = [];
  const name = (el: Element) => `<${el.tagName.toLowerCase()}> "${(el.getAttribute("aria-label") || el.textContent || (el as HTMLInputElement).placeholder || el.id || "").trim().replace(/\s+/g, " ").slice(0, 50)}" .${(el.getAttribute("class") ?? "").slice(0, 70)}`;
  if (document.documentElement.scrollWidth > width + 1) found.push(`the page is ${document.documentElement.scrollWidth - width} px too wide`);
  const root = document.querySelector('[role="dialog"], [role="menu"]') ?? document.body;
  const scrolls = (el: Element | null): boolean => {
    for (let p = el; p && p !== document.body; p = p.parentElement) if (getComputedStyle(p).overflowX !== "visible") return p.getBoundingClientRect().right <= width + 1;
    return false;
  };
  // Text in a font that isn't CraftPanel's, notifications included
  for (const el of document.body.querySelectorAll<HTMLElement>("*")) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim()) || el.closest("svg, script, style") || !el.checkVisibility()) continue;
    const family = getComputedStyle(el).fontFamily;
    if (!/^"?(inter|mona|geist)/i.test(family)) found.push(`foreign font ${family.slice(0, 40)}: ${name(el)}`);
  }
  for (const el of root.querySelectorAll<HTMLElement>("*")) {
    if ((el.closest("aside") && el.closest("aside")!.getBoundingClientRect().right <= 0) || el.closest("svg, [inert], [data-sonner-toaster], .leaflet-container") || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    if ((r.right > width + 1 || r.left < -1) && !scrolls(el.parentElement) && ![...el.children].some((c) => c.getBoundingClientRect().right > width + 1)) found.push(`sticks out by ${Math.round(Math.max(r.right - width, -r.left))} px: ${name(el)}`);
    if (el.matches("input:not([type=checkbox], [type=radio], [type=range], [type=color], [type=file]), textarea, select") && parseFloat(getComputedStyle(el).fontSize) < 16) found.push(`makes iOS zoom in: ${name(el)}`);
    if (el.matches('button, [role="menuitem"], [role="tab"], nav a, select, input:not([type=checkbox], [type=radio], [type=range], [type=file])')) {
      // What `::after` adds around a small control counts as well.
      const after = getComputedStyle(el, "::after");
      const more = after.content !== "none" && after.position === "absolute" ? Math.max(0, -parseFloat(after.top) || 0) + Math.max(0, -parseFloat(after.bottom) || 0) : 0;
      if (r.height + more < 31.5) found.push(`only ${Math.round(r.height + more)} px high: ${name(el)}`);
    }
  }
  // Controls cut off by a frame around them, or lying on top of each other
  const controls = [...root.querySelectorAll<HTMLElement>("button, a, input, select, textarea")].filter((el) => !el.closest("aside, [inert], [data-sonner-toaster], .leaflet-container") && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && el.getBoundingClientRect().width > 2);
  const floating = (el: Element | null) => { for (let p = el; p && p !== root; p = p.parentElement) if (["absolute", "fixed", "sticky"].includes(getComputedStyle(p).position)) return true; return false; };
  const inRow = (el: Element) => { for (let p = el.parentElement; p && p !== root; p = p.parentElement) if (["auto", "scroll"].includes(getComputedStyle(p).overflowX) && p.scrollWidth > p.clientWidth + 1) return true; return false; };
  const still = controls.filter((el) => !floating(el) && !inRow(el));
  for (const el of still) {
    const r = el.getBoundingClientRect();
    for (let p = el.parentElement; p && p !== root; p = p.parentElement) if (["hidden", "clip"].includes(getComputedStyle(p).overflowX) && r.right > p.getBoundingClientRect().right + 2) { found.push(`cut off by ${Math.round(r.right - p.getBoundingClientRect().right)} px: ${name(el)}`); break; }
  }
  still.forEach((a, i) => {
    const x = a.getBoundingClientRect();
    for (const b of still.slice(i + 1)) {
      if (a.contains(b)) continue;
      const y = b.getBoundingClientRect();
      if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > 3 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 3) found.push(`covered: ${name(a)} by ${name(b)}`);
    }
  });
  return [...new Set(found)];
}

/** Signs in, creates a Paper server that runs and has content everywhere, and an application on a platform. */
async function fill(page: Page) {
  const auth = await page.request.post("/api/auth/setup", { data: { username: "owner_with_a_very_long_name_2026", password: "e2e-password-123" } });
  expect(auth.ok(), await auth.text()).toBe(true);
  const token = (await auth.json()).csrfToken as string;
  const call = async (method: string, url: string, data?: unknown) => {
    const r = await page.request.fetch(url, { method, headers: { "x-csrf-token": token }, ...(data === undefined ? {} : { data }) });
    expect(r.ok(), `${method} ${url}: ${r.status()} ${await r.text()}`).toBe(true);
    return r.status() === 204 ? null : r.json().catch(() => null);
  };
  const until = async (what: string, ok: () => Promise<unknown>) => expect.poll(async () => !!(await ok()), { message: what, timeout: 8 * 60_000, intervals: [1000] }).toBe(true);

  const server = await call("POST", "/api/servers", { name: LONG, software: "paper", mcVersion: "1.21.4", memoryMb: 1536, port: Number(process.env.E2E_PORT ?? 8090) + 17500, acceptEula: true, onlineMode: false });
  const id = (server.id ?? server.server?.id) as string;
  await until("the server is installed", async () => (await call("GET", `/api/servers/${id}`)).installState === "installed");
  await call("POST", `/api/servers/${id}/start`, {});
  await until("the server runs", async () => (await call("GET", `/api/servers/${id}`)).status === "running");
  return { id, token, call, until };
}

test("nothing is cut off, too small or zooms on a phone", async ({ page, browser, browserName, baseURL }) => {
  const { id, token, call } = await fill(page);
  await page.addInitScript((t) => localStorage.setItem("cp-session", t), token);

  // The same steps a person takes for the parts that have no simple API call.
  await call("POST", `/api/servers/${id}/backups`, {});
  await page.goto("/settings/?tab=applications");
  await page.getByRole("switch", { name: "Applications" }).click();
  let app = "";
  if (mock) {
    await page.getByRole("button", { name: "Connect" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name").fill("Home lab");
    await dialog.getByLabel("Address").fill(mock.url);
    await dialog.getByLabel("Credential").fill(mock.credential);
    await dialog.getByRole("button", { name: "Connect" }).click();
    await expect(page.getByText("Connected", { exact: true }).first()).toBeVisible();
    await page.goto("/applications/new/");
    await page.getByRole("button", { name: "Create application" }).click();
    await expect(page).toHaveURL(/\/application\/\?id=/, { timeout: 30_000 });
    mock.approveAll();
    await expect(page.getByRole("main").getByText("Running", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    app = new URL(page.url()).searchParams.get("id")!;
  }

  const pages: string[] = [
    "/", "/servers/", "/servers/new/", "/applications/", "/applications/new/", "/activity/", "/backups/",
    ...["account", "users", "backups", "access", "network", "applications", "notifications", "assistant", "java", "audit", "about"].map((t) => `/settings/?tab=${t}`),
    ...["overview", "console", "players", "worlds", "plugins", "files", "backups", "automation", "performance", "settings", "network"].map((t) => `/server/?id=${id}&tab=${t}`),
    ...(app ? ["overview", "logs", "backups", "automation", "settings"] : []).map((t) => `/application/?id=${app}&tab=${t}`),
  ];
  // A phone with a finger: one page for all sizes, so the server's request limit isn't in the way.
  const { defaultBrowserType: _, ...iphone } = devices["iPhone 15"];
  const context = await browser.newContext({ ...iphone, baseURL, colorScheme: "dark" });
  await context.addCookies(await page.context().cookies());
  await context.addInitScript((t) => { localStorage.setItem("cp-session", t); localStorage.setItem("theme", "system"); }, token);
  // Files of the dashboard (and Next's prefetching) come from disk: a real browser caches them, this many page loads would hit the server's request limit.
  await context.route((url) => !url.pathname.startsWith("/api/"), (route) => {
    if (route.request().resourceType() === "document") return route.continue();
    const { pathname } = new URL(route.request().url());
    const file = path.resolve("apps/api/dist/web", `.${pathname}${pathname.endsWith("/") ? "index.html" : ""}`);
    return fs.existsSync(file) ? route.fulfill({ path: file }) : route.continue();
  });
  // The same goes for the API: what never changes here is asked once, and a refusal for too many requests is waited out.
  const constant = new Map<string, { status: number; body: string }>();
  await context.route((url) => url.pathname.startsWith("/api/") && url.pathname !== "/api/ws", async (route) => {
    const { pathname, search } = new URL(route.request().url());
    const keep = route.request().method() === "GET" && /^\/api\/(updates|updates\/whats-new|assistant|applications\/state)$/.test(pathname);
    const known = keep && constant.get(pathname + search);
    if (known) return route.fulfill({ ...known, contentType: "application/json" });
    try {
      let answer = await route.fetch();
      while (answer.status() === 429) { await new Promise((r) => setTimeout(r, 3000)); answer = await route.fetch(); }
      if (keep && answer.ok()) constant.set(pathname + search, { status: answer.status(), body: await answer.text() });
      await route.fulfill({ response: answer });
    } catch { /* the page has moved on */ }
  });
  const out = new Map<string, string[]>();
  const report = (where: string, what: string) => out.set(what, [...(out.get(what) ?? []), where]);
  let shots = 0;
  const visit = async (urls: string[], rest = async (_: { p: Page; check: (where: string) => Promise<void> }) => {}) => {
    const p = await context.newPage();
    // WebKit calls a request that a page change interrupts an access control error.
    p.on("pageerror", (e) => { if (!e.message.includes("due to access control checks")) report(p.url(), e.message); });
    const layer = p.locator('[role="dialog"], [role="menu"]').first();
    const check = async (where: string, screens = SCREENS) => {
      const file = `${String(++shots).padStart(3, "0")}-${where.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 80) || "home"}`;
      for (const { name, width, height } of screens) {
        await p.setViewportSize({ width, height });
        await p.waitForTimeout(120);
        let wrong = await p.evaluate(inspect);
        // An open menu follows a new screen size a moment later, on a busy computer noticeably so. What is really wrong stays wrong.
        if (wrong.length) { await p.waitForTimeout(1000); wrong = await p.evaluate(inspect); }
        for (const x of wrong) report(`${name} ${where}`, x);
        await p.screenshot({ path: `test-results/screens/mobile/${browserName}/${name}/${file}.png`, scale: "css", fullPage: !(await layer.isVisible()) });
      }
      await p.setViewportSize(SCREENS[1]);
    };
    /** Opens every menu, and every dialog behind a button whose name ends in "…" or starts like one. */
    const openers = async (where: string) => {
      const main = p.getByRole("main");
      const buttons = main.locator('button[aria-haspopup="menu"]').or(main.getByRole("button", { name: /…$|^(Access|Connect|Import|Folder|Reinstall|Set up|Edit|Add|New)\b(?! server$| application$| port$| variable$| folder$| to )/ })).and(p.locator(":visible"));
      const seen = new Set<string>();
      for (let i = 0, n = Math.min(await buttons.count(), 25); i < n; i++) {
        const b = buttons.nth(i);
        const label = ((await b.getAttribute("aria-label", { timeout: 1000 }).catch(() => null)) ?? (await b.textContent({ timeout: 1000 }).catch(() => "")) ?? "").trim();
        if (!label || seen.has(label.replace(/^(Actions for) .*/, "$1")) || !(await b.isEnabled({ timeout: 1000 }).catch(() => false))) continue;
        seen.add(label.replace(/^(Actions for) .*/, "$1"));
        await b.click({ timeout: 2000 }).catch(() => undefined);
        if (await layer.waitFor({ timeout: 600 }).then(() => true, () => false)) {
          await check(`${where} > ${label}`);
          await p.keyboard.press("Escape");
          await layer.waitFor({ state: "hidden", timeout: 2000 }).catch(() => undefined);
        }
      }
    };
    for (const url of urls) {
      await p.goto(url);
      await p.getByRole("main").waitFor();
      await expect(p.locator("main .animate-pulse.bg-muted")).toHaveCount(0, { timeout: 8_000 }).catch(() => undefined);
      await p.waitForTimeout(200);
      const where = url.replace(id, "").replace(app || "-", "");
      await check(where);
      await openers(where);
      // Tabs inside a page that have no address of their own.
      if (url.startsWith("/settings/")) continue;
      const inner = p.getByRole("main").getByRole("tablist").first().getByRole("tab");
      for (let i = 1; i < (await inner.count()); i++) {
        await inner.nth(i).click({ timeout: 3000 }).catch(async () => { report(where, `can't be tapped: tab ${i + 1}`); await inner.nth(i).press("Enter"); });
        await p.waitForTimeout(400);
        const name = `${where} ${(await inner.nth(i).textContent())?.trim()}`;
        await check(name);
        await openers(name);
      }
    }
    await rest({ p, check });
  };
  // Three pages side by side; a third each keeps the check short without hitting the request limit.
  const server = pages.filter((x) => x.startsWith("/server/"));
  const others = pages.filter((x) => !x.startsWith("/server/"));
  await Promise.all([visit(server.filter((_, i) => i % 2)), visit(server.filter((_, i) => !(i % 2))), visit(others)]);
  await visit([], async ({ p, check }) => {
    // The steps of the server wizard
    await p.goto("/servers/new/");
    await p.getByLabel("Server name").fill(LONG);
    for (let i = 0; i < 8; i++) {
      const next = p.getByRole("button", { name: "Continue" });
      if (!(await next.isVisible()) || !(await next.isEnabled())) break;
      await next.click();
      await p.waitForTimeout(700);
      await check(`wizard step ${i + 2}`);
    }
    await p.goto("/");
    await p.getByRole("banner").getByRole("button", { name: "Search" }).click();
    await check("search");
    await p.keyboard.press("Escape");
    await p.goto("/");
    await p.getByRole("button", { name: "Toggle navigation" }).click();
    await p.waitForTimeout(300);
    await check("navigation");

    // The assistant last: once it is on, its panel is part of every page.
    await call("PUT", "/api/assistant/settings", { ...(await call("GET", "/api/assistant/settings")), enabled: true, provider: "openai-compatible", model: "scripted", baseUrl: model.url, apiKey: "" });
    constant.clear();
    await p.goto(`/server/?id=${id}`);
    await p.getByRole("main").waitFor();
    const panel = p.getByRole("dialog", { name: "AI assistant" });
    await p.getByRole("banner").getByRole("button", { name: /^Ask the/ }).click();
    await expect(panel).toBeInViewport({ ratio: 0.99 });
    await check("assistant");
    const ask = async (text: string) => { await panel.getByLabel("Message to the assistant").fill(text); await panel.getByRole("button", { name: "Send" }).click(); };
    await ask("What runs here?");
    await expect(panel.getByRole("table")).toBeVisible({ timeout: 20_000 });
    await expect(panel.getByText("Copy answer").first()).toBeVisible();
    await expect(panel.getByRole("columnheader", { name: "Memory" })).toBeVisible();
    await expect(panel.getByText("|")).toHaveCount(0);
    await check("assistant answer");
    await panel.getByRole("button", { name: /^Thought/ }).first().click();
    await panel.getByRole("button", { name: /^List servers/ }).click();
    await expect(panel.getByText(`name: ${LONG}`)).toBeVisible();
    await check("assistant steps");
    await ask("Why so slow?");
    // Thoughts are read while they come, and the panel stays at its end.
    await expect(panel.getByText("compare the numbers")).toBeInViewport({ timeout: 10_000 });
    await expect(panel.getByText("It is fine.")).toBeInViewport({ timeout: 10_000 });
    await expect(panel.getByText("compare the numbers")).not.toBeInViewport();
    // Afterwards only its first lines are shown, until one asks for all of it.
    await panel.getByRole("button", { name: /^Thought/ }).last().click();
    await panel.getByRole("button", { name: /^I start with/ }).click();
    await expect(panel.getByText("I start with the status").last()).toBeInViewport();
    await expect(panel.getByText("compare the numbers")).not.toBeInViewport();
    await check("assistant long thought");
    await panel.getByRole("button", { name: "Show all" }).click();
    await check("assistant whole thought");
    await panel.getByRole("button", { name: "Show less" }).click();
    await ask("Please restart it");
    await expect(panel.getByRole("button", { name: "Approve" })).toBeInViewport({ timeout: 10_000 });
    await check("assistant approval");
    await panel.getByRole("button", { name: "Decline" }).click();
    await expect(panel.getByText("Done, it restarts now.")).toBeVisible({ timeout: 10_000 });
    await context.clearCookies();
    await p.goto("/login/");
    await p.getByLabel("Username").waitFor();
    await check("sign-in");
  });
  await context.unrouteAll({ behavior: "ignoreErrors" });
  await context.close();

  const list = [...out].map(([what, where]) => `${what}\n    ${where.slice(0, 3).join("\n    ")}${where.length > 3 ? `\n    and ${where.length - 3} more` : ""}`);
  expect(list.join("\n"), `${list.length} problems`).toBe("");
});
