// Monthly copy and method-change detection, generated only from monthly_trend data.
// Every month is a block sample, so the copy gives the range and never compares months.
// Months may carry `rules` (ids of classification rules applied to that month); months on
// different rules are kept out of one range and named as a method change.
(function (root) {
  "use strict";

  const RULE_LABELS = {
    fleet_rule: "same-funder fleet rule",
    operator_test_trace: "current operator-test funding trace",
  };
  // Short names for chart labels ("30-day figures: newer method").
  const RULE_SHORT_LABELS = {
    fleet_rule: "newer method",
    operator_test_trace: "operator-test trace",
  };
  const NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  function monthLabel(m) {
    const [, mo] = String(m.month || "").split("-").map(Number);
    const base = mo ? NAMES[mo - 1] : String(m.month || "");
    return m.is_partial ? `${base}*` : base;
  }

  function rulesOf(m) {
    return Array.isArray(m && m.rules) ? m.rules.slice().sort() : [];
  }

  function comparable(a, b) {
    return JSON.stringify(rulesOf(a)) === JSON.stringify(rulesOf(b));
  }

  function joinList(xs) {
    if (xs.length <= 1) return xs.join("");
    return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
  }

  // Plain description of what differs between two months' rules, e.g. "adds the current operator-test funding trace".
  function methodChange(prev, cur) {
    const p = new Set(rulesOf(prev));
    const c = new Set(rulesOf(cur));
    const added = [...c].filter((r) => !p.has(r)).map((r) => RULE_LABELS[r] || r);
    const dropped = [...p].filter((r) => !c.has(r)).map((r) => RULE_LABELS[r] || r);
    const parts = [];
    if (added.length) parts.push(`adds the ${joinList(added)}`);
    if (dropped.length) parts.push(`drops the ${joinList(dropped)}`);
    return parts.join(" and ");
  }

  // Index ranges of consecutive months that share one method.
  function segments(months) {
    const out = [];
    months.forEach((m, i) => {
      if (i === 0 || !comparable(months[i - 1], m)) out.push([i, i]);
      else out[out.length - 1][1] = i;
    });
    return out;
  }

  function pct(v) {
    return `${(Number(v || 0) * 100).toFixed(1)}%`;
  }

  // Word joiners keep "8.9%–20.0%" on one line; the visible text is unchanged.
  function range(lo, hi) {
    return lo === hi ? pct(lo) : `${pct(lo)}\u2060–\u2060${pct(hi)}`;
  }

  // The number a monthly bar's shares are based on: classified payers on the payer tab,
  // every sampled settlement on the settlements tab (src/monthly.py settlement_shares_all).
  function barCount(m, isPayers) {
    return Number((isPayers ? m.classified_payers : m.total_payments) || 0);
  }

  function takeaway(months, isPayers) {
    if (!months.length) return { text: "", methodNote: "" };
    const key = isPayers ? "payer_shares_classified" : "settlement_shares_all";
    const otherKey = isPayers ? "settlement_shares_all" : "payer_shares_classified";
    const label = isPayers ? "Agent-like payer addresses" : "Agent share of settlements";
    const otherLabel = isPayers ? "Agent share of settlements" : "Agent-like payer addresses";
    const agent = (m, k) => Number((m[k] || {}).agent || 0);

    const segs = segments(months);
    // Main segment: the one with most months (latest wins a tie).
    const main = segs.reduce((best, s) => (s[1] - s[0] >= best[1] - best[0] ? s : best), segs[0]);
    const seg = months.slice(main[0], main[1] + 1);
    const vals = seg.map((m) => agent(m, key));
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const first = seg[0];
    const last = seg[seg.length - 1];

    const parts = [];
    const span = seg.length > 1 ? `from ${monthLabel(first)} to ${monthLabel(last)}` : `in ${monthLabel(first)}`;
    parts.push(`${label}: ${range(lo, hi)} ${span}, in monthly block samples.`);

    const ov = seg.map((m) => agent(m, otherKey));
    const olo = Math.min(...ov);
    const ohi = Math.max(...ov);
    parts.push(`${otherLabel}: ${range(olo, ohi)} over the same months, with wide intervals.`);

    const methodNotes = [];
    segs.forEach((s) => {
      if (s === main) return;
      const ms = months.slice(s[0], s[1] + 1);
      const neighbour = s[0] > main[1] ? months[s[0] - 1] : months[s[1] + 1];
      const lbl = ms.map(monthLabel).join(", ");
      const what = methodChange(neighbour, ms[0]);
      methodNotes.push(`${lbl} ${ms.length > 1 ? "use" : "uses"} a different method (${what || "different rules"}), so ${ms.length > 1 ? "they are" : "it is"} not compared with the months above.`);
    });
    parts.push(...methodNotes);
    return { text: parts.join(" "), methodNote: methodNotes.join(" ") };
  }

  // Every boundary between two months with different rules.
  function boundaries(months) {
    const out = [];
    for (let i = 1; i < months.length; i++) {
      if (!comparable(months[i - 1], months[i])) {
        out.push({ index: i, prev: months[i - 1], cur: months[i], change: methodChange(months[i - 1], months[i]) });
      }
    }
    return out;
  }

  function allHave(months, rule) {
    return months.length > 0 && months.every((m) => rulesOf(m).includes(rule));
  }

  // Rules the headline (30-day) figures use that not every monthly bar has.
  function notInBars(months, headRules) {
    return (Array.isArray(headRules) ? headRules : []).filter((r) => !allHave(months, r));
  }

  function headlineNote(months, headRules) {
    const missing = notInBars(months, headRules).map((r) => RULE_LABELS[r] || r);
    if (!missing.length) return "";
    const note = `Dashed line at the right edge: every monthly bar uses an earlier method than the 30-day figures above.`;
    const partial = months.find((m) => m.is_partial);
    const full = months.filter((m) => !m.is_partial).map((m) => Number(m.coverage_pct || 0)).filter((v) => v > 0);
    if (!partial || !full.length) return note;
    // How many times more of the chain the partial month reads than a full one.
    const ratio = Math.round(Number(partial.coverage_pct || 0) / (full.reduce((a, b) => a + b, 0) / full.length));
    if (ratio < 2) return note;
    const times = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"][ratio - 2] || ratio;
    const label = monthLabel(partial);
    return `${note} ${label} reads about ${times} times more of its month than the other bars, so do not read the step into ${label} as a change.`;
  }

  const api = { barCount, notInBars, headlineNote, monthLabel, rulesOf, comparable, methodChange, segments, takeaway, boundaries, allHave, RULE_LABELS, RULE_SHORT_LABELS };
  root.MonthlyText = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
