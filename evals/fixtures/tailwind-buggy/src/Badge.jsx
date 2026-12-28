export function Badge({ color, label }) {
  return <span className={`px-2 py-1 bg-${color}-500 text-white`}>{label}</span>;
}
