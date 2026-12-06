import { describe, expect, it } from "vitest";
import { routeAgentGateway } from "../../gateway/route";

const fakeSlick = () => {
  const calls: Request[] = [];
  return {
    calls,
    fetcher: {
      fetch: async (r: Request) => {
        calls.push(r);
        return new Response("from slick");
      },
    },
  };
};

describe("agent gateway", () => {
  it("forwards /mcp to Slick unchanged", async () => {
    const slick = fakeSlick();
    const req = new Request("https://slick-agents.example/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer slick_x" },
      body: "{}",
    });
    const res = await routeAgentGateway(req, slick.fetcher);
    expect(await res.text()).toBe("from slick");
    expect(slick.calls).toHaveLength(1);
    expect(slick.calls[0]!.headers.get("Authorization")).toBe("Bearer slick_x");
  });

  it("forwards launcher WebSocket upgrades to Slick (APP-65)", async () => {
    const slick = fakeSlick();
    const req = new Request("https://slick-agents.example/ws/launcher", {
      headers: { Upgrade: "websocket", Authorization: "Bearer slick_x" },
    });
    await routeAgentGateway(req, slick.fetcher);
    expect(slick.calls).toHaveLength(1);
  });

  it("forwards channel WebSocket upgrades to Slick", async () => {
    const slick = fakeSlick();
    const req = new Request("https://slick-agents.example/ws/channels/dev", {
      headers: { Upgrade: "websocket", Authorization: "Bearer slick_x" },
    });
    await routeAgentGateway(req, slick.fetcher);
    expect(slick.calls).toHaveLength(1);
    expect(slick.calls[0]!.headers.get("Upgrade")).toBe("websocket");
  });

  it.each([
    "/",
    "/api/health",
    "/mcp/extra",
    "/index.html",
    "/ws",
    "/ws/channels",
    "/ws/channels/dev/x",
    "/ws/other/dev",
  ])("does not expose %s", async (path) => {
    const slick = fakeSlick();
    const res = await routeAgentGateway(new Request(`https://slick-agents.example${path}`), slick.fetcher);
    expect(res.status).toBe(404);
    expect(slick.calls).toHaveLength(0);
  });
});
