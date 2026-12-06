import type { ApprovalDto } from "@slick/shared";
import { useState } from "react";
import type { MemberInfo } from "../lib/api.ts";

const OUTCOME: Record<ApprovalDto["status"], { label: string; tone: string }> = {
  pending: { label: "Waiting", tone: "text-amber-700" },
  approved: { label: "Allowed", tone: "text-emerald-700 dark:text-emerald-400" },
  denied: { label: "Denied", tone: "text-red-700 dark:text-red-400" },
  expired: { label: "Withdrawn", tone: "text-slate-500" },
};

/** An agent's request to use a tool, with Allow/Deny while it is pending (APP-51). */
export function ApprovalCard({
  approval,
  agent,
  decidedBy,
  onDecide,
  onOpenThread,
}: {
  approval: ApprovalDto;
  agent?: MemberInfo;
  decidedBy?: MemberInfo;
  onDecide: (id: string, allow: boolean, message?: string) => void;
  onOpenThread?: (seq: number) => void;
}) {
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState("");
  const pending = approval.status === "pending";
  const who = `@${agent?.handle ?? approval.agentId}`;

  return (
    <section
      aria-label={`Approval: ${approval.summary}`}
      className={`mx-4 my-2 rounded-lg border p-3 text-sm ${
        pending
          ? "border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-950/40"
          : "border-slate-200 dark:border-slate-800"
      }`}
    >
      <p className="text-xs text-slate-500">
        {who} wants to use {approval.tool}
        {onOpenThread && approval.threadRootSeq !== null && (
          <>
            {" · "}
            <button
              type="button"
              className="underline hover:text-slate-800"
              onClick={() => onOpenThread(approval.threadRootSeq!)}
            >
              open thread
            </button>
          </>
        )}
      </p>
      <p className="mt-1 break-words font-mono text-[13px]">{approval.summary}</p>
      <details className="mt-1" open={approval.tool === "GitMerge"}>
        <summary className="cursor-pointer text-xs text-slate-500">Details</summary>
        <pre className="mt-1 max-h-64 overflow-auto rounded bg-slate-100 p-2 text-xs dark:bg-slate-900">
          {approval.input}
        </pre>
      </details>
      {pending && !denying && (
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            onClick={() => onDecide(approval.id, true, undefined)}
            className="rounded bg-emerald-600 px-3 py-1 text-white hover:bg-emerald-700"
          >
            Allow
          </button>
          <button
            type="button"
            onClick={() => setDenying(true)}
            className="rounded border border-slate-300 px-3 py-1 hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
          >
            Deny
          </button>
        </div>
      )}
      {pending && denying && (
        <form
          className="mt-2 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            onDecide(approval.id, false, reason.trim() || undefined);
          }}
        >
          <input
            aria-label="Reason (optional)"
            placeholder="Reason (optional)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="min-w-0 flex-1 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700"
          />
          <button type="submit" className="rounded bg-red-600 px-3 py-1 text-white hover:bg-red-700">
            Confirm deny
          </button>
          <button type="button" onClick={() => setDenying(false)} className="px-2 text-slate-500">
            Cancel
          </button>
        </form>
      )}
      {!pending && (
        <p className={`mt-2 text-xs font-medium ${OUTCOME[approval.status].tone}`}>
          {OUTCOME[approval.status].label}
          {approval.status !== "expired" && decidedBy ? ` by @${decidedBy.handle}` : ""}
          {approval.note ? `: ${approval.note}` : ""}
        </p>
      )}
    </section>
  );
}
