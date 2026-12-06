import { AuthenticateHuman } from "../../application/AuthenticateHuman";
import { AuthenticateMember } from "../../application/AuthenticateMember";
import type { Member } from "../../domain/member/Member";
import type { Env } from "../../env";
import { AccessJwtVerifier } from "../../infrastructure/AccessJwtVerifier";
import { D1AuditLog } from "../../infrastructure/D1AuditLog";
import { D1MemberRepository } from "../../infrastructure/D1MemberRepository";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Who is calling: an agent with a bearer token, or a person signed in through
 * Cloudflare Access (JWT header or CF_Authorization cookie). The JWT is checked
 * here too, so requests that skip Access (service bindings, misconfiguration)
 * get nothing. On localhost, ACCESS_DEV_EMAIL stands in for Access.
 */
export async function authenticate(request: Request, env: Env): Promise<Member | null> {
  const members = new D1MemberRepository(env.DB);

  const authorization = request.headers.get("Authorization");
  if (authorization) return new AuthenticateMember(members).fromAuthorizationHeader(authorization);

  const jwt = request.headers.get("Cf-Access-Jwt-Assertion") ?? cookie(request, "CF_Authorization");
  let email: string | null = null;
  if (jwt && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
    const verifier = new AccessJwtVerifier({
      teamDomain: env.ACCESS_TEAM_DOMAIN,
      aud: env.ACCESS_AUD,
      jwks: env.ACCESS_JWKS,
    });
    email = (await verifier.verify(jwt))?.email ?? null;
  } else if (!jwt && env.ACCESS_DEV_EMAIL && LOCAL_HOSTS.has(new URL(request.url).hostname)) {
    email = env.ACCESS_DEV_EMAIL.toLowerCase();
  }
  if (!email) return null;
  return new AuthenticateHuman(members, new D1AuditLog(env.DB)).fromEmail(email);
}

/** True when a browser sent this request from another site. Non-browser clients send no Origin. */
export function isCrossOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return false;
  try {
    return new URL(origin).host !== new URL(request.url).host;
  } catch {
    return true;
  }
}

function cookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}
