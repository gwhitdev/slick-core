import { env } from "cloudflare:workers";

/** Signs a Cloudflare Access-style JWT with the test key from vitest.config.ts. */
export async function accessJwt(
  claims: Record<string, unknown> = {},
  { key = env.TEST_ACCESS_PRIVATE_JWK, kid = "test-kid" }: { key?: JsonWebKey; kid?: string } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    aud: [env.ACCESS_AUD],
    iss: env.ACCESS_TEAM_DOMAIN,
    email: "gareth@example.com",
    sub: "user-1",
    iat: now,
    nbf: now - 5,
    exp: now + 300,
    type: "app",
    ...claims,
  };
  const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const input = `${enc({ alg: "RS256", kid, typ: "JWT" })}.${enc(payload)}`;
  const k = await crypto.subtle.importKey("jwk", key, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", k, new TextEncoder().encode(input));
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
