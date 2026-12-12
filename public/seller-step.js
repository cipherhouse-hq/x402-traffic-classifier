const query = new URLSearchParams(location.search);
const step = document.getElementById("sellerStep");
let current;
export async function updateOffer(address) {
  current?.abort();
  const controller = current = new AbortController();
  const {signal} = controller;
  step.hidden = true;
  step.onclick = null;
  const params = new URLSearchParams({address, src: query.get("src") || query.get("utm_source") || query.get("utm") || "direct"});
  const post = (event, extra = "") => fetch("/api/seller-report?" + params + "&event=" + event + extra,
    {method:"POST", signal});
  async function show(response) {
    const html = await response.text();
    if (signal.aborted || ![200,402].includes(response.status)) return;
    step.innerHTML = html;
    step.hidden = !html;
  }
  await show(await post("offer"));
  if (signal.aborted || !step.querySelector("button")) return;
  const observer = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting)) {
      observer.disconnect();
      post("view").catch(() => {});
    }
  });
  observer.observe(step);
  signal.addEventListener("abort", () => observer.disconnect());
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
