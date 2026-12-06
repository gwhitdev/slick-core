import { type KeyboardEvent, useRef, useState } from "react";
import { insertMention, matchHandles, mentionQuery } from "../lib/mentions.ts";

const TYPING_EVERY_MS = 3_000;

/** Message box: Enter sends, Shift+Enter adds a line, @ opens member suggestions. */
export function Composer({
  handles,
  placeholder,
  onSend,
  onTyping,
  typing,
}: {
  handles: string[];
  placeholder: string;
  onSend: (body: string) => Promise<void> | void;
  /** Called as you type, at most every TYPING_EVERY_MS, so others see "is typing…". */
  onTyping?: () => void;
  /** Handles of others typing here. */
  typing?: string[];
}) {
  const lastTyping = useRef(0);
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [picked, setPicked] = useState(0);
  const [busy, setBusy] = useState(false);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);

  const q = mentionQuery(text, caret);
  const suggestions = q && dismissedAt !== q.start ? matchHandles(handles, q.query) : [];
  const open = suggestions.length > 0;

  const choose = (handle: string) => {
    if (!q) return;
    const next = insertMention(text, q.start, caret, handle);
    setText(next.text);
    setCaret(next.caret);
    setPicked(0);
    requestAnimationFrame(() => ref.current?.setSelectionRange(next.caret, next.caret));
  };

  const send = async () => {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    try {
      await onSend(body);
      setText("");
      setCaret(0);
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setPicked((p) => (p + step + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        choose(suggestions[Math.min(picked, suggestions.length - 1)]!);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedAt(q!.start);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <div className="relative border-t border-slate-200 p-3 dark:border-slate-800">
      {typing && typing.length > 0 && (
        <p className="absolute -top-5 left-3 text-xs text-slate-500" aria-live="polite">
          {typingText(typing)}
        </p>
      )}
      {open && (
        <div
          role="listbox"
          aria-label="Mention suggestions"
          className="absolute bottom-full left-3 mb-1 w-56 overflow-hidden rounded border border-slate-200 bg-white shadow-lg dark:border-slate-700 dark:bg-slate-900"
        >
          {suggestions.map((h, i) => (
            <div
              key={h}
              role="option"
              tabIndex={-1}
              aria-selected={i === picked}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(h);
              }}
              className={`cursor-pointer px-3 py-1.5 text-sm ${i === picked ? "bg-sky-100 dark:bg-sky-900" : ""}`}
            >
              @{h}
            </div>
          ))}
        </div>
      )}
      <textarea
        ref={ref}
        rows={2}
        value={text}
        placeholder={placeholder}
        aria-label="Message"
        disabled={busy}
        onChange={(e) => {
          if (onTyping && e.target.value && Date.now() - lastTyping.current > TYPING_EVERY_MS) {
            lastTyping.current = Date.now();
            onTyping();
          }
          setText(e.target.value);
          setCaret(e.target.selectionStart);
          setDismissedAt(null);
        }}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
        onKeyDown={onKeyDown}
        className="w-full resize-none rounded border border-slate-300 bg-transparent p-2 text-sm outline-none focus:border-sky-500 dark:border-slate-700"
      />
    </div>
  );
}

function typingText(handles: string[]): string {
  const names = handles.map((h) => `@${h}`);
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length <= 3) return `${names.slice(0, -1).join(", ")} and ${names.at(-1)} are typing…`;
  return "Several people are typing…";
}
