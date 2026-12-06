/** The partial @handle being typed just before the caret, if any. */
export function mentionQuery(text: string, caret: number): { query: string; start: number } | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)@([a-z0-9_-]*)$/i.exec(before);
  if (!m) return null;
  return { query: m[2]!.toLowerCase(), start: caret - m[2]!.length - 1 };
}

/** Handles starting with the query first, then ones containing it; at most `limit`. */
export function matchHandles(handles: string[], query: string, limit = 6): string[] {
  const starts = handles.filter((h) => h.startsWith(query));
  const contains = handles.filter((h) => !h.startsWith(query) && h.includes(query));
  return [...starts.sort(), ...contains.sort()].slice(0, limit);
}

/** Replaces the partial mention at `start..caret` with `@handle `. Returns the new text and caret. */
export function insertMention(text: string, start: number, caret: number, handle: string) {
  const inserted = `@${handle} `;
  return { text: text.slice(0, start) + inserted + text.slice(caret), caret: start + inserted.length };
}
