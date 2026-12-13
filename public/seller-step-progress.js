export const DEFAULT_INITIAL_MINUTES = 5;
export const DEFAULT_LOOKBACK_DAYS = 30;
export const OFFER_ERROR_MESSAGE = "Full report unavailable because the scan could not be saved.";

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
    return Math.max(1, Math.min(15, Math.ceil(remainingMs / 60000)));
  }
  const remainingMs = initialMinutes * 60000 - safeElapsed;
  return Math.max(1, Math.ceil(remainingMs / 60000));
}

export function formatProgressCopy(minutes) {
  const n = Math.max(1, Math.round(Number(minutes) || 1));
  const unit = n === 1 ? "1 minute" : `${n} minutes`;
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
// Emits calm progress updates while 202 cursors return, resumes after hidden-tab network
// interruptions without starting a duplicate scan, and resolves to ready (200) or error (409/503).
export async function pollOffer({
  post,
  signal,
  onState = () => {},
  now = () => Date.now(),
  showDelayMs = 800,
  initialMinutes = DEFAULT_INITIAL_MINUTES,
  maxPolls = 64,
  isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden",
  waitForVisible = defaultWaitForVisible,
  maxHiddenResumes = 5,
}) {
  const startedAt = now();
  let cursor = "";
  let polls = 0;
  let hiddenResumes = 0;
  let shownProgress = false;
  let timer = null;

  const emitScanning = ({ done = 0, total = 0 } = {}) => {
    if (signal?.aborted) return;
    shownProgress = true;
    const elapsedMs = Math.max(0, now() - startedAt);
    const minutes = estimateRemainingMinutes({ done, total, elapsedMs, initialMinutes });
    const fraction = total > 0 && done >= 0 ? Math.max(0, Math.min(1, done / total)) : null;
    const days = daysScanned({ done, total });
    onState({
      status: "scanning",
      minutes,
      text: formatProgressCopy(minutes),
      fraction,
      days,
      daysText: formatDaysScanned({ done, total }),
    });
  };

  const clearShowTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  if (showDelayMs > 0) {
    timer = setTimeout(() => {
      timer = null;
      if (!shownProgress && !signal?.aborted) emitScanning();
    }, showDelayMs);
  }
  signal?.addEventListener("abort", clearShowTimer, { once: true });

  try {
    while (polls <= maxPolls) {
      if (signal?.aborted) return { status: "aborted" };
      let response;
      try {
        response = await post(cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
      } catch {
        clearShowTimer();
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
      clearShowTimer();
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
        emitScanning({ done, total });
        continue;
      }

      if (response.status === 200) {
        const html = await response.text();
        if (signal?.aborted) return { status: "aborted" };
        const ready = { status: "ready", html };
        onState(ready);
        return ready;
      }

      const err = { status: "error", code: response.status, message: OFFER_ERROR_MESSAGE };
      onState(err);
      return err;
    }

    const err = { status: "error", code: 202, message: OFFER_ERROR_MESSAGE };
    onState(err);
    return err;
  } finally {
    clearShowTimer();
  }
}
