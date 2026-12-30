import { describe, expect, it } from "vitest";
import { applicationDefinitionSchema, type ApplicationDefinitionInput } from "@craftpanel/shared";
import { buildCompose, checkRequest, importCompose, isAllowedFolder, splitWords, type DeployRequest } from "../src";

const ID = "0123456789ab";
const DIGEST = `sha256:${"a".repeat(64)}`;
const request = (service: Partial<ApplicationDefinitionInput["services"][number]> & Record<string, unknown> = {}, o: Partial<DeployRequest> = {}): DeployRequest => ({
  definition: { services: [{ name: "app", image: "nginx:1", ...service }] } as never,
  images: { "nginx:1": `docker.io/library/nginx@${DIGEST}` }, volumes: {}, secrets: {}, autoStart: true, recreate: false, ...o,
});
const built = (r: DeployRequest, folders: string[] = []) => {
  const { file, env } = buildCompose(ID, "test", checkRequest(ID, r, folders));
  return { app: JSON.parse(file).services.app, file: JSON.parse(file), env, text: file };
};

describe("deployment policy", () => {
  it("always writes the protections", () => {
    const { app } = built(request());
    expect(app).toMatchObject({
      security_opt: ["no-new-privileges:true"], cap_drop: ["NET_RAW", "MKNOD"], mem_limit: "512m", memswap_limit: "512m", pids_limit: 512,
      logging: { driver: "local" }, image: `docker.io/library/nginx@${DIGEST}`,
    });
    for (const key of ["privileged", "devices", "network_mode", "pid", "ipc", "container_name"]) expect(app).not.toHaveProperty(key);
  });

  it.each([
    ["privileged", { privileged: true }], ["devices", { devices: ["/dev/sda"] }], ["host network", { networkMode: "host" }], ["pid", { pid: "host" }],
    ["security options", { securityOpt: ["seccomp=unconfined"] }], ["SYS_ADMIN", { capAdd: ["SYS_ADMIN"] }], ["ALL capabilities", { capAdd: ["ALL"] }],
    ["a service with a path", { name: "../x" }], ["a relative mount", { volumes: [{ name: "data", path: "data" }] }], ["dots in a mount", { volumes: [{ name: "data", path: "/a/../../etc" }] }],
    ["a mount with options", { volumes: [{ name: "data", path: "/a:rw" }] }], ["an option as image", { image: "--privileged" }],
  ] as [string, Record<string, unknown>][])("refuses %s", (_, service) => {
    expect(() => checkRequest(ID, request(service), ["/"])).toThrow();
  });

  it("refuses images that aren't pinned or are another image", () => {
    expect(() => checkRequest(ID, request({}, { images: { "nginx:1": "nginx:1" } }), [])).toThrow(/pinned/);
    expect(() => checkRequest(ID, request({}, { images: { "nginx:1": `docker.io/evil/nginx@${DIGEST}` } }), [])).toThrow(/not a version/);
    expect(() => checkRequest(ID, request({}, { images: {} }), [])).toThrow(/pinned/);
    expect(() => checkRequest("../../etc", request(), [])).toThrow();
  });

  it("allows only folders of the administrator", () => {
    const folder = (source: string) => request({ hostFolders: [{ source, path: "/data" }] });
    expect(() => checkRequest(ID, folder("/srv/media"), [])).toThrow(/not allowed/);
    expect(() => checkRequest(ID, folder("/srv/mediathek"), ["/srv/media"])).toThrow(/not allowed/);
    expect(() => checkRequest(ID, folder("/srv/media/../../etc"), ["/srv/media"])).toThrow();
    expect(built(folder("/srv/media/films"), ["/srv/media"]).app.volumes).toEqual([{ type: "bind", source: "/srv/media/films", target: "/data", read_only: true, bind: { create_host_path: false } }]);
    expect(isAllowedFolder("/etc", ["/"])).toBe(false);
  });

  it("hands over secrets and keeps every dollar sign", () => {
    const { app, env, text } = built(request({ env: { A: "x${PW}", B: "5$$", C: "$${PW}" }, command: ["echo", "$HOME"], secretFiles: [{ secret: "KEY", file: "key" }] }, { secrets: { PW: "a$b${c}", KEY: "file-secret" } }));
    // Compose turns $$ back into $.
    expect(app.environment).toEqual({ A: "xa$$b$${c}", B: "5$$", C: "$${PW}" });
    expect(app.command).toEqual(["echo", "$$HOME"]);
    expect(env).toEqual({ CP_SECRET_0: "file-secret" });
    expect(text).not.toContain("file-secret");
    expect(() => built(request({ env: { A: "${PW}" } }))).toThrow(/PW is not set/);
  });

  it("publishes ports as chosen and names volumes by generation", () => {
    const { app, file } = built(request({
      ports: [{ container: 80, host: 8081, exposure: "local" }, { container: 53, protocol: "udp", host: 5300, exposure: "network" }, { container: 9000 }],
      volumes: [{ name: "data", path: "/data" }],
    }, { volumes: { data: 3 } }));
    expect(app.ports).toEqual([{ target: 80, published: "8081", protocol: "tcp", mode: "host", host_ip: "127.0.0.1" }, { target: 53, published: "5300", protocol: "udp", mode: "host" }]);
    expect(file.volumes).toEqual({ data: { name: `craftpanel-${ID}-data-3`, external: true } });
    expect(() => built(request({ volumes: [{ name: "data", path: "/data" }] }))).toThrow(/generation/);
  });
});

const yaml = (service: string, rest = "") => `services:\n  app:\n    image: nginx:1\n${service.split("\n").map((l) => `    ${l}`).join("\n")}\n${rest}`;

describe("compose import", () => {
  it("takes over a typical file", () => {
    const r = importCompose(`
name: blog
services:
  db:
    image: mariadb:11
    restart: always
    environment:
      MARIADB_ROOT_PASSWORD: \${ROOT_PW}
      MARIADB_DATABASE: \${DB:-blog}
      PRICE: 5$$
    volumes: [db:/var/lib/mysql]
    healthcheck: { test: ["CMD", "healthcheck.sh", "--connect"], interval: 1m30s, retries: 5 }
  web:
    image: wordpress
    depends_on: { db: { condition: service_healthy } }
    environment: [ "HOST=db", "TOKEN" ]
    ports: ["8080:80", "127.0.0.1:8443:443/tcp", "7000-7002:7000-7002/udp"]
    volumes: ["./content:/var/www/html", "/srv/media:/media:ro"]
    command: sh -c "echo 'a b' && run"
    deploy: { resources: { limits: { memory: 1g, cpus: "0.5" } } }
volumes: { db: }
`);
    expect(r.problems).toEqual([]);
    expect(r.name).toBe("blog");
    expect(r.needs).toEqual(["ROOT_PW", "TOKEN"]);
    const [db, web] = r.definition!.services;
    expect(db).toMatchObject({ name: "db", env: { MARIADB_ROOT_PASSWORD: "${ROOT_PW}", MARIADB_DATABASE: "blog", PRICE: "5$$" }, volumes: [{ name: "db", path: "/var/lib/mysql" }], healthcheck: { interval: 90, retries: 5 } });
    expect(web).toMatchObject({ env: { HOST: "db", TOKEN: "${TOKEN}" }, memoryMb: 1024, cpuPercent: 50, dependsOn: [{ service: "db", condition: "healthy" }], command: ["sh", "-c", "echo 'a b' && run"], hostFolders: [{ source: "/srv/media", path: "/media", readOnly: true }], volumes: [{ name: "content" }] });
    expect(web!.ports.map((p) => `${p.exposure} ${p.host}:${p.container}/${p.protocol}`)).toEqual(["network 8080:80/tcp", "local 8443:443/tcp", "network 7000:7000/udp", "network 7001:7001/udp", "network 7002:7002/udp"]);
  });

  it.each([
    ["privileged: true", /full control/], ["network_mode: host", /network of its own/], ["pid: host", /processes/], ["ipc: host", /memory/], ["userns_mode: host", /namespace/],
    ["devices: [/dev/kvm]", /devices/], ["cap_add: [SYS_ADMIN]", /SYS_ADMIN/], ["cap_add: [ALL]", /ALL/], ["security_opt: [apparmor=unconfined]", /protection/],
    ["volumes: [/var/run/docker.sock:/var/run/docker.sock]", /Docker itself/], ["volumes: [/run:/host]", /Docker itself/], ["use_api_socket: true", /Docker itself/], ["provider: { type: x }", /run programs/],
    ["build: .", /doesn't build/], ["env_file: /etc/shadow", /can't be included/], ["extends: { file: /etc/passwd, service: a }", /can't be included/],
    ["volumes: [{ type: bind, source: /a, target: /b, bind: { propagation: shared } }]", /propagation/], ["something_new: 1", /not supported/], ["runtime: evil", /runtime/],
    ["deploy: { resources: { reservations: { devices: [{ driver: nvidia }] } } }", /devices/], ["volumes: ['a:/b:shared']", /options/], ["cgroup_parent: x", /control group/],
  ])("refuses %s and names the line", (service, message) => {
    const r = importCompose(yaml(service));
    expect(r.definition).toBeNull();
    expect(r.problems[0]!.message).toMatch(message);
    expect(r.problems[0]!.line).toBe(4);
  });

  it("refuses what reaches out through top-level keys, anchors and merges", () => {
    expect(importCompose(yaml("volumes: [d:/d]", "volumes: { d: { driver: local, driver_opts: { type: none, o: bind, device: /etc } } }")).problems[0]!.message).toMatch(/driver_opts/);
    expect(importCompose(yaml("volumes: [d:/d]", "volumes: { d: { external: true } }")).definition).toBeNull();
    expect(importCompose(yaml("init: true", "include: [/etc/x.yaml]")).definition).toBeNull();
    expect(importCompose(yaml("networks: [n]", "networks: { n: { external: true } }")).definition).toBeNull();
    expect(importCompose("x-a: &a { privileged: true }\nservices:\n  app:\n    <<: *a\n    image: nginx\n").problems[0]!.message).toMatch(/full control/);
  });

  it("survives broken and hostile files", () => {
    for (const text of ["", "a: [", "services: 5", "- a", "services:\n  a:\n  b: 1", "services: { app: { image: [1] } }", "services: { __proto__: { image: x, privileged: true } }", "\u0000"]) expect(importCompose(text).definition).toBeNull();
    const bomb = "a: &a [x,x,x,x,x,x,x,x,x]\n" + "bcdefghi".split("").map((c, i) => `${c}: &${c} [${Array(9).fill("*" + "abcdefgh"[i]).join(",")}]`).join("\n");
    const t = Date.now();
    expect(importCompose(bomb).definition).toBeNull();
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it("tells about variables it can't fill in", () => {
    expect(importCompose(yaml("user: ${UID}")).problems[0]!.message).toMatch(/UID is missing/);
    expect(importCompose(yaml("user: ${UID:-1000}")).definition!.services[0]!.user).toBe("1000");
  });

  it("splits commands like a shell", () => {
    expect(splitWords(`a "b c" d\\ e '' "x\\"y"`)).toEqual(["a", "b c", "d e", "", 'x"y']);
    expect(splitWords(`a "b`)).toBeNull();
  });
});

it("finds services that wait for each other", () => {
  const s = (name: string, on: string) => ({ name, image: "x", dependsOn: [{ service: on }] });
  expect(applicationDefinitionSchema.safeParse({ services: [s("a", "b"), s("b", "a")] }).success).toBe(false);
});
