import type { ChannelDurableObject } from "./infrastructure/ChannelDurableObject";
import type { LauncherHub } from "./infrastructure/LauncherHub";

export interface Env {
  DB: D1Database;
  CHANNEL: DurableObjectNamespace<ChannelDurableObject>;
  /** One instance, "hub": launchers on people's PCs (APP-65). */
  LAUNCHERS: DurableObjectNamespace<LauncherHub>;
  ASSETS: Fetcher;
  /** Cloudflare Access team domain, e.g. https://<team>.cloudflareaccess.com */
  ACCESS_TEAM_DOMAIN?: string;
  /** Access application AUD tag. */
  ACCESS_AUD?: string;
  /** Static JWKS JSON for tests; production fetches the team's certs. */
  ACCESS_JWKS?: string;
  /** Local dev only (.dev.vars): signs localhost requests in as this email. */
  ACCESS_DEV_EMAIL?: string;
}
