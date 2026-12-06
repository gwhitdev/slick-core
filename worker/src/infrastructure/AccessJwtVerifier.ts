/** Who Cloudflare Access says is making the request. */
export interface AccessIdentity {
  email: string;
  sub: string;
}

export interface AccessConfig {
  /** e.g. https://<your-team>.cloudflareaccess.com */
  teamDomain: string;
  /** The Access application's AUD tag. */
  aud: string;
  /** Static JWKS JSON (tests); otherwise fetched from the team's certs endpoint. */
  jwks?: string;
  fetcher?: typeof fetch;
  now?: () => number;
}

type Jwk = JsonWebKey & { kid?: string };
type KeySet = { keys: Map<string, CryptoKey>; fetchedAt: number };

const KEY_TTL_MS = 60 * 60 * 1000;
const REFETCH_MIN_MS = 60 * 1000;
// Per isolate: certs are fetched at most once an hour (or a minute after an unknown kid).
const cache = new Map<string, KeySet>();

/**
 * Verifies `Cf-Access-Jwt-Assertion` tokens (RS256) against the team's public
 * keys: signature, audience, issuer, expiry. Returns null for anything invalid.
 */
export class AccessJwtVerifier {
  constructor(private readonly config: AccessConfig) {}

  async verify(token: string): Promise<AccessIdentity | null> {
    const parts = token.split(".");
    if (parts.length !== 3) return reject("malformed");
    const [h, p, s] = parts as [string, string, string];
    let header: { alg?: string; kid?: string };
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(decode(h));
      claims = JSON.parse(decode(p));
    } catch {
      return reject("malformed");
    }
    if (header.alg !== "RS256" || !header.kid) return reject(`alg ${header.alg}`);

    const key = await this.key(header.kid);
    if (!key) return reject(`unknown kid ${header.kid}`);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, bytes(s), new TextEncoder().encode(`${h}.${p}`));
    if (!ok) return reject("bad signature");

    const now = (this.config.now?.() ?? Date.now()) / 1000;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.config.aud)) return reject("wrong aud");
    if (claims.iss !== this.config.teamDomain) return reject(`wrong iss ${String(claims.iss)}`);
    if (typeof claims.exp !== "number" || claims.exp <= now) return reject("expired");
    if (typeof claims.nbf === "number" && claims.nbf > now + 30) return reject("not yet valid");
    if (typeof claims.email !== "string" || !claims.email.includes("@")) return reject("no email");
    return { email: claims.email.toLowerCase(), sub: String(claims.sub ?? "") };
  }

  private async key(kid: string): Promise<CryptoKey | null> {
    const id = `${this.config.teamDomain}|${this.config.jwks ? "static" : "remote"}`;
    const now = this.config.now?.() ?? Date.now();
    let set = cache.get(id);
    const stale = !set || now - set.fetchedAt > KEY_TTL_MS;
    const unknownKid = set && !set.keys.has(kid) && now - set.fetchedAt > REFETCH_MIN_MS;
    if (stale || unknownKid) {
      set = { keys: await this.loadKeys(), fetchedAt: now };
      cache.set(id, set);
    }
    return set!.keys.get(kid) ?? null;
  }

  private async loadKeys(): Promise<Map<string, CryptoKey>> {
    const json = this.config.jwks
      ? JSON.parse(this.config.jwks)
      : await (this.config.fetcher ?? fetch)(`${this.config.teamDomain}/cdn-cgi/access/certs`).then((r) => r.json());
    const keys = new Map<string, CryptoKey>();
    for (const jwk of (json as { keys?: Jwk[] }).keys ?? []) {
      if (!jwk.kid || jwk.kty !== "RSA") continue;
      keys.set(
        jwk.kid,
        await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]),
      );
    }
    return keys;
  }
}

/** Logs why a JWT was refused (never the token) and returns null. */
function reject(reason: string): null {
  console.warn(`access jwt rejected: ${reason}`);
  return null;
}

function decode(part: string): string {
  return new TextDecoder().decode(bytes(part));
}

function bytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
