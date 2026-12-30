import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { applicationDefinitionSchema, applicationStatus, pinnedImage, type ApplicationDefinitionInput } from "@craftpanel/shared";
import { DockerEngine, type DeployRequest, type EngineLogLine } from "../src";

/**
 * Against a real Docker Engine: CRAFTPANEL_TEST_DOCKER=<socket> (and CRAFTPANEL_TEST_DOCKER_CLI, if `docker` isn't in
 * the PATH). Downloads two small images; everything it creates carries an instance name of its own and is removed.
 */
const socket = process.env.CRAFTPANEL_TEST_DOCKER;
const id = () => crypto.randomBytes(6).toString("hex");

describe.skipIf(!socket)("Docker Engine", () => {
  const engine = new DockerEngine({ socket: socket!, cli: process.env.CRAFTPANEL_TEST_DOCKER_CLI, instance: `test-${id()}` });
  const images: Record<string, string> = {};
  const ids: string[] = [];
  const app = () => { const i = id(); ids.push(i); return i; };
  const request = (services: Partial<ApplicationDefinitionInput["services"][number]>[], o: Partial<DeployRequest> = {}): DeployRequest => ({
    definition: applicationDefinitionSchema.parse({ services: services.map((s, i) => ({ name: i ? `s${i}` : "app", image: "busybox:1.37", stopGraceSeconds: 1, ...s })) }),
    images, volumes: { data: 1 }, secrets: {}, autoStart: true, recreate: false, ...o,
  });
  const state = async (i: string) => (await engine.list()).find((a) => a.id === i)?.services ?? [];
  const none = () => undefined;

  beforeAll(async () => {
    for (const image of ["busybox:1.37"]) {
      const { digest } = await engine.resolve(image, null);
      images[image] = pinnedImage(image, digest);
      expect((await engine.pull(images[image]!, null, none)).digest).toBe(digest);
    }
  }, 120_000);
  afterAll(async () => { for (const i of ids) { await engine.remove(i); await engine.removeVolumes(i, []); } expect(await engine.list()).toEqual([]); expect(await engine.tidy(), "helpers left behind").toBe(0); }, 120_000);

  it("describes itself and refuses unknown images", async () => {
    expect(await engine.info()).toMatchObject({ limits: true, architecture: expect.stringMatching(/arm64|amd64/) });
    await expect(engine.resolve("busybox:does-not-exist", null)).rejects.toMatchObject({ code: expect.stringMatching(/^no_image/) });
  });

  it("runs, limits, logs, measures, stops and starts", async () => {
    const i = app();
    const changes: string[] = [];
    const watch = new AbortController();
    const watching = engine.watch((x) => changes.push(x), watch.signal).catch(none);
    const script = 'echo "hello $GREETING"; cat /run/secrets/key; echo oops >&2; grep -E "NoNewPrivs|CapBnd" /proc/self/status; cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max; exec httpd -f -p 80';
    await engine.deploy(i, request([{ command: ["sh", "-c", script], env: { GREETING: "${NAME} $$1" }, secretFiles: [{ secret: "KEY", file: "key" }], ports: [{ container: 80, host: 38080, exposure: "local", web: true }], memoryMb: 64, processes: 50 }], { secrets: { NAME: "a$b", KEY: "top\nsecret\n" } }), none);
    expect(applicationStatus(await state(i), true).status).toBe("running");
    const lines: EngineLogLine[] = [];
    const stop = new AbortController();
    const following = engine.followLogs(i, 100, (l) => lines.push(l), stop.signal).catch(none);
    await expect.poll(() => lines.length, { timeout: 5000 }).toBeGreaterThanOrEqual(8);
    const out = lines.map((l) => l.text);
    expect(out).toEqual(expect.arrayContaining(["hello a$b $1", "top", "secret", "NoNewPrivs:\t1", String(64 * 1024 * 1024), "50"]));
    expect(lines.find((l) => l.text === "oops")).toMatchObject({ stream: "stderr", service: "app" });
    const bounding = BigInt(`0x${/CapBnd:\s+(\w+)/.exec(out.join("\n"))![1]}`);
    expect(bounding & (1n << 13n)).toBe(0n); // NET_RAW
    expect(bounding & (1n << 27n)).toBe(0n); // MKNOD
    expect(await engine.stats(i)).toMatchObject({ memoryLimitBytes: 64 * 1024 * 1024 });
    await engine.stop(i);
    expect(applicationStatus(await state(i), false).status).toBe("stopped");
    const before = lines.length;
    await engine.start(i);
    // The same container starts again: its new lines arrive, old ones don't come twice.
    await expect.poll(() => lines.slice(before).filter((l) => l.text.startsWith("hello")).length, { timeout: 8000 }).toBe(1);
    stop.abort(); watch.abort();
    await Promise.all([following, watching]);
    expect(changes).toContain(i);
  }, 60_000);

  it("replaces containers when a secret changes, and reports failures", async () => {
    const i = app();
    const services = [{ command: ["sleep", "1000"], secretFiles: [{ secret: "KEY", file: "key" }] }];
    await engine.deploy(i, request(services, { secrets: { KEY: "1" } }), none);
    const first = (await state(i))[0]!.startedAt;
    await engine.deploy(i, request(services, { secrets: { KEY: "1" } }), none);
    expect((await state(i))[0]!.startedAt).toBe(first);
    await engine.deploy(i, request(services, { secrets: { KEY: "2" }, recreate: true }), none);
    expect((await state(i))[0]!.startedAt).not.toBe(first);
    const [x, y, z] = [app(), app(), app()];
    await expect(engine.deploy(x, request([{ command: ["/no/such/program"] }]), none)).rejects.toMatchObject({ code: "bad_command" });
    await engine.deploy(z, request([{ command: ["sleep", "1000"], ports: [{ container: 1, host: 38081, exposure: "network" }] }]), none);
    await expect(engine.deploy(y, request([{ command: ["sleep", "1000"], ports: [{ container: 1, host: 38081, exposure: "network" }] }]), none)).rejects.toMatchObject({ code: "port_in_use", message: "Port 38081 is already in use on this computer" });
  }, 60_000);

  it("moves a volume with owners and modes into a new generation", async () => {
    const i = app();
    const volumes = [{ name: "data", path: "/data" }];
    await engine.deploy(i, request([{ command: ["sh", "-c", "chown 999:998 /data; chmod 700 /data; echo hi > /data/f; ln -s /etc/passwd /data/l; chown 5:6 /data/f; sleep 1000"], volumes }]), none);
    await new Promise((r) => setTimeout(r, 500));
    await engine.stop(i);
    const image = images["busybox:1.37"]!;
    await engine.importVolume(i, "data", 2, image, await engine.exportVolume(i, "data", 1, image));
    await expect(engine.importVolume(i, "data", 2, image, await engine.exportVolume(i, "data", 1, image))).rejects.toMatchObject({ code: "conflict" });
    await engine.deploy(i, request([{ command: ["sh", "-c", "stat -c '%u:%g %a %n' /data /data/f; cat /data/f; readlink /data/l; sleep 1000"], volumes }], { volumes: { data: 2 } }), none);
    const lines: string[] = [];
    const stop = new AbortController();
    const f = engine.followLogs(i, 100, (l) => lines.push(l.text), stop.signal).catch(none);
    await expect.poll(() => lines, { timeout: 5000 }).toEqual(["999:998 700 /data", "5:6 644 /data/f", "hi", "/etc/passwd"]);
    stop.abort(); await f;
  }, 60_000);
});
