import { z } from "zod";

// Zod compiles checks with `new Function` where it can; the dashboard's Content-Security-Policy forbids that.
if ("document" in globalThis) z.config({ jitless: true });

export * from "./roles";
export * from "./schemas";
export * from "./types";
export * from "./errors";
export * from "./meta";
export * from "./software";
export * from "./performance";
export * from "./hardware";
export * from "./insights";
export * from "./players";
export * from "./world-archive";
export * from "./map";
export * from "./motd";
export * from "./motd-rotation";
export * from "./assistant";
export * from "./rules";
export * from "./player-actions";
export * from "./limits";
export * from "./tunnels";
export * from "./privacy";
export * from "./applications";
export * from "./blueprints";
