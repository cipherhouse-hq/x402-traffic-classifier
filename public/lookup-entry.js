const BASE_ADDR_RE = /^0x[a-fA-F0-9]{40}$/;
export const INVALID_ADDR_MSG = "Enter a valid Base address (0x followed by 40 hex characters).";

export function isValidBaseAddress(addr) {
  return BASE_ADDR_RE.test(String(addr || "").trim());
}

// One sample seller (the first /lookup/ example, not AX1). ?demo=<page> keeps its lookups apart
// from lookups of a visitor's own address.
export const SAMPLE_SELLER = "0x2588c78ddb0015f033fba8485beeae8e9a05db63";

export function initSampleSellerButtons(doc) {
  doc.querySelectorAll("button[data-sample-seller]").forEach((button) => {
    button.addEventListener("click", () => {
      const panel = button.closest(".lookup-panel") || button.parentElement;
      const input = panel.querySelector('input[name="address"]');
      if (input) input.value = SAMPLE_SELLER;
      window.location.assign(`/lookup/${SAMPLE_SELLER}/?demo=${button.getAttribute("data-sample-seller")}`);
    });
  });
}

export function normalizeAddress(addr) {
  return String(addr || "").trim().toLowerCase();
}

export function resolveLookupSubmission(rawAddr) {
  const trimmed = String(rawAddr || "").trim();
  if (!isValidBaseAddress(trimmed)) {
    return { ok: false, error: INVALID_ADDR_MSG };
  }
  const address = normalizeAddress(trimmed);
  return {
    ok: true,
    address,
    url: `/lookup/${address}/`,
  };
}

// The tag this visit arrived with: this page's URL, else the same-site page that linked here.
export function arrivalTag(href, referrer) {
  for (const raw of [href, referrer]) {
    try {
      const url = new URL(raw);
      if (url.origin !== new URL(href).origin) continue;
      for (const key of ["src", "utm_source"]) {
        const value = url.searchParams.get(key);
        if (value) return `&${key}=${encodeURIComponent(value.slice(0, 40))}`;
      }
    } catch {
      // No referrer
    }
  }
  return "";
}

export function sendLookupSubmitBeacon(entry, extra = "") {
  if (!entry) return;
  const endpoint = `/api/lookup-submit?entry=${encodeURIComponent(entry)}${extra}`;
  try {
    if (typeof navigator !== "undefined" && navigator.sendBeacon) {
      navigator.sendBeacon(endpoint, "");
      return;
    }
    if (typeof fetch === "function") {
      fetch(endpoint, { method: "POST", keepalive: true }).catch(() => {});
    }
  } catch {
    // Non-blocking metrics event
  }
}

export function initLookupEntryForms(doc) {
  const d = doc || (typeof document !== "undefined" ? document : null);
  if (!d) return;
  initSampleSellerButtons(d);
  const forms = d.querySelectorAll("form[data-lookup-entry]");
  forms.forEach((form) => {
    const entry = form.getAttribute("data-lookup-entry");
    const input = form.querySelector('input[name="address"]');
    const panel = form.closest(".lookup-panel") || form.parentElement;
    const errorEl = panel ? panel.querySelector(".lookup-validation") : null;
    if (!input) return;

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const res = resolveLookupSubmission(input.value);
      if (!res.ok) {
        if (errorEl) {
          errorEl.textContent = res.error;
          errorEl.hidden = false;
        }
        input.focus();
        return;
      }
      if (errorEl) {
        errorEl.textContent = "";
        errorEl.hidden = true;
      }
      const here = typeof window !== "undefined" ? window.location : null;
      const tag = here ? arrivalTag(here.href, d.referrer) : "";
      const fromSample = /[?&]demo=home(&|$)/.test(here?.search || "");
      if (entry === "sample") {
        sendLookupSubmitBeacon(entry, tag);
        // src=sample is what the lookup route counts as sample_to_lookup; pos only marks the box.
        const pos = form.getAttribute("data-lookup-pos");
        res.url += "?src=sample" + (/^(top|findings)$/.test(pos || "") ? "&pos=" + pos : "");
      }
      else sendLookupSubmitBeacon(entry, fromSample ? "&from=sample" + tag : "");
      if (typeof window !== "undefined" && window.location) {
        window.location.assign(res.url);
      }
    });
  });
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => initLookupEntryForms(document));
  } else {
    initLookupEntryForms(document);
  }
}
