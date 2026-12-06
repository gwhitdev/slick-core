/** ☰ for small screens: opens the channel list drawer (hidden on md and up, where the list is always shown). */
export function MenuButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-label="Channels menu"
      aria-expanded={open}
      onClick={onToggle}
      className="-ml-1 rounded px-1 text-lg leading-none text-slate-500 hover:bg-slate-100 md:hidden dark:hover:bg-slate-800"
    >
      ☰
    </button>
  );
}
