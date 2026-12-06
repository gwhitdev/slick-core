import { AuthenticateMember } from "./application/AuthenticateMember";
import type { Env } from "./env";
import { D1MemberRepository } from "./infrastructure/D1MemberRepository";
import { isCrossOrigin } from "./interface/http/authenticate";
import { handleApi } from "./interface/http/router";
import { handleMcpRequest } from "./interface/mcp/server";
import { handleChannelSocket, handleLauncherSocket, matchChannelSocket } from "./interface/ws/upgrade";

export { ChannelDurableObject } from "./infrastructure/ChannelDurableObject";
export { LauncherHub } from "./infrastructure/LauncherHub";

const unauthorized = () =>
  Response.json({ error: "unauthorized" }, { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="slick"' } });

export default {
  async fetch(request, env, _ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      // Browsers on other sites must not drive an agent's tools (DNS rebinding, CSRF).
      if (isCrossOrigin(request)) return Response.json({ error: "forbidden" }, { status: 403 });
      const auth = new AuthenticateMember(new D1MemberRepository(env.DB));
      const member = await auth.fromAuthorizationHeader(request.headers.get("Authorization"));
      if (!member) return unauthorized();
      return handleMcpRequest(request, member);
    }

    if (pathname === "/ws/launcher") return handleLauncherSocket(request, env);

    const channelSocket = matchChannelSocket(pathname);
    if (channelSocket !== null) return handleChannelSocket(request, env, channelSocket);

    if (pathname.startsWith("/api/")) return handleApi(request, env);
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
