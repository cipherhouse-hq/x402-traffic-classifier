import {signPayment} from "./report-wallet.js";
import { ineligibleReason, unavailable } from "./live-report.js?live=1";
import { pollOffer, formatSummaryStatusLine } from "./seller-step-progress.js?live=7";
const query = new URLSearchParams(location.search);
const step = document.getElementById("sellerStep");
const summaryStatus = document.getElementById("reportStatusLine");
// New paid reports are closed (same switch as src/report-payment.mjs). A payment already made here still finishes.
export const paidStep = { closed: true };
let current;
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
  step.hidden = true;
  step.onclick = null;
  step.replaceChildren();
  updateSummaryStatus(null);
}

export async function updateOffer(address, scan, error) {
  resetOffer();
  const reason = unavailable(scan, error);
  if (reason) {
    const metricReason = ineligibleReason(scan, error);
    const countKey = [address, scan?.scanned_to_block, metricReason].join(":");
    if (metricReason && !counted.has(countKey)) {
      counted.add(countKey);
      const src = query.get("src") || query.get("utm_source") || query.get("utm") || "direct";
      fetch("/api/lookup-event?src=" + encodeURIComponent(src) + "&reason=" + encodeURIComponent(metricReason),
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
  const params = new URLSearchParams({address, to:scan.report.to, src: query.get("src") || query.get("utm_source") || query.get("utm") || "direct"});
  const post = (event, extra = "", headers = {}) => fetch("/api/seller-report?" + params + "&event=" + event + extra,
    {method:"POST", signal, headers});
  async function show(response) {
    const html = await response.text();
    if (signal.aborted || ![200,402].includes(response.status)) return;
    step.innerHTML = html;
    step.hidden = !html;
  }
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
  const live = location.hostname === "x402.ratingplay.cc" || location.hostname === "cipherhouse-x402-classifier.pages.dev";
  const storage = "seller-payment:"+address;
  let unfinished = null;
  try { if (live) unfinished = localStorage.getItem(storage); } catch { /* Storage is unavailable. */ }
  if (paidStep.closed && !unfinished) return;
  if (paidStep.closed) step.hidden = false;
  else if (!await offerReady()) return;

  async function offerReady() {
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
  if (signal.aborted || outcome.status !== "ready" || !step.querySelector("button")) return false;
  const observer = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting)) {
      observer.disconnect();
      post("view").catch(() => {});
    }
  });
  observer.observe(step);
  signal.addEventListener("abort", () => observer.disconnect());
  return true;
  }

  if (live) {
    const retry = () => {
      if (!signal.aborted) step.innerHTML = "<p>Payment confirmation is pending. Check your wallet before paying again.</p><button>Check payment</button>";
    };
    const complete = async (order, signature) => {
      const headers = {"X-Report-Recovery":order.key,"X-Report-Authorization":order.hint};
      const status = () => fetch("/api/seller-report?"+new URLSearchParams({
        address,to:order.to,src:params.get("src"),event:"status"
      }),{method:"POST",headers,signal});
      let result = signature ? await post("start","",{...headers,"PAYMENT-SIGNATURE":signature}) : await status();
      if (signature && result.status===402) {
        localStorage.removeItem(storage);
        throw Error("Rejected");
      }
      for (let i=0; i<12 && [503,202].includes(result.status); i++) {
        await new Promise(resolve=>setTimeout(resolve,2500));
        result = await status();
      }
      if (result.status!==200) return retry();
      await show(result);
      if (step.querySelector("a")) localStorage.removeItem(storage);
    };
    const waiting = "<p>Waiting for the payment to confirm...</p><div class='progress' role='progressbar' aria-label='Waiting for confirmation'></div>";
    const pay = async () => {
      let pending;
      try {
        pending = JSON.parse(localStorage.getItem(storage));
        if (pending) {
          step.innerHTML = waiting;
          return await complete(pending);
        }
        const response = await post("start");
        if (response.status!==402) throw Error();
        const challenge = JSON.parse(atob(response.headers.get("PAYMENT-REQUIRED")));
        if (!window.ethereum) {
          step.innerHTML = "<p>Open this page in a wallet browser that supports Base.</p><button>Try again</button>";
          return;
        }
        const signature = await signPayment(challenge,window.ethereum);
        if (signal.aborted) return;
        const {from,nonce} = JSON.parse(atob(signature)).payload.authorization;
        pending = {key:crypto.randomUUID(),to:scan.report.to,hint:from+":"+nonce};
        localStorage.setItem(storage,JSON.stringify(pending));
        step.innerHTML = waiting;
        await complete(pending,signature);
      } catch (err) {
        if (signal.aborted) return;
        if (pending && err.message!=="Rejected") return retry();
        step.innerHTML = "<p>The payment did not go through. Nothing was charged.</p><button>Try again</button>";
      }
    };
    step.onclick = event => {
      if (!event.target.matches("button")) return;
      event.target.disabled = true;
      void pay();
    };
    try { if (localStorage.getItem(storage)) void pay(); } catch { /* Storage is unavailable. */ }
    return;
  }
  let fail = query.get("mock") === "failed";
  step.onclick = async event => {
    if (!event.target.matches("button")) return;
    event.target.disabled = true;
    try {
      const response = await post("start");
      if (response.status !== 402 || !response.headers.has("payment-required")) throw Error();
      await show(response);
      if (query.get("mock") === "waiting") return;
      await new Promise(resolve => setTimeout(resolve, 1400));
      const result = await post("simulate", fail ? "&fail=1" : "");
      fail = false;
      if (![200,402].includes(result.status)) throw Error();
      await show(result);
    } catch {
      if (!signal.aborted) step.innerHTML = "<p>The payment did not go through. Nothing was charged.</p><button>Try again</button>";
    }
  };
}
