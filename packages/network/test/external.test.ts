import { describe, expect, it } from "vitest";
import { EXTERNAL_SERVICES, ExternalChecker } from "../src/index";

const NOW = 1_800_000_000_000;
const online = (asked = NOW) => ({ online: true, retrieved_at: asked, expires_at: asked + 60_000, version: { name_clean: "Paper 1.21.4" }, motd: { clean: "Hi\nthere" }, players: { online: 2, max: 20 } });

function setup(reply: (url: string) => Response | Promise<Response>) {
  const state = { now: NOW, calls: [] as { url: string; at: number; agent: string }[] };
  const checker = new ExternalChecker({
    userAgent: "CraftPanel/test",
    spacingMs: 0,
    now: () => state.now,
    fetch: (async (url: string, init: RequestInit) => {
      state.calls.push({ url, at: Date.now(), agent: (init.headers as Record<string, string>)["user-agent"]! });
      return reply(url);
    }) as unknown as typeof fetch,
  });
  return { state, checker };
}

describe("external status services", () => {
  it("reads both services", async () => {
    const { state, checker } = setup((url) =>
      Response.json(url.includes("mcstatus.io") ? online() : { online: true, version: "1.21.4", motd: { clean: ["Hi", "there"] }, players: { online: 2, max: 20 }, debug: { cachetime: NOW / 1000 - 200, cacheexpire: NOW / 1000 + 100 } }));
    expect(await checker.ask("mcstatus", "play.example.com:25570")).toEqual({ online: true, checkedAt: NOW, expiresAt: NOW + 60_000, version: "Paper 1.21.4", motd: "Hi\nthere", players: { online: 2, max: 20 } });
    expect(await checker.ask("mcsrvstat", "play.example.com:25570")).toEqual({ online: true, checkedAt: NOW - 200_000, expiresAt: NOW + 100_000, version: "1.21.4", motd: "Hi\nthere", players: { online: 2, max: 20 } });
    expect(state.calls.map((c) => c.url)).toEqual(["https://api.mcstatus.io/v2/status/java/play.example.com%3A25570", "https://api.mcsrvstat.us/3/play.example.com%3A25570"]);
    // mcsrvstat.us refuses requests without one.
    expect(state.calls.every((c) => c.agent === "CraftPanel/test")).toBe(true);
  });

  it("asks once while the service would repeat its answer", async () => {
    const { state, checker } = setup(() => Response.json(online(state.now)));
    await Promise.all([checker.ask("mcstatus", "a.example"), checker.ask("mcstatus", "A.example")]);
    await checker.ask("mcstatus", "a.example");
    expect(state.calls).toHaveLength(1);
    state.now += 60_001;
    await checker.ask("mcstatus", "a.example");
    expect(state.calls).toHaveLength(2);
  });

  it("spaces requests to one service", async () => {
    const at: number[] = [];
    const checker = new ExternalChecker({ userAgent: "x", spacingMs: 40, fetch: (async () => (at.push(Date.now()), Response.json(online(Date.now())))) as unknown as typeof fetch });
    await Promise.all(["a.example", "b.example", "c.example"].map((a) => checker.ask("mcstatus", a)));
    expect(at[2]! - at[0]!).toBeGreaterThanOrEqual(75);
  });

  it("stays away after a refusal, but not from the other service, and doesn't keep failures", async () => {
    let status = 429;
    const { state, checker } = setup((url) => (url.includes("mcstatus.io") && status !== 200 ? new Response("slow down", { status, headers: { "retry-after": "120" } }) : Response.json(online(state.now))));
    await expect(checker.ask("mcstatus", "a.example")).rejects.toThrow("429");
    await expect(checker.ask("mcstatus", "b.example")).rejects.toThrow("pause");
    expect(state.calls).toHaveLength(1);
    expect((await checker.ask("mcsrvstat", "a.example")).online).toBe(true);
    state.now += 121_000;
    status = 500;
    await expect(checker.ask("mcstatus", "a.example")).rejects.toThrow("500");
    status = 200;
    expect((await checker.ask("mcstatus", "a.example")).online).toBe(true);
  });

  it("refuses nonsense and bounds the times a service gives", () => {
    for (const bad of [null, {}, { online: "yes" }, []]) for (const s of Object.values(EXTERNAL_SERVICES)) expect(() => s.read(bad, NOW)).toThrow();
    expect(EXTERNAL_SERVICES.mcstatus.read({ online: false, retrieved_at: 0, expires_at: 9e15, players: { online: -1, max: "x" } }, NOW)).toEqual({ online: false, checkedAt: NOW - 15 * 60_000, expiresAt: NOW + 60_000, version: null, motd: null, players: null });
  });
});
