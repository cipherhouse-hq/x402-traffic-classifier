import {signPayment} from "./report-wallet.js";
import { ineligibleReason, unavailable } from "./live-report.js?live=1";
import { pollOffer, formatSummaryStatusLine, quietly } from "./seller-step-progress.js?live=10";
const query = new URLSearchParams(location.search);
const step = document.getElementById("sellerStep");
const summaryStatus = document.getElementById("reportStatusLine");
let current, resumed;
// The free scan could not be read in this browser. The server can still make the report by itself.
const SERVER_CAN_SCAN = new Set(["RATE_LIMITED", "TIMEOUT", "NETWORK_ERROR", "INCOMPLETE"]);
const WAITING = "<p>Waiting for the payment to confirm...</p><div class='progress' role='progressbar' aria-label='Waiting for confirmation'></div>";
const FAILED = "<p>The payment did not go through. Nothing was charged.</p><button>Try again</button>";
const PENDING = "<p>We are still checking this payment. Do not pay again. Press Check payment in a minute.</p><button>Check payment</button>";
const SAME_PAYMENT_TRIES = 3, SAME_PAYMENT_MS = 2500;
const attributionSource = () => query.get("src") || query.get("utm_source") || query.get("utm") || "direct";
// Scans already counted as not eligible: looking the same result up again adds nothing.
const counted = new Set();

function updateSummaryStatus(state) {
  if (!summaryStatus) return;
  const line = formatSummaryStatusLine(state);
  if (!line) {
    summaryStatus.hidden = true;
    summaryStatus.replaceChildren();
    return;
  }
  let textNode = summaryStatus.firstChild;
  let link = summaryStatus.querySelector("a");
  if (!textNode || textNode.nodeType !== 3 || !link) {
    summaryStatus.replaceChildren();
    textNode = document.createTextNode(line.prefix);
    link = document.createElement("a");
    link.href = line.href;
    link.textContent = line.linkText;
    summaryStatus.append(textNode, link);
  } else {
    if (textNode.nodeValue !== line.prefix) textNode.nodeValue = line.prefix;
    if (link.textContent !== line.linkText) link.textContent = line.linkText;
  }
  summaryStatus.hidden = false;
}

export function resetOffer() {
  current?.abort();
  resumed = null;
  step.hidden = true;
  step.onclick = null;
  step.replaceChildren();
  updateSummaryStatus(null);
}

// The signed payment stays in this browser until its report was opened. Sending it again never charges
// twice: the server finds the order it belongs to.
const storageKey = address => "seller-payment:" + address;
function readPending(address) {
  try { return JSON.parse(localStorage.getItem(storageKey(address))); } catch { return null; }
}

const startCall = (address, to, signal, headers) => fetch("/api/seller-report?" +
  new URLSearchParams({ address, to, src: attributionSource(), event: "start" }), { method: "POST", signal, headers });

async function finishPayment(address, pending, signal) {
  step.innerHTML = WAITING;
  step.hidden = false;
  for (let i = 0; i < SAME_PAYMENT_TRIES; i++) {
    if (i) await new Promise(resolve => setTimeout(resolve, SAME_PAYMENT_MS * i + Math.random() * 500));
    if (signal.aborted) return;
    try {
      const response = await startCall(address, pending.to, signal, { "PAYMENT-SIGNATURE": pending.payment });
      const body = await response.text();
      if (signal.aborted) return;
      if (response.status === 200 && body.includes("/report?address=")) {
        step.innerHTML = body;
        return;
      }
      if (response.status === 402 && JSON.parse(body).charged === false) {
        localStorage.removeItem(storageKey(address));
        step.innerHTML = FAILED;
        return;
      }
    } catch { /* No answer from the shop: the same payment goes again. */ }
  }
  if (!signal.aborted) step.innerHTML = PENDING;
}

async function pay(address, to, signal) {
  const pending = readPending(address);
  if (pending) return finishPayment(address, pending, signal);
  try {
    const response = await quietly(() => startCall(address, to, signal), { signal });
    if (response.status !== 402) throw Error();
    const challenge = JSON.parse(atob(response.headers.get("PAYMENT-REQUIRED")));
    if (!window.ethereum) {
      step.innerHTML = "<p>Open this page in a wallet browser that supports Base.</p><button>Try again</button>";
      return;
    }
    const payment = await signPayment(challenge, window.ethereum);
    if (signal.aborted) return;
    // Stored before it is sent, so that a reload can ask again.
    localStorage.setItem(storageKey(address), JSON.stringify({ payment, to }));
  } catch {
    if (!signal.aborted) step.innerHTML = FAILED;
    return;
  }
  return finishPayment(address, readPending(address), signal);
}

function listen(address, to, signal) {
  step.onclick = event => {
    // The link holds the report from now on.
    if (event.target.matches("a")) return localStorage.removeItem(storageKey(address));
    if (!event.target.matches("button")) return;
    event.target.disabled = true;
    void pay(address, to, signal);
  };
}

// A payment made in this browser finishes first, whether or not the seller can be scanned now.
export function resumePayment(address) {
  const pending = readPending(address);
  if (!pending?.payment) return;
  resetOffer();
  resumed = address;
  const { signal } = current = new AbortController();
  listen(address, pending.to, signal);
  return finishPayment(address, pending, signal);
}

export async function updateOffer(address, scan, error) {
  if (resumed === address) return;
  resetOffer();
  const reason = unavailable(scan, error);
  if (reason && !(error && !error.refused && SERVER_CAN_SCAN.has(error.code))) {
    const metricReason = ineligibleReason(scan, error);
    const countKey = [address, scan?.scanned_to_block, metricReason].join(":");
    if (metricReason && !counted.has(countKey)) {
      counted.add(countKey);
      fetch("/api/lookup-event?src=" + encodeURIComponent(attributionSource()) + "&reason=" + encodeURIComponent(metricReason),
        {method:"POST", keepalive:true}).catch(() => {});
    }
    step.textContent = reason;
    step.hidden = false;
    return;
  }
  const controller = current = new AbortController();
  const {signal} = controller;
  step.hidden = true;
  step.onclick = null;
  // Without a block the server picks the current one and names it in its first answer.
  const params = new URLSearchParams({address, ...(!reason && {to:scan.report.to}), src: attributionSource()});
  const post = async (event, extra = "") => {
    const response = await fetch("/api/seller-report?" + params + "&event=" + event + extra, {method:"POST", signal});
    const to = response.headers?.get("X-Scan-To");
    if (to && !params.has("to")) params.set("to", to);
    return response;
  };
  function renderProgress({ text, fraction, daysText }) {
    if (signal.aborted) return;
    let statusEl = step.querySelector(".scan-status");
    if (!statusEl) {
      step.innerHTML =
        '<h3>Full report for this address</h3>' +
        '<p class="scan-status" aria-live="polite"></p>' +
        '<div class="scan-track" aria-hidden="true"><div class="scan-fill"></div></div>' +
        '<p class="scan-count num" aria-live="off"></p>';
      statusEl = step.querySelector(".scan-status");
    }
    if (statusEl.textContent !== text) statusEl.textContent = text;
    const fill = step.querySelector(".scan-fill");
    if (fill) {
      const pct = fraction == null ? 0 : Math.round(fraction * 1000) / 10;
      fill.style.width = `${pct}%`;
    }
    const countEl = step.querySelector(".scan-count");
    if (countEl && daysText && countEl.textContent !== daysText) {
      countEl.textContent = daysText;
    }
    step.hidden = false;
  }
  const outcome = await pollOffer({
    post: (extra) => post("offer", extra),
    signal,
    onState: (state) => {
      if (signal.aborted) return;
      if (state.status === "scanning") {
        renderProgress(state);
        updateSummaryStatus(state);
      } else if (state.status === "ready") {
        step.innerHTML = state.html;
        step.hidden = !state.html;
        updateSummaryStatus(state.html ? state : null);
      } else if (state.status === "error") {
        step.textContent = state.message;
        step.hidden = false;
        updateSummaryStatus(null);
      }
    },
  });
  if (signal.aborted) return;
  if (outcome.status !== "ready" || !outcome.html) {
    // Closed, or the server could not read the chain either: the reason of the free scan stands.
    if (reason && (outcome.status === "ready" || outcome.code >= 500 || outcome.code === 429 || !outcome.code)) {
      step.textContent = reason;
      step.hidden = false;
    }
    return;
  }
  listen(address, params.get("to"), signal);
  const observer = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting)) {
      observer.disconnect();
      post("view").catch(() => {});
    }
  });
  observer.observe(step);
  signal.addEventListener("abort", () => observer.disconnect());
}
