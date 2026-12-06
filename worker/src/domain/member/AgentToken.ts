const PREFIX = "slick_";
const BEARER = /^Bearer\s+(\S+)$/i;

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Value object: a secret bearer token identifying an agent (or runner).
 * Only its SHA-256 hash is ever stored.
 */
export class AgentToken {
  private constructor(readonly value: string) {}

  static generate(): AgentToken {
    return new AgentToken(PREFIX + base64url(crypto.getRandomValues(new Uint8Array(32))));
  }

  static parse(raw: string): AgentToken {
    return new AgentToken(raw);
  }

  /** Extracts a slick token from an `Authorization: Bearer ...` header, or null. */
  static fromAuthorizationHeader(header: string | null): AgentToken | null {
    const match = header?.match(BEARER);
    const token = match?.[1];
    return token?.startsWith(PREFIX) ? new AgentToken(token) : null;
  }

  async hash(): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.value));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
}
