import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";

const run = promisify(execFile);

/** A tunnel program to run: the system's OpenSSH client, or one CraftPanel stored in its tunnels folder. */
export interface TunnelSpec {
  program: string;
  /** `{file:name}` stands for the path of a private file below. */
  args: string[];
  /** Written to the program's input once it runs. */
  input?: string;
  /** Private files (keys), readable by this account only and deleted when the tunnel closes. */
  files?: Record<string, string>;
  /** Lines containing one of these texts outlive the short output history. */
  keep?: string[];
}

export interface TunnelLine { text: string; err: boolean }

export interface TunnelProcess {
  id: string;
  /** Chosen by whoever opened it, to recognise an unchanged tunnel later. */
  key: string;
  openedAt: number;
  running: boolean;
  /** Set once it ended: the exit code, or why it could not start ("ENOENT": the program is missing). */
  exit: { code: number | null; error: string | null } | null;
  lines: TunnelLine[];
}

export interface TunnelRunner extends EventEmitter<{ line: [id: string, line: TunnelLine]; exit: [process: TunnelProcess] }> {
  list(): TunnelProcess[];
  /** Fails while a tunnel with this id is running. */
  open(id: string, key: string, spec: TunnelSpec): Promise<void>;
  close(id: string): Promise<void>;
}

const RECENT_LINES = 40;
const KEPT_LINES = 5;
const MAX_LINE = 64 * 1024;
const MAX_TUNNELS = 512;
const ID = /^[a-z][a-z0-9-]{0,31}(:[A-Za-z0-9_-]{1,128})?$/;

export function validateTunnel(id: unknown, key: unknown, v: unknown): { id: string; key: string; spec: TunnelSpec } {
  const s = v as TunnelSpec | null;
  const text = (x: unknown, max: number) => typeof x === "string" && x.length <= max && !x.includes("\0");
  if (typeof id !== "string" || !ID.test(id) || !text(key, 256) || !s || typeof s !== "object" || !text(s.program, 4096) ||
      !Array.isArray(s.args) || s.args.length > 100 || !s.args.every((a) => text(a, 4096)) ||
      (s.input !== undefined && !text(s.input, 65_536)) ||
      (s.keep !== undefined && (!Array.isArray(s.keep) || s.keep.length > 8 || !s.keep.every((k) => text(k, 200)))) ||
      (s.files !== undefined && (!s.files || typeof s.files !== "object" || Object.keys(s.files).length > 4 || !Object.entries(s.files).every(([n, c]) => /^[a-z][a-z0-9._-]{0,40}$/.test(n) && text(c, 65_536)))))
    throw new Error("Invalid tunnel specification");
  return { id, key: key as string, spec: { program: s.program, args: s.args, input: s.input, files: s.files, keep: s.keep } };
}

/** Tunnel programs get the few variables they need, not CraftPanel's settings or tokens. */
function tunnelEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "Path", "HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG"];
  return Object.fromEntries(keep.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]]))) as NodeJS.ProcessEnv;
}

interface Entry {
  state: TunnelProcess;
  kept: TunnelLine[];
  recent: TunnelLine[];
  child: ChildProcessWithoutNullStreams | null;
  closing: boolean;
  ended: Promise<void>;
}

/**
 * Owns tunnel processes. The runtime service has one, so tunnels stay open while the dashboard restarts; a dashboard
 * without a runtime that supports it uses its own. It keeps the output needed to pick a tunnel up again.
 */
export class TunnelHost extends EventEmitter<{ line: [id: string, line: TunnelLine]; exit: [process: TunnelProcess] }> implements TunnelRunner {
  private entries = new Map<string, Entry>();
  private opening = new Set<string>();
  private stopped = false;

  constructor(private dataDir: string, private opts: { wrap?: () => ((file: string, args: string[]) => { file: string; args: string[] }) | null; spawn?: typeof spawn } = {}) { super(); }

  private get dir() { return path.join(path.resolve(this.dataDir), "tunnels"); }

  list(): TunnelProcess[] {
    return [...this.entries.values()].map((e) => ({ ...e.state, lines: [...e.kept, ...e.recent] }));
  }

  async open(id: string, key: string, raw: TunnelSpec) {
    const { spec } = validateTunnel(id, key, raw);
    if (this.stopped) throw new Error("The runtime is shutting down");
    if (this.entries.get(id)?.child || this.opening.has(id)) throw new Error("This tunnel is already open");
    if (this.entries.size >= MAX_TUNNELS && !this.entries.has(id)) throw new Error("Too many tunnels");
    this.opening.add(id);
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const program = await this.resolve(spec.program);
      const files = await this.writeFiles(id, spec.files ?? {});
      const args = spec.args.map((a) => a.replace(/\{file:([a-z0-9._-]+)\}/g, (all, name: string) => files.get(name) ?? all));
      if (this.stopped) throw new Error("The runtime is shutting down");
      this.launch(id, key, spec, program, args);
    } finally {
      this.opening.delete(id);
    }
  }

  /** Only OpenSSH from the PATH and programs inside CraftPanel's own tunnels folder can be started. */
  private async resolve(program: string): Promise<string> {
    if (program === "ssh") return program;
    const real = await fs.realpath(program);
    const root = await fs.realpath(this.dir);
    if (!real.startsWith(root + path.sep)) throw new Error("This program is not a tunnel program of CraftPanel");
    return real;
  }

  private filesDir(id: string) {
    return path.join(this.dir, "private", id.replace(":", "_"));
  }

  private async writeFiles(id: string, files: Record<string, string>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const dir = this.filesDir(id);
    await fs.rm(dir, { recursive: true, force: true });
    if (!Object.keys(files).length) return out;
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(dir, name);
      await fs.writeFile(file, content, { mode: 0o600, flag: "wx" });
      // OpenSSH refuses a key other accounts can read, and on Windows the data folder is shared by two of them.
      if (process.platform === "win32") await restrictToCurrentUser(file);
      out.set(name, file);
    }
    return out;
  }

  private launch(id: string, key: string, spec: TunnelSpec, program: string, args: string[]) {
    const wrapped = this.opts.wrap?.()?.(program, args) ?? { file: program, args };
    const child = (this.opts.spawn ?? spawn)(wrapped.file, wrapped.args, { cwd: this.dir, stdio: ["pipe", "pipe", "pipe"], env: tunnelEnv(), windowsHide: true, shell: false }) as ChildProcessWithoutNullStreams;
    let ended = () => {};
    const entry: Entry = {
      state: { id, key, openedAt: Date.now(), running: true, exit: null, lines: [] },
      kept: [], recent: [], child, closing: false, ended: new Promise((r) => (ended = r)),
    };
    this.entries.set(id, entry);
    const line = (text: string, err: boolean) => {
      if (!text || text.length > MAX_LINE) return;
      const l = { text, err };
      if (spec.keep?.some((k) => text.includes(k))) entry.kept = [...entry.kept, l].slice(-KEPT_LINES);
      else entry.recent = [...entry.recent, l].slice(-RECENT_LINES);
      if (!entry.closing) this.emit("line", id, l);
    };
    const flushOut = readLines(child.stdout, (t) => line(t, false));
    const flushErr = readLines(child.stderr, (t) => line(t, true));
    let error: string | null = null;
    child.stdin.on("error", () => undefined);
    child.on("error", (err: NodeJS.ErrnoException) => (error ??= err.code ?? err.message));
    child.once("close", (code) => {
      flushOut();
      flushErr();
      entry.child = null;
      entry.state = { ...entry.state, running: false, exit: { code, error } };
      void fs.rm(this.filesDir(id), { recursive: true, force: true }).catch(() => undefined).then(() => {
        ended();
        if (!entry.closing) this.emit("exit", { ...entry.state, lines: [...entry.kept, ...entry.recent] });
      });
    });
    if (spec.input) child.stdin.write(spec.input);
  }

  async close(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.closing = true;
    if (entry.child) {
      const child = entry.child;
      // The playit agent signs off when its input closes; the signal ends everything else.
      child.stdin.end();
      child.kill();
      const hard = setTimeout(() => child.kill("SIGKILL"), 5000);
      await entry.ended;
      clearTimeout(hard);
    }
    if (this.entries.get(id) === entry) this.entries.delete(id);
  }

  async closeAll() {
    await Promise.all([...this.entries.keys()].map((id) => this.close(id)));
  }

  /** Closes everything and refuses new tunnels. */
  async shutdown() {
    this.stopped = true;
    await this.closeAll();
  }
}

/** Splits output at line ends; the returned function hands out an unfinished last line. */
function readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): () => void {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  stream.on("data", (chunk: Buffer) => {
    const lines = (rest + decoder.write(chunk)).split(/\r?\n|\r/);
    rest = lines.pop()!;
    if (rest.length > MAX_LINE) rest = "";
    for (const l of lines) onLine(l);
  });
  return () => onLine(rest);
}

/** Removes inherited access and leaves this account as the only one. */
async function restrictToCurrentUser(file: string) {
  const system = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const { stdout } = await run(path.join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { windowsHide: true });
  const sid = /"(S-1-[\d-]+)"/.exec(stdout)?.[1];
  if (!sid) throw new Error("This account's SID could not be read");
  await run(path.join(system, "icacls.exe"), [file, "/inheritance:r", "/grant:r", `*${sid}:F`], { windowsHide: true });
}
