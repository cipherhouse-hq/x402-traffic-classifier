import { OVER_PAYERS_MESSAGE } from "./live-report.js?live=1";

export const DEFAULT_INITIAL_MINUTES = 5;
export const DEFAULT_LOOKBACK_DAYS = 30;
export const DEFAULT_TICK_MS = 15000;
export const PHASE1_WEIGHT = 0.65;
export const OFFER_ERROR_MESSAGE = "Full report unavailable because the scan could not be saved.";
export const REFUSED_MESSAGE = "Full report unavailable because the data source refused the scan. Try again later.";
// Why the server has no report for a seller (reason in its 409).
const REASON_MESSAGES = {
  over_payers: OVER_PAYERS_MESSAGE,
  over_cap: "Full report unavailable because the live scan reached its transfer limit.",
  no_payments: "Full report unavailable because the live scan found no payments.",
  inactive: "A full report needs at least 10 payments in both the first and last seven days.",
};

// Before a payment a call that got no answer from the shop is retried quietly, at most twice.
export const QUIET_RETRY_MS = [1000, 2000];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function quietly(call, { signal, delays = QUIET_RETRY_MS, stop = () => false } = {}) {
  for (let i = 0; ; i++) {
    let response, failure;
    try { response = await call(); } catch (error) { failure = error; }
    const answered = response && response.status < 500;
    if (answered || i >= delays.length || signal?.aborted || stop()) {
      if (failure) throw failure;
      return response;
    }
    await pause(delays[i] * (1 + Math.random() * 0.2));
  }
}

export function estimateRemainingMinutes({
  done = 0,
  total = 0,
  elapsedMs = 0,
  initialMinutes = DEFAULT_INITIAL_MINUTES,
} = {}) {
  const safeElapsed = Math.max(0, Number(elapsedMs) || 0);
  const safeDone = Number(done) || 0;
  const safeTotal = Number(total) || 0;
  if (safeTotal > 0 && safeDone > 0) {
    if (safeDone >= safeTotal) return 1;
    const fraction = safeDone / safeTotal;
    const remainingMs = safeElapsed * ((1 - fraction) / fraction) + 15000;
    return Math.max(1, Math.min(30, Math.ceil(remainingMs / 60000)));
  }
  const remainingMs = initialMinutes * 60000 - safeElapsed;
  return Math.max(1, Math.ceil(remainingMs / 60000));
}

// Tracks remaining scan minutes from the observed scan rate (days scanned per elapsed
// minute since polling started, smoothed). Falls back to the conservative prior before
// the second forward progress update, counts down between updates by elapsed time,
// never returns 0 while scanning, and caps upward jumps to +1 minute unless the rate
// truly collapses (drops by >= 50%).
export function createScanEstimator({
  startedAt = 0,
  initialMinutes = DEFAULT_INITIAL_MINUTES,
  totalDays = DEFAULT_LOOKBACK_DAYS,
} = {}) {
  const priorRate = totalDays / Math.max(1, initialMinutes);
  let progressUpdates = 0;
  let adoptedObservedRate = false;
  let lastDone = 0;
  let lastTotal = 0;
  let lastDays = 0;
  let smoothedRate = null;
  let anchorMinutes = initialMinutes;
  let anchorAt = startedAt;
  let displayedMinutes = null;

  function applyHysteresis(rawMinutes, nowMs, rateCollapsed) {
    const candidate = Math.max(1, Math.min(30, Math.ceil(rawMinutes)));
    let next = candidate;
    if (displayedMinutes !== null && candidate > displayedMinutes && !rateCollapsed) {
      next = Math.min(candidate, displayedMinutes + 1);
    }
    displayedMinutes = next;
    // Keep anchor aligned with the displayed ceiling when capped so countdown ticks smoothly.
    if (next < rawMinutes) {
      anchorMinutes = next;
      anchorAt = nowMs;
    }
    return next;
  }

  function update({ done = 0, total = 0, now = startedAt } = {}) {
    const elapsedMin = Math.max(0.05, Math.max(0, now - startedAt) / 60000);
    const safeDone = Math.max(0, Number(done) || 0);
    const safeTotal = Math.max(0, Number(total) || 0);
    const exactDays = safeTotal > 0 && safeDone > 0
      ? Math.min(totalDays, (safeDone / safeTotal) * totalDays)
      : 0;

    let forwardProgress = false;
    let rateCollapsed = false;

    if (safeTotal > 0 && safeDone > lastDone) {
      forwardProgress = true;
      progressUpdates++;
      lastDone = safeDone;
      lastTotal = safeTotal;
      lastDays = exactDays;

      const overallRate = exactDays / elapsedMin;
      if (smoothedRate === null) {
        smoothedRate = overallRate;
      } else {
        if (overallRate < smoothedRate * 0.5) rateCollapsed = true;
        smoothedRate = 0.65 * overallRate + 0.35 * smoothedRate;
      }
    }

    if (progressUpdates < 2) {
      const elapsedFromStart = Math.max(0, now - startedAt) / 60000;
      const raw = Math.max(1, initialMinutes - elapsedFromStart);
      anchorMinutes = initialMinutes;
      anchorAt = startedAt;
      return applyHysteresis(raw, now, false);
    }

    if (lastDays >= totalDays) {
      anchorMinutes = 1;
      anchorAt = now;
      displayedMinutes = 1;
      return 1;
    }

    const remainingDays = Math.max(0, totalDays - lastDays);

    if (forwardProgress) {
      const firstObserved = !adoptedObservedRate;
      adoptedObservedRate = true;
      if (firstObserved && smoothedRate < priorRate * 0.5) {
        rateCollapsed = true;
      }
      const raw = (remainingDays / Math.max(0.05, smoothedRate)) + 0.25;
      anchorMinutes = raw;
      anchorAt = now;
      return applyHysteresis(raw, now, rateCollapsed);
    }

    // No new blocks on this poll (rate-limit retry): count down between updates,
    // unless stalled >= 2 minutes and cumulative rate has collapsed by >= 50%.
    const stallMin = Math.max(0, now - anchorAt) / 60000;
    const currentOverallRate = lastDays / elapsedMin;
    if (stallMin >= 2 && currentOverallRate < smoothedRate * 0.5) {
      smoothedRate = currentOverallRate;
      const raw = (remainingDays / Math.max(0.05, smoothedRate)) + 0.25;
      anchorMinutes = raw;
      anchorAt = now;
      return applyHysteresis(raw, now, true);
    }

    const countdown = Math.max(1, anchorMinutes - stallMin);
    return applyHysteresis(countdown, now, false);
  }

  function tick(now) {
    if (displayedMinutes === null) {
      return update({ done: lastDone, total: lastTotal, now });
    }
    const elapsedSinceAnchorMin = Math.max(0, now - anchorAt) / 60000;
    if (progressUpdates >= 2 && lastDays < totalDays && elapsedSinceAnchorMin >= 2) {
      const elapsedMin = Math.max(0.05, Math.max(0, now - startedAt) / 60000);
      const currentOverallRate = lastDays / elapsedMin;
      if (currentOverallRate < smoothedRate * 0.5) {
        smoothedRate = currentOverallRate;
        const remainingDays = Math.max(0, totalDays - lastDays);
        const raw = (remainingDays / Math.max(0.05, smoothedRate)) + 0.25;
        anchorMinutes = raw;
        anchorAt = now;
        return applyHysteresis(raw, now, true);
      }
    }
    const countdown = Math.max(1, anchorMinutes - elapsedSinceAnchorMin);
    return applyHysteresis(countdown, now, false);
  }

  return { update, tick };
}

export function formatProgressCopy(minutes, phase = "logs") {
  const n = Math.max(1, Math.round(Number(minutes) || 1));
  const unit = n === 1 ? "1 minute" : `${n} minutes`;
  if (phase === "payers") {
    return `Checking each payer, about ${unit}. You can leave this tab open.`;
  }
  return `Scanning 30 days of payments, about ${unit}. You can leave this tab open.`;
}

export function daysScanned({ done = 0, total = 0, totalDays = DEFAULT_LOOKBACK_DAYS } = {}) {
  const safeDone = Number(done) || 0;
  const safeTotal = Number(total) || 0;
  if (safeTotal <= 0 || safeDone <= 0) return 0;
  return Math.max(0, Math.min(totalDays, Math.round((safeDone / safeTotal) * totalDays)));
}

export function formatDaysScanned({ done = 0, total = 0, totalDays = DEFAULT_LOOKBACK_DAYS } = {}) {
  return `${daysScanned({ done, total, totalDays })} of ${totalDays} days scanned`;
}

export function formatPhaseCount({
  phase = "",
  done = 0,
  total = 0,
  phaseDone = 0,
  phaseTotal = 0,
  payers = 0,
  totalDays = DEFAULT_LOOKBACK_DAYS,
} = {}) {
  if (phase === "payers") {
    const n = Math.max(0, Math.round(Number(payers) || 0));
    const safePhaseTotal = Number(phaseTotal) || 0;
    const safePhaseDone = Number(phaseDone) || 0;
    if (n > 0 && safePhaseTotal > 0) {
      const checked = Math.max(0, Math.min(n, Math.round((safePhaseDone / safePhaseTotal) * n)));
      return `${checked} of ${n} payers checked`;
    }
    if (n === 1) return "Checking 1 payer";
    if (n > 1) return `Checking ${n} payers`;
    return "Checking payers";
  }
  return formatDaysScanned({ done, total, totalDays });
}

export function combinedProgressFraction({ phase = "", done = 0, total = 0, phaseDone = 0, phaseTotal = 0 } = {}) {
  if (phase === "payers") {
    const pFrac = phaseTotal > 0 ? Math.max(0, Math.min(1, phaseDone / phaseTotal)) : 0;
    return PHASE1_WEIGHT + (1 - PHASE1_WEIGHT) * pFrac;
  }
  if (phase === "logs") {
    if (total <= 0) return null;
    const lFrac = Math.max(0, Math.min(1, done / total));
    return PHASE1_WEIGHT * lFrac;
  }
  return total > 0 && done >= 0 ? Math.max(0, Math.min(1, done / total)) : null;
}

export function formatSummaryStatusLine(state) {
  if (!state) return null;
  if (state.status === "scanning") {
    const n = Math.max(1, Math.round(Number(state.minutes) || 1));
    const unit = n === 1 ? "1 minute" : `${n} minutes`;
    return {
      prefix: `Full report: scanning, about ${unit}. `,
      linkText: "Jump to it ↓",
      href: "#sellerStep",
    };
  }
  if (state.status === "ready") {
    return {
      prefix: "Full report ready: 1 USDC. ",
      linkText: "Jump to it ↓",
      href: "#sellerStep",
    };
  }
  return null;
}

function defaultWaitForVisible(signal) {
  if (typeof document === "undefined" || document.visibilityState !== "hidden") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const finish = () => {
      document.removeEventListener("visibilitychange", onChange);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const onChange = () => {
      if (document.visibilityState !== "hidden") finish();
    };
    document.addEventListener("visibilitychange", onChange);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

function readHeaderNumber(response, name) {
  const raw = response?.headers?.get?.(name);
  if (raw == null || raw === "") return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

// Polls POST /api/seller-report?event=offer sequentially (strictly one in-flight request).
// Emits calm progress updates while 202 cursors return and ticks down between updates by
// elapsed time, resumes after hidden-tab network interruptions without starting a duplicate
// scan, and resolves to ready (200) or error (409/503).
export async function pollOffer({
  post,
  signal,
  onState = () => {},
  now = () => Date.now(),
  showDelayMs = 800,
  tickMs = DEFAULT_TICK_MS,
  initialMinutes = DEFAULT_INITIAL_MINUTES,
  maxPolls = 160,
  retryDelays = QUIET_RETRY_MS,
  isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden",
  waitForVisible = defaultWaitForVisible,
  maxHiddenResumes = 5,
}) {
  const startedAt = now();
  const estimator = createScanEstimator({ startedAt, initialMinutes });
  let cursor = "";
  let polls = 0;
  let hiddenResumes = 0;
  let shownProgress = false;
  let lastEmittedMinutes = null;
  let lastProgress = { done: 0, total: 0, phase: "", phaseDone: 0, phaseTotal: 0, payers: 0 };
  let showTimer = null;
  let tickTimer = null;

  const stopTimers = () => {
    if (showTimer !== null) {
      clearTimeout(showTimer);
      showTimer = null;
    }
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  };

  const emitState = (minutes, prog = lastProgress) => {
    if (signal?.aborted) return;
    lastEmittedMinutes = minutes;
    const fraction = combinedProgressFraction(prog);
    const days = daysScanned({ done: prog.done, total: prog.total });
    onState({
      status: "scanning",
      minutes,
      text: formatProgressCopy(minutes, prog.phase || "logs"),
      fraction,
      days,
      daysText: formatPhaseCount(prog),
      phase: prog.phase || "logs",
    });
  };

  const startTickTimer = () => {
    if (tickTimer !== null || !(tickMs > 0) || signal?.aborted) return;
    tickTimer = setInterval(() => {
      if (signal?.aborted || !shownProgress) return;
      const nextMinutes = estimator.tick(now());
      if (nextMinutes !== lastEmittedMinutes) {
        emitState(nextMinutes);
      }
    }, tickMs);
    if (typeof tickTimer.unref === "function") tickTimer.unref();
  };

  const emitScanning = (prog = {}) => {
    if (signal?.aborted) return;
    shownProgress = true;
    const nextProg = {
      done: prog.done || 0,
      total: prog.total || 0,
      phase: prog.phase || "",
      phaseDone: prog.phaseDone || 0,
      phaseTotal: prog.phaseTotal || 0,
      payers: prog.payers || 0,
    };
    lastProgress = nextProg;
    const combined = combinedProgressFraction(nextProg);
    const estInput = nextProg.phase && combined != null
      ? { done: Math.round(combined * 1000), total: 1000, now: now() }
      : { done: nextProg.done, total: nextProg.total, now: now() };
    const minutes = estimator.update(estInput);
    emitState(minutes, nextProg);
    startTickTimer();
  };

  if (showDelayMs > 0) {
    showTimer = setTimeout(() => {
      showTimer = null;
      if (!shownProgress && !signal?.aborted) emitScanning();
    }, showDelayMs);
  }
  signal?.addEventListener("abort", stopTimers, { once: true });

  try {
    while (polls <= maxPolls) {
      if (signal?.aborted) return { status: "aborted" };
      let response;
      try {
        response = await quietly(() => post(cursor ? "&cursor=" + encodeURIComponent(cursor) : ""),
          { signal, delays: retryDelays, stop: isHidden });
      } catch {
        if (showTimer !== null) {
          clearTimeout(showTimer);
          showTimer = null;
        }
        if (signal?.aborted) return { status: "aborted" };
        if (isHidden() && hiddenResumes < maxHiddenResumes) {
          hiddenResumes++;
          await waitForVisible(signal);
          if (signal?.aborted) return { status: "aborted" };
          continue;
        }
        const err = { status: "error", code: 0, message: OFFER_ERROR_MESSAGE };
        onState(err);
        return err;
      }
      if (showTimer !== null) {
        clearTimeout(showTimer);
        showTimer = null;
      }
      if (signal?.aborted) return { status: "aborted" };

      if (response.status === 202) {
        const nextCursor = await response.text();
        if (signal?.aborted) return { status: "aborted" };
        if (polls >= maxPolls) {
          const err = { status: "error", code: 202, message: OFFER_ERROR_MESSAGE };
          onState(err);
          return err;
        }
        cursor = nextCursor;
        polls++;
        const done = readHeaderNumber(response, "X-Scan-Done");
        const total = readHeaderNumber(response, "X-Scan-Total");
        const phase = response?.headers?.get?.("X-Scan-Phase") || "";
        const phaseDone = readHeaderNumber(response, "X-Scan-Phase-Done");
        const phaseTotal = readHeaderNumber(response, "X-Scan-Phase-Total");
        const payers = readHeaderNumber(response, "X-Scan-Payers");
        emitScanning({ done, total, phase, phaseDone, phaseTotal, payers });
        continue;
      }

      if (response.status === 200) {
        const html = await response.text();
        if (signal?.aborted) return { status: "aborted" };
        const ready = { status: "ready", html };
        onState(ready);
        return ready;
      }

      let message = OFFER_ERROR_MESSAGE;
      if (response.status === 429) message = REFUSED_MESSAGE;
      if (response.status === 409) {
        const body = await response.json?.().catch(() => null);
        if (signal?.aborted) return { status: "aborted" };
        message = REASON_MESSAGES[body?.reason] || message;
      }
      const err = { status: "error", code: response.status, message };
      onState(err);
      return err;
    }

    const err = { status: "error", code: 202, message: OFFER_ERROR_MESSAGE };
    onState(err);
    return err;
  } finally {
    stopTimers();
  }
}
