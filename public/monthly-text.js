// Monthly trend copy and method-change detection, generated only from monthly_trend data.
// Months may carry `rules` (ids of classification rules applied to that month). Two months are
// compared only when their rules match; a change is shown as a method change, never as a trend.
(function (root) {
  "use strict";

  const RULE_LABELS = {
    fleet_rule: "same-funder fleet rule",
    operator_test_trace: "current operator-test funding trace",
  };
  // Short names for chart labels ("30-day figures: fleet rule").
  const RULE_SHORT_LABELS = {
    fleet_rule: "fleet rule",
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

  function overlap(a, b) {
    return Math.max(Number(a.low), Number(b.low)) <= Math.min(Number(a.high), Number(b.high));
  }

  function pct(v) {
    return `${(Number(v || 0) * 100).toFixed(1)}%`;
  }

  // ci(month, cls, sharesKey) -> {low, high}; the page passes its getMonthCi95.
  function takeaway(months, isPayers, ci) {
    if (!months.length) return { text: "", outlier: null, methodNote: "" };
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

    const outliers = [];
    for (let i = 1; i < seg.length - 1; i++) {
      const c = ci(seg[i], "agent", key);
      if (!overlap(c, ci(seg[i - 1], "agent", key)) && !overlap(c, ci(seg[i + 1], "agent", key))) {
        outliers.push({ month: seg[i], dir: agent(seg[i], key) < agent(seg[i - 1], key) ? "lower" : "higher" });
      }
    }

    const parts = [];
    const span = seg.length > 1 ? `from ${monthLabel(first)} to ${monthLabel(last)}` : `in ${monthLabel(first)}`;
    let s1 = `${label}: ${lo === hi ? pct(lo) : `${pct(lo)}–${pct(hi)}`} ${span}`;
    if (outliers.length) {
      s1 += ` (${outliers
        .map((o) => `${monthLabel(o.month)} ${o.dir} at ${pct(agent(o.month, key))}, outside both neighbouring months' intervals`)
        .join("; ")})`;
    }
    if (seg.length > 1) {
      const a = ci(first, "agent", key);
      const b = ci(last, "agent", key);
      if (overlap(a, b)) s1 += `; the ${monthLabel(first)} and ${monthLabel(last)} intervals overlap, so there is no clear trend`;
      else s1 += `; ${monthLabel(last)} is ${agent(last, key) > agent(first, key) ? "higher" : "lower"} than ${monthLabel(first)} beyond the 95% intervals`;
    }
    parts.push(`${s1}.`);

    const ov = seg.map((m) => agent(m, otherKey));
    const olo = Math.min(...ov);
    const ohi = Math.max(...ov);
    parts.push(`${otherLabel}: ${olo === ohi ? pct(olo) : `${pct(olo)}–${pct(ohi)}`} over the same months, with wide intervals.`);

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
    return { text: parts.join(" "), outlier: outliers.length ? outliers[0] : null, methodNote: methodNotes.join(" ") };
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
    return (
      `Dashed line at the right edge: the 30-day figures above add the ${joinList(missing)}; ` +
      `every monthly bar uses the earlier method, so the bars compare with each other but not with those figures.`
    );
  }

  const api = { notInBars, headlineNote, monthLabel, rulesOf, comparable, methodChange, segments, takeaway, boundaries, allHave, RULE_LABELS, RULE_SHORT_LABELS };
  root.MonthlyText = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
