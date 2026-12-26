import dgram from "node:dgram";
import http from "node:http";
import type { AddressInfo } from "node:net";

/** A router with UPnP, as far as CraftPanel talks to it. */
export async function router(opts: { permanentOnly?: boolean; controlUrl?: string } = {}) {
  const mappings = new Map<string, { client: string; port: string; lease: string; description: string }>();
  const type = "urn:schemas-upnp-org:service:WANIPConnection:1";
  const web = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      if (req.url === "/desc.xml") return res.end(`<root><device><serviceList><service><serviceType>${type}</serviceType><controlURL>${opts.controlUrl ?? "/ctl"}</controlURL></service></serviceList></device></root>`);
      const get = (k: string) => new RegExp(`<${k}>([^<]*)</${k}>`).exec(body)?.[1] ?? "";
      const action = /#(\w+)"/.exec(String(req.headers.soapaction))?.[1];
      const id = `${get("NewProtocol")} ${get("NewExternalPort")}`;
      const ok = (xml: string) => res.end(`<s:Envelope><s:Body><u:${action}Response>${xml}</u:${action}Response></s:Body></s:Envelope>`);
      const fail = (code: number, text: string) => { res.statusCode = 500; res.end(`<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>${code}</errorCode><errorDescription>${text}</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>`); };
      if (action === "GetExternalIPAddress") return ok("<NewExternalIPAddress>203.0.113.9</NewExternalIPAddress>");
      const m = mappings.get(id);
      if (action === "GetSpecificPortMappingEntry") return m ? ok(`<NewInternalPort>${m.port}</NewInternalPort><NewInternalClient>${m.client}</NewInternalClient><NewPortMappingDescription>${m.description}</NewPortMappingDescription>`) : fail(714, "NoSuchEntryInArray");
      if (action === "DeletePortMapping") return mappings.delete(id) ? ok("") : fail(714, "NoSuchEntryInArray");
      if (opts.permanentOnly && get("NewLeaseDuration") !== "0") return fail(725, "OnlyPermanentLeasesSupported");
      if (m && m.client !== get("NewInternalClient")) return fail(718, "ConflictInMappingEntry");
      mappings.set(id, { client: get("NewInternalClient"), port: get("NewInternalPort"), lease: get("NewLeaseDuration"), description: get("NewPortMappingDescription") });
      ok("");
    });
  });
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  const udp = dgram.createSocket("udp4");
  const at = `http://127.0.0.1:${(web.address() as AddressInfo).port}/desc.xml`;
  udp.on("message", (_m, from) => {
    udp.send("HTTP/1.1 200 OK\r\nLOCATION: http://198.51.100.1/evil.xml\r\n\r\n", from.port, from.address);
    udp.send(`HTTP/1.1 200 OK\r\nLocation: ${at}\r\n\r\n`, from.port, from.address);
  });
  await new Promise<void>((r) => udp.bind(0, "127.0.0.1", r));
  return { mappings, ssdp: { address: "127.0.0.1", port: udp.address().port }, close: () => { udp.close(); web.close(); web.closeAllConnections(); } };
}
