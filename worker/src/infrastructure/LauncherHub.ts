import { DurableObject } from "cloudflare:workers";
import {
  type LauncherAgent,
  type LauncherInfo,
  type LauncherServerFrame,
  PING,
  PONG,
  parseLauncherFrame,
} from "@slick/shared";
import type { Env } from "../env";
import { MEMBER_HANDLE_HEADER, MEMBER_ID_HEADER } from "../interface/ws/upgrade";
import { REPLACED_BY_ANOTHER_RUNNER } from "./ChannelDurableObject";

interface LauncherAttachment {
  memberId: string;
  handle: string;
  /** Unknown until the launcher's first state frame. */
  host: string | null;
  agents: LauncherAgent[];
}

/**
 * The one place launchers connect to (APP-65; a single instance, "hub"). A launcher
 * is a process on someone's PC that starts and stops agent runners. It connects out
 * here, reports what it can start, and gets a person's Start / Stop. Every change is
 * pushed to all channels so the Agents panel can show the buttons.
 */
export class LauncherHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  /** Accepts a launcher's socket; the Worker has checked it is a launcher member. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket upgrade", { status: 426 });
    }
    const memberId = request.headers.get(MEMBER_ID_HEADER);
    const handle = request.headers.get(MEMBER_HANDLE_HEADER);
    if (!memberId || !handle) return new Response("unauthenticated", { status: 401 });

    // One connection per launcher: a restarted launcher replaces its old socket.
    for (const old of this.ctx.getWebSockets(memberId)) {
      try {
        old.close(REPLACED_BY_ANOTHER_RUNNER, "replaced by a newer connection from this launcher");
      } catch {
        // Already closing.
      }
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [memberId]);
    server.serializeAttachment({ memberId, handle, host: null, agents: [] } satisfies LauncherAttachment);
    this.send(server, { type: "ready", member: { id: memberId, handle } });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const frame = parseLauncherFrame(raw);
    if ("error" in frame) return this.send(ws, { type: "error", error: frame.error });
    const att = ws.deserializeAttachment() as LauncherAttachment;
    ws.serializeAttachment({ ...att, host: frame.host, agents: frame.agents } satisfies LauncherAttachment);
    await this.publish();
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
    await this.publish(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.publish(ws);
  }

  // ---- RPC ----

  /** Launchers online that have said what they can start. */
  async list(): Promise<LauncherInfo[]> {
    return this.launchers();
  }

  /** Sends Start or Stop to the launcher that has the agent; null when none online has it. */
  async command(agent: string, action: "start" | "stop", by: string): Promise<{ host: string } | null> {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as LauncherAttachment;
      if (att.host && att.agents.some((a) => a.handle === agent)) {
        this.send(ws, { type: "launcher.command", action, agent, by });
        return { host: att.host };
      }
    }
    return null;
  }

  private launchers(leaving?: WebSocket): LauncherInfo[] {
    const out: LauncherInfo[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === leaving) continue;
      const { memberId, handle, host, agents } = ws.deserializeAttachment() as LauncherAttachment;
      if (host) out.push({ id: memberId, handle, host, agents });
    }
    return out.sort((a, b) => a.handle.localeCompare(b.handle));
  }

  /** Tells every channel which launchers are online now. */
  private async publish(leaving?: WebSocket): Promise<void> {
    const launchers = this.launchers(leaving);
    const { results } = await this.env.DB.prepare("SELECT name FROM channels WHERE archived_at IS NULL").all<{
      name: string;
    }>();
    await Promise.allSettled(results.map((r) => this.env.CHANNEL.getByName(r.name).publishLaunchers(launchers)));
  }

  private send(ws: WebSocket, frame: LauncherServerFrame): void {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // Closing.
    }
  }
}
