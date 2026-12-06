const MENTION = /(?<![\w.])@([a-z0-9][a-z0-9_-]{0,39})/gi;

/**
 * The agent a reply hands work to (APP-56): the first other agent it @mentions
 * outside code. Null when the reply finishes the work itself.
 */
export function handoffTarget(reply: string, agentHandles: Iterable<string>, self: string): string | null {
  const agents = new Set([...agentHandles].map((h) => h.toLowerCase()));
  agents.delete(self.toLowerCase());
  const prose = reply.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  for (const m of prose.matchAll(MENTION)) {
    const handle = (m[1] as string).toLowerCase();
    if (agents.has(handle)) return handle;
  }
  return null;
}
