const TONES: Record<string, string> = {
  ok: "bg-emerald-700 text-white",
  warn: "bg-amber-700 text-white",
};

export function Badge({ tone }: { tone: "ok" | "warn" }) {
  return <span className={`px-2 py-1 rounded ${TONES[tone]}`}>{tone}</span>;
}
