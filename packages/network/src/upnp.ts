/**
 * Port forwarding through UPnP (Internet Gateway Device): finds the home router and asks it to forward a port to
 * this computer. Only used after the person switched it on for a server.
 */
import dgram from "node:dgram";
import http from "node:http";
import net from "node:net";
import { isPrivateAddress } from "./index";

export type PortProtocol = "TCP" | "UDP";

export class UpnpError extends Error {
  /** "no-router", "unreachable" or the router's UPnP error number, e.g. "718". */
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface Gateway {
  controlUrl: string;
  serviceType: string;
  /** This computer's address as the router sees it. */
  localAddress: string;
}

const SSDP = { address: "239.255.255.250", port: 1900 };
const SERVICES = ["urn:schemas-upnp-org:service:WANIPConnection:2", "urn:schemas-upnp-org:service:WANIPConnection:1", "urn:schemas-upnp-org:service:WANPPPConnection:1"];
const TARGETS = ["urn:schemas-upnp-org:device:InternetGatewayDevice:1", "urn:schemas-upnp-org:device:InternetGatewayDevice:2", ...SERVICES.slice(1)];
/** Router descriptions are a few KB; anything on the network can answer, so there is no reason to read more. */
const MAX_BODY = 64 * 1024;

function request(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string; localAddress: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: opts.method ?? "GET", headers: opts.headers, timeout: 5000, agent: false }, (res) => {
      const localAddress = res.socket.localAddress ?? "";
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) req.destroy(new Error("answer too long"));
        else chunks.push(c);
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), localAddress: localAddress.replace(/^::ffff:/, "") }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(opts.body);
  }).catch((err) => {
    throw new UpnpError("unreachable", `The router did not answer: ${(err as Error).message}`);
  }) as Promise<{ status: number; body: string; localAddress: string }>;
}

/** The text of the first element with this name, whatever its namespace prefix. */
function tag(xml: string, name: string): string | null {
  const wanted = name.toLowerCase();
  for (let at = xml.indexOf("<"); at >= 0; at = xml.indexOf("<", at + 1)) {
    const head = /^<(?:[\w-]{1,40}:)?([\w-]{1,60})[\s>]/.exec(xml.slice(at, at + 110));
    if (head?.[1]!.toLowerCase() !== wanted) continue;
    const open = xml.indexOf(">", at);
    const end = xml.indexOf("<", open);
    if (open < 0 || end < 0) return null;
    return xml.slice(open + 1, end).trim().replace(/&amp;/g, "&");
  }
  return null;
}

/** The port-forwarding service in a router's description, with its address on that same router. */
export function parseGateway(xml: string, location: string): { controlUrl: string; serviceType: string } | null {
  const services = xml.split(/<service>/i).slice(1, 100).map((part) => part.split(/<\/service>/i, 1)[0]!).map((s) => ({ type: tag(s, "serviceType"), control: tag(s, "controlURL") }));
  for (const wanted of SERVICES) {
    const s = services.find((x) => x.type === wanted && x.control);
    if (!s) continue;
    const base = new URL(location);
    const url = URL.canParse(s.control!, location) ? new URL(s.control!, location) : null;
    // The description must not send requests to another machine.
    if (!url || url.protocol !== "http:" || url.hostname !== base.hostname) continue;
    return { controlUrl: url.href, serviceType: wanted };
  }
  return null;
}

/** Looks for a router that can forward ports. */
export async function findGateway(opts: { ssdp?: { address: string; port: number }; timeoutMs?: number } = {}): Promise<Gateway> {
  const to = opts.ssdp ?? SSDP;
  const locations = await new Promise<string[]>((resolve) => {
    const found = new Set<string>();
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    let settle: NodeJS.Timeout | null = null;
    const done = () => {
      clearTimeout(limit);
      if (settle) clearTimeout(settle);
      try { socket.close(); } catch { /* already closed */ }
      resolve([...found]);
    };
    const limit = setTimeout(done, opts.timeoutMs ?? 4000);
    socket.on("error", done);
    socket.on("message", (msg, from) => {
      // Anything on the network can answer, so only the answering device itself is talked to.
      const location = /^location:\s*(\S+)/im.exec(msg.toString("utf8"))?.[1];
      if (!location || !URL.canParse(location)) return;
      const u = new URL(location);
      if (u.protocol !== "http:" || u.hostname !== from.address || !isPrivateAddress(u.hostname) || found.size >= 8) return;
      found.add(u.href);
      // A router answers several times; others may follow within a moment.
      settle ??= setTimeout(done, 700);
    });
    socket.bind(0, () => {
      for (const st of TARGETS) {
        const m = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP.address}:${SSDP.port}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`);
        socket.send(m, to.port, to.address, () => undefined);
      }
    });
  });
  for (const location of locations) {
    const res = await request(location).catch(() => null);
    const service = res?.status === 200 ? parseGateway(res.body, location) : null;
    if (service) return { ...service, localAddress: res!.localAddress };
  }
  throw new UpnpError("no-router", locations.length ? "The router offers no port forwarding through UPnP" : "No router with UPnP answered");
}

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function soap(g: Gateway, action: string, args: Record<string, string | number> = {}): Promise<string> {
  const body = `<?xml version="1.0"?>\r\n<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${g.serviceType}">${Object.entries(args).map(([k, v]) => `<${k}>${escape(String(v))}</${k}>`).join("")}</u:${action}></s:Body></s:Envelope>`;
  const res = await request(g.controlUrl, { method: "POST", body, headers: { "content-type": 'text/xml; charset="utf-8"', "content-length": String(Buffer.byteLength(body)), soapaction: `"${g.serviceType}#${action}"`, connection: "close" } });
  if (res.status === 200) return res.body;
  const code = tag(res.body, "errorCode");
  throw new UpnpError(code ?? `http-${res.status}`, `The router refused (${tag(res.body, "errorDescription") || code || `HTTP ${res.status}`})`);
}

export interface PortMapping {
  protocol: PortProtocol;
  externalPort: number;
  internalPort: number;
  internalClient: string;
  description: string;
}

/** Who a port is forwarded to now, or null when it is free. */
export async function getMapping(g: Gateway, protocol: PortProtocol, externalPort: number): Promise<{ client: string; port: number; description: string } | null> {
  try {
    const xml = await soap(g, "GetSpecificPortMappingEntry", { NewRemoteHost: "", NewExternalPort: externalPort, NewProtocol: protocol });
    return { client: tag(xml, "NewInternalClient") ?? "", port: Number(tag(xml, "NewInternalPort")), description: tag(xml, "NewPortMappingDescription") ?? "" };
  } catch (err) {
    // 714: no such entry. Some routers answer other errors for the same thing; adding then tells the truth.
    if (err instanceof UpnpError && err.code !== "unreachable") return null;
    throw err;
  }
}

/** Adds or renews a mapping for `leaseSeconds`; returns false when the router only knows permanent ones. */
export async function addMapping(g: Gateway, m: PortMapping, leaseSeconds: number): Promise<boolean> {
  const add = (lease: number) => soap(g, "AddPortMapping", {
    NewRemoteHost: "", NewExternalPort: m.externalPort, NewProtocol: m.protocol, NewInternalPort: m.internalPort,
    NewInternalClient: m.internalClient, NewEnabled: 1, NewPortMappingDescription: m.description, NewLeaseDuration: lease,
  });
  try {
    await add(leaseSeconds);
    return true;
  } catch (err) {
    if (!(err instanceof UpnpError && (err.code === "725" || err.code === "402"))) throw err;
    await add(0);
    return false;
  }
}

export async function deleteMapping(g: Gateway, protocol: PortProtocol, externalPort: number): Promise<void> {
  await soap(g, "DeletePortMapping", { NewRemoteHost: "", NewExternalPort: externalPort, NewProtocol: protocol }).catch((err) => {
    if (!(err instanceof UpnpError && err.code === "714")) throw err;
  });
}

export async function externalAddress(g: Gateway): Promise<string | null> {
  const ip = tag(await soap(g, "GetExternalIPAddress"), "NewExternalIPAddress");
  return ip && net.isIP(ip) && ip !== "0.0.0.0" ? ip : null;
}
