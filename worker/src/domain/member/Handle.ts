const MAX = 40;

/**
 * Derives a member handle (`[a-z0-9][a-z0-9_-]{0,39}`) from an email address,
 * adding `-2`, `-3`, ... when `isTaken` says the handle is in use.
 */
export function handleFromEmail(email: string, isTaken: (handle: string) => boolean): string {
  const local = email.split("@")[0] ?? "";
  const base =
    local
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .replace(/-+$/, "")
      .slice(0, MAX) || "user";
  if (!isTaken(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = base.slice(0, MAX - suffix.length) + suffix;
    if (!isTaken(candidate)) return candidate;
  }
}
