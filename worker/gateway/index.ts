import { routeAgentGateway } from "./route";

interface GatewayEnv {
  SLICK: Fetcher;
}

export default {
  fetch: (request, env) => routeAgentGateway(request, env.SLICK),
} satisfies ExportedHandler<GatewayEnv>;
