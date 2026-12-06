import { ChannelName } from "../../domain/channel/ChannelName";
import type { Env } from "../../env";
import { authenticate, isCrossOrigin } from "../http/authenticate";

const CHANNEL_SOCKET = /^\/ws\/channels\/([^/]+)$/;

/** Headers the Worker sets for the Durable Object after authenticating. */
export const MEMBER_ID_HEADER = "X-Slick-Member-Id";
export const MEMBER_HANDLE_HEADER = "X-Slick-Member-Handle";
export const MEMBER_KIND_HEADER = "X-Slick-Member-Kind";
/** Sent by the runner: its instance id, so a second runner for the same agent replaces the first. */
export const RUNNER_HEADER = "X-Slick-Runner";

export function matchChannelSocket(pathname: string): string | null {
  const m = CHANNEL_SOCKET.exec(pathname);
  return m ? decodeURIComponent(m[1]!) : null;
}

const error = (status: number, message: string, headers: Record<string, string> = {}) =>
  Response.json({ error: message }, { status, headers });

/**
 * Authenticates a channel WebSocket upgrade (agent bearer token or Access
 * sign-in) and hands it
 * to the channel's Durable Object. Runs before the upgrade, so a bad token
 * never gets a socket.
 */
export async function handleChannelSocket(request: Request, env: Env, rawChannel: string): Promise<Response> {
  // Browsers always send Origin; the runner (Node) sends none. A foreign Origin
  // means a cross-site page trying to ride the user's Access cookie.
  if (isCrossOrigin(request)) return error(403, "forbidden_origin");

  const member = await authenticate(request, env);
  if (!member) return error(401, "unauthorized", { "WWW-Authenticate": 'Bearer realm="slick"' });

  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return error(426, "expected_websocket_upgrade", { Upgrade: "websocket" });
  }

  let channel: string;
  try {
    channel = ChannelName.create(rawChannel).value;
  } catch {
    return error(400, "invalid_channel");
  }

  // Never trust member headers from the client; set them from the token.
  const headers = new Headers(request.headers);
  headers.delete("Authorization");
  headers.set(MEMBER_ID_HEADER, member.id);
  headers.set(MEMBER_HANDLE_HEADER, member.handle);
  headers.set(MEMBER_KIND_HEADER, member.kind);
  return env.CHANNEL.getByName(channel).fetch(new Request(request, { headers }));
}

/** The launcher hub's one instance. */
export const LAUNCHER_HUB = "hub";

/**
 * A launcher's WebSocket (APP-65): only members created as launchers (agent_type
 * `launcher`) may connect. People and ordinary agents get 403.
 */
export async function handleLauncherSocket(request: Request, env: Env): Promise<Response> {
  if (isCrossOrigin(request)) return error(403, "forbidden_origin");
  if (!request.headers.get("Authorization")) return error(403, "launchers_use_a_token");
  const member = await authenticate(request, env);
  if (!member) return error(401, "unauthorized", { "WWW-Authenticate": 'Bearer realm="slick"' });
  const row = await env.DB.prepare("SELECT agent_type FROM members WHERE id = ?")
    .bind(member.id)
    .first<{ agent_type: string | null }>();
  if (member.kind !== "agent" || row?.agent_type !== "launcher") return error(403, "not_a_launcher");
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return error(426, "expected_websocket_upgrade", { Upgrade: "websocket" });
  }
  const headers = new Headers(request.headers);
  headers.delete("Authorization");
  headers.set(MEMBER_ID_HEADER, member.id);
  headers.set(MEMBER_HANDLE_HEADER, member.handle);
  headers.set(MEMBER_KIND_HEADER, member.kind);
  return env.LAUNCHERS.getByName(LAUNCHER_HUB).fetch(new Request(request, { headers }));
}
