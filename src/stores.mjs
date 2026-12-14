import { d1Store, isD1 } from "./d1-store.mjs";

// Metrics counters, funnel events and seller-report scan state live in the REPORT_CLAIMS
// D1 database when it is bound; the KV namespaces are only read for older keys.
const cache = new WeakMap();

function cached(env, name, make) {
  let entry = cache.get(env);
  if (!entry) cache.set(env, (entry = {}));
  return (entry[name] ||= make());
}

export function metricsStore(env) {
  if (!env) return null;
  if (isD1(env.REPORT_CLAIMS)) return cached(env, "metrics", () => d1Store(env.REPORT_CLAIMS, "metrics", env.METRICS_KV || null));
  return env.METRICS_KV || null;
}

export function reportStore(env) {
  if (!env) return null;
  if (isD1(env.REPORT_CLAIMS)) return cached(env, "reports", () => d1Store(env.REPORT_CLAIMS, "reports", env.SELLER_REPORTS || null));
  return env.SELLER_REPORTS || null;
}
