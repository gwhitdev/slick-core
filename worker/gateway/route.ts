/** Paths agents may reach without Cloudflare Access. Everything else is 404. */
const AGENT_PATHS = new Set(["/mcp", "/ws/launcher"]);
const AGENT_PATTERNS = [/^\/ws\/channels\/[^/]+$/];

const isAgentPath = (pathname: string) => AGENT_PATHS.has(pathname) || AGENT_PATTERNS.some((p) => p.test(pathname));

/**
 * Public agent entrypoint (slick-agents.*.workers.dev).
 * Forwards agent traffic (MCP and the runner's channel WebSockets) to the main
 * Slick Worker over a service binding, so agents authenticate with bearer
 * tokens while the human UI stays behind Access.
 */
export async function routeAgentGateway(
  request: Request,
  slick: { fetch(request: Request): Promise<Response> },
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (!isAgentPath(pathname)) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  return slick.fetch(request);
}
