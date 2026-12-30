import type { WebSocket } from "ws";
import { canAccess, canSeeServer, maskAddresses, type Access, type ConsoleLine, type WsServerMessage } from "@craftpanel/shared";

export interface HubClient {
  socket: WebSocket;
  userId: string;
  username: string;
  /** Access at connect time; changing a user's access closes their sockets so they reconnect. */
  access: Access;
  sessionId: string;
  subscriptions: Map<string, () => void>;
}

/** Fan-out of real-time events to connected dashboard clients. */
export class Hub {
  readonly clients = new Set<HubClient>();

  add(c: HubClient) {
    this.clients.add(c);
  }
  remove(c: HubClient) {
    for (const release of c.subscriptions.values()) release();
    c.subscriptions.clear();
    this.clients.delete(c);
  }

  send(c: HubClient, msg: WsServerMessage) {
    if (c.socket.readyState !== 1) return;
    // Back-pressure: drop for slow clients rather than buffering unbounded.
    if (c.socket.bufferedAmount > 8 * 1024 * 1024) return;
    c.socket.send(JSON.stringify(msg));
  }

  /** Send to everyone who may see the server concerned (status changes, activity, install progress). */
  broadcast(msg: WsServerMessage) {
    const data = JSON.stringify(msg);
    const serverId = serverOf(msg);
    const application = isAboutApplication(msg);
    for (const c of this.clients) {
      if (application ? !canAccess(c.access, "application.view") : serverId !== undefined && !visible(c.access, serverId)) continue;
      if (c.socket.readyState === 1 && c.socket.bufferedAmount < 8 * 1024 * 1024) c.socket.send(data);
    }
  }

  /** Send to owners only (CraftPanel backups and other owner-only work). */
  toOwners(msg: WsServerMessage) {
    const data = JSON.stringify(msg);
    for (const c of this.clients) if (c.access.role === "owner" && c.socket.readyState === 1 && c.socket.bufferedAmount < 8 * 1024 * 1024) c.socket.send(data);
  }

  /** Send to every open dashboard of one user (their assistant conversations). */
  toUser(userId: string, msg: WsServerMessage) {
    const data = JSON.stringify(msg);
    for (const c of this.clients) if (c.userId === userId && c.socket.readyState === 1 && c.socket.bufferedAmount < 8 * 1024 * 1024) c.socket.send(data);
  }

  /** Send only to clients subscribed to a server (console, metrics, players). */
  toSubscribers(serverId: string, msg: WsServerMessage) {
    const data = JSON.stringify(msg);
    let masked: string | null = null;
    for (const c of this.clients) {
      if (!c.subscriptions.has(serverId) || c.socket.readyState !== 1 || c.socket.bufferedAmount >= 8 * 1024 * 1024) continue;
      if (msg.type !== "console" || canAccess(c.access, "players.manage", serverId)) c.socket.send(data);
      else c.socket.send((masked ??= JSON.stringify({ ...msg, lines: consoleFor(c.access, serverId, msg.lines) })));
    }
  }

  /** Terminate all sockets belonging to a session (logout) or user (disabled). */
  disconnect(pred: (c: HubClient) => boolean, code = 4001) {
    for (const c of [...this.clients]) {
      if (pred(c)) {
        c.socket.close(code, code === 4001 ? "Session ended" : "Access changed");
        this.remove(c);
      }
    }
  }
}

/** Console lines as this user may see them: players' IP addresses are for people who manage players. */
export function consoleFor(access: Access, serverId: string, lines: ConsoleLine[]): ConsoleLine[] {
  return canAccess(access, "players.manage", serverId) ? lines : lines.map((l) => ({ ...l, text: maskAddresses(l.text) }));
}

/** Messages about hosted applications have their own audience; they never fall through to "everyone". */
function isAboutApplication(msg: WsServerMessage): boolean {
  if (msg.type === "event") return !!msg.event.applicationId;
  if (msg.type === "job") return !!msg.job.applicationId;
  return msg.type.startsWith("application");
}

/** The server a message is about: an id, null for application-wide events, undefined for neither. */
function serverOf(msg: WsServerMessage): string | null | undefined {
  if ("serverId" in msg) return msg.serverId;
  if (msg.type === "install") return msg.progress.serverId;
  if (msg.type === "event") return msg.event.serverId;
  return undefined;
}

function visible(access: Access, serverId: string | null) {
  if (serverId) return canSeeServer(access, serverId);
  // Application-wide activity (e.g. a deleted server) is for users who see every server.
  return access.serverScope === "all" || access.role === "owner";
}
