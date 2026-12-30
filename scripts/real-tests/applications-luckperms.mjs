// The reason databases are here: a real Paper server whose LuckPerms stores its data in a hosted MariaDB, with the
// address and password CraftPanel's connection card gives.
//   CRAFTPANEL_DOCKER_SOCKET=/var/run/docker.sock scripts/real-tests/run.sh 19712 "$TMPDIR/cp-lp" applications-luckperms.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { BLUEPRINTS, fromBlueprint } from "../../packages/shared/src/blueprints.ts";
import { client } from "./client.mjs";

const c = client(process.argv[2]);
await c.signIn();
await c.call("PUT", "/api/applications/state", { enabled: true });
const port = (await c.call("GET", `/api/applications/port?port=${21000 + crypto.randomInt(8000)}`)).port;
const { definition, secrets } = fromBlueprint(BLUEPRINTS.find((b) => b.id === "mariadb"), { DB_PASSWORD: crypto.randomBytes(16).toString("base64url"), ROOT_PASSWORD: crypto.randomBytes(16).toString("base64url"), port: String(port) });
const app = await c.call("POST", "/api/applications", { name: "Test LuckPerms", source: "blueprint", blueprint: "mariadb", definition, secrets });
try {
  const version = process.argv[3] ?? "1.21.4";
  const server = await c.create({ name: "LuckPerms", software: "paper", mcVersion: version, memoryMb: 1024, port: port + 1000, bindAddress: "127.0.0.1" });
  const [release] = await (await fetch(`https://api.modrinth.com/v2/project/luckperms/version?loaders=["paper"]&game_versions=["${version}"]`, { headers: { "user-agent": "game-panel-test" } })).json();
  const file = release.files.find((f) => f.primary) ?? release.files[0];
  const jar = Buffer.from(await (await fetch(file.url)).arrayBuffer());
  assert.equal(crypto.createHash("sha512").update(jar).digest("hex"), file.hashes.sha512);
  await c.waitInstalled(server.id);

  for (let i = 0; ; i++) {
    const d = await c.call("GET", `/api/applications/${app.id}`);
    if (d.status === "running") break;
    assert(d.status !== "failed" && i < 240, `MariaDB is ${d.status}`);
    await c.sleep(500);
  }
  const card = Object.fromEntries((await c.call("GET", `/api/applications/${app.id}`)).connection.map((x) => [x.label, x]));
  const password = (await c.call("POST", `/api/applications/${app.id}/secrets/reveal`, { name: card.Password.secret })).value;
  const plugins = path.join((await c.server(server.id)).directory, "plugins");
  assert((await fs.stat(path.dirname(plugins))).isDirectory());
  await fs.mkdir(path.join(plugins, "LuckPerms"), { recursive: true });
  await fs.writeFile(path.join(plugins, "LuckPerms.jar"), jar);
  await fs.writeFile(path.join(plugins, "LuckPerms", "config.yml"), `storage-method: MariaDB\ndata:\n  address: ${card.Address.value}\n  database: ${card.Database.value}\n  username: ${card.User.value}\n  password: '${password}'\n`);
  const log = async (pattern, what) => {
    for (let i = 0; i < 60; i++) { if (pattern.test(JSON.stringify(await c.log(server.id)))) return; await c.sleep(500); }
    throw new Error(`${what} not in the log: ${JSON.stringify(await c.log(server.id)).slice(-3000)}`);
  };
  await c.start(server.id);
  await log(/Loading storage provider.*MARIADB/i, "the MariaDB storage");
  // LuckPerms answers in this computer's language, so only names are compared.
  await c.command(server.id, "lp creategroup keepers");
  await log(/\[LP\] keepers /, "the new group");
  // Nothing but the database holds the group now.
  await c.stop(server.id);
  assert(!(await fs.readdir(path.join(plugins, "LuckPerms"))).some((f) => /h2/i.test(f)), "LuckPerms fell back to a local file");
  await c.call("POST", `/api/applications/${app.id}/restart`);
  await c.start(server.id);
  await c.command(server.id, "lp listgroups");
  await log(/- +keepers/, "the stored group");
  await c.stop(server.id);
  console.log(`PASS LuckPerms on Paper ${version} keeps its data in the hosted MariaDB`);
} finally { await c.call("DELETE", `/api/applications/${app.id}?backup=0`); }
