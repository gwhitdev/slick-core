import { describe, expect, it } from "vitest";
import { approvalCard } from "../src/approvals.ts";

describe("approvalCard", () => {
  it("decodes PowerShell -EncodedCommand so people review the real script", () => {
    const enc = "VwByAGkAdABlAC0ATwB1AHQAcAB1AHQAIAAnAGgAaQAnAA==";
    const card = approvalCard("PowerShell", {
      command: `powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${enc}`,
    });
    expect(card.summary).toBe("Run (decoded from -EncodedCommand): Write-Output 'hi'");
    expect(JSON.parse(card.input)).toMatchObject({ decoded: "Write-Output 'hi'" });
    expect(approvalCard("Bash", { command: `pwsh -enc ${enc}` }).summary).toContain("Write-Output 'hi'");
    // Not PowerShell, or not an encoded-command flag: left alone.
    expect(approvalCard("Bash", { command: "grep -e abcd file" }).summary).toBe("Run: grep -e abcd file");
    expect(approvalCard("Bash", { command: `pwsh -File ${enc}` }).summary).toBe(`Run: pwsh -File ${enc}`);
  });

  it("summarises Codex commands and patches", () => {
    expect(approvalCard("PowerShell", { command: "npm test" }).summary).toBe("Run: npm test");
    expect(approvalCard("ApplyPatch", { files: ["a.ts"], diff: "+x" }).summary).toBe("Change a.ts");
    expect(approvalCard("ApplyPatch", { files: ["a.ts", "b.ts"] }).summary).toBe("Change 2 files: a.ts, b.ts");
  });

  it("summarises common tools in one line", () => {
    expect(approvalCard("Bash", { command: "npm test\n--watch=false" }).summary).toBe("Run: npm test ⏎ --watch=false");
    expect(approvalCard("Edit", { file_path: "src/a.ts", old_string: "x" }).summary).toBe("Edit src/a.ts");
    expect(approvalCard("Write", { file_path: "b.md", content: "hi" }).summary).toBe("Write b.md");
    expect(approvalCard("mcp__slick__post_message", { channel: "dev", body: "hello all" }).summary).toBe(
      "Post to #dev: hello all",
    );
    // The Slick MCP tool's argument is `text`.
    expect(approvalCard("mcp__slick__post_message", { channel: "dev", text: "hi there" }).summary).toBe(
      "Post to #dev: hi there",
    );
    expect(approvalCard("WebFetch", { url: "https://x.example" }).summary).toBe('WebFetch {"url":"https://x.example"}');
  });

  it("caps the summary and the input it sends", () => {
    const card = approvalCard("Bash", { command: "x".repeat(20_000) });
    expect(card.summary.length).toBeLessThanOrEqual(500);
    expect(card.input.length).toBeLessThanOrEqual(10_000);
    expect(card.input).toMatch(/truncated/);
  });
});
