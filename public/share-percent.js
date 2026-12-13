// Integer tenths keep ties consistent with the Python share cards.
export function formatShareRoundHalfUp(count, total, {compact = false} = {}) {
  const c = Math.max(0, Math.trunc(Number(count || 0)));
  const t = Math.max(0, Math.trunc(Number(total || 0)));
  if (!t) return compact ? "—" : "0.0%";
  const tenths = Math.floor((c * 1000 + Math.floor(t / 2)) / t);
  return (tenths / 10).toFixed(compact && tenths % 10 === 0 ? 0 : 1) + "%";
}
