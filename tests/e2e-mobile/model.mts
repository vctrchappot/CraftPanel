import http from "node:http";
import type { AddressInfo } from "node:net";

// A model on localhost that speaks streamed Chat Completions: it thinks, uses tools and answers with everything the
// panel can draw. What it does depends on the question alone.

const TABLE = `**Two things run here.** The numbers are from this moment:

| What | State | Memory | Worth a look |
|:--|:--|--:|:--|
| Friends & Family Survival with a long name 2026 | running | 1.2 GB | Uses \`view-distance=10\`, fine for this machine |
| Site | running | 48 MB | An update is available |

1. Restart the server at night:
   \`\`\`properties
   # a line that is longer than the panel is wide, so that it has to be swiped instead of the page
   view-distance=8
   \`\`\`
2. Keep an eye on
   - memory
   - the disk

More at https://craftpanel.vctr.site/docs/.`;

type Step = { think?: string; say?: string; call?: [string, object]; wait?: number };

export async function scriptedModel(port = 0) {
  const steps = (question: string, answered: number, app: string): Step => {
    if (/restart/i.test(question)) return answered ? { say: "Done, it restarts now." } : { think: "The user wants a restart. That needs approval.", call: ["server_power", { action: "restart" }] };
    if (/slow/i.test(question)) return { think: "I start with the status of everything.\n\n" + "A model that thinks aloud easily fills the whole panel with it. ".repeat(12) + "\n\nThen I compare the numbers with what is healthy for this machine and look for warnings.", say: "It is fine.", wait: 2500 };
    if (/broken/i.test(question)) return answered ? { say: "There is no such server." } : { call: ["server_status", { server: "Nobody" }] };
    if (!answered) return { think: "I look at the servers first.", call: ["list_servers", {}] };
    if (answered === 1) return { think: "Now what else runs here.", call: ["list_applications", {}] };
    if (answered === 2 && app) return { call: ["show_application", { application: app }] };
    return { think: "Both are fine. A table shows that best.", say: TABLE };
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      const { messages } = JSON.parse(body) as { messages: { role: string; content: string }[] };
      const last = messages.findLastIndex((m) => m.role === "user");
      const tools = messages.slice(last + 1).filter((m) => m.role === "tool");
      const app = /"applications":\[\{"id":"([^"]+)"/.exec(tools.map((t) => t.content).join())?.[1] ?? "";
      const step = steps(messages[last].content, tools.length, app);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta: object, finish_reason: string | null = null) => res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
      const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
      for (const part of step.think?.match(/[\s\S]{1,12}/g) ?? []) { send({ reasoning_content: part }); await pause(15); }
      if (step.wait) await pause(step.wait);
      for (const part of step.say?.match(/[\s\S]{1,16}/g) ?? []) { send({ content: part }); await pause(8); }
      if (step.call) send({ tool_calls: [{ index: 0, id: `call_${messages.length}`, function: { name: step.call[0], arguments: JSON.stringify(step.call[1]) } }] }, "tool_calls");
      else send({}, "stop");
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}
