import { APPROVAL_LIMITS } from "@slick/shared";

const oneLine = (s: string) => s.replace(/\s*\n\s*/g, " ⏎ ").trim();
const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The script inside `powershell -EncodedCommand <base64 UTF-16LE>`, so a person
 * reviews what will actually run (APP-56). Null when there is none.
 */
export function decodeEncodedCommand(command: string): string | null {
  if (!/\b(?:pwsh|powershell)(?:\.exe)?\b/i.test(command)) return null;
  for (const m of command.matchAll(/(?:^|\s)-([a-z]+)\s+([A-Za-z0-9+/=]{4,})/gi)) {
    const flag = (m[1] as string).toLowerCase();
    // PowerShell accepts any prefix of -EncodedCommand, and -ec.
    if (flag !== "ec" && !"encodedcommand".startsWith(flag)) continue;
    const script = Buffer.from(m[2] as string, "base64").toString("utf16le");
    if (script.trim()) return script;
  }
  return null;
}

/** The one-line summary and capped input shown on an approval card. */
export function approvalCard(tool: string, rawInput: Record<string, unknown>): { summary: string; input: string } {
  let input = rawInput;
  const decoded =
    (tool === "Bash" || tool === "PowerShell") && typeof input.command === "string"
      ? decodeEncodedCommand(input.command)
      : null;
  if (decoded) input = { ...input, decoded };
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  let summary: string;
  if (decoded) summary = `Run (decoded from -EncodedCommand): ${oneLine(decoded)}`;
  else if (tool === "Bash" || tool === "PowerShell") summary = `Run: ${oneLine(str("command"))}`;
  else if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) {
    summary = `${tool} ${str("file_path") || str("notebook_path")}`;
  } else if (tool === "ApplyPatch") {
    const files = Array.isArray(input.files) ? (input.files as string[]) : [];
    summary = `Change ${files.length === 1 ? files[0] : `${files.length} files: ${files.join(", ")}`}`;
  } else if (tool === "mcp__slick__post_message")
    summary = `Post to #${str("channel")}: ${oneLine(str("text") || str("body"))}`;
  else summary = `${tool} ${JSON.stringify(input)}`;

  if (tool === "GitMerge") {
    const n = Number(input.files) || 0;
    summary = `Merge ${str("branch")} into ${str("base")}: ${n} file${n === 1 ? "" : "s"}, +${Number(input.insertions) || 0} −${Number(input.deletions) || 0}`;
  }
  // A merge card shows the diffstat and diff as text, not JSON.
  let json = tool === "GitMerge" ? `${str("stat")}\n\n${str("diff")}` : JSON.stringify(input, null, 2);
  const max = APPROVAL_LIMITS.input;
  if (json.length > max) {
    const note = `\n… [truncated ${json.length - (max - 40)} chars]`;
    json = json.slice(0, max - note.length) + note;
  }
  return { summary: cap(summary, APPROVAL_LIMITS.summary), input: json };
}
