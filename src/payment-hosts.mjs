// The one place that says on which hosts the report can be bought. Every other host, branch previews
// and deployment addresses too, answers "closed" and shows no price. Empty: closed everywhere.
// Closed since 2026-12-23 (owner) until a paid report is verified. Reopen: ["x402.ratingplay.cc", "cipherhouse-x402-classifier.pages.dev"].
export const PAYMENT_HOSTS = [];

export const paymentsOpenAt = url => PAYMENT_HOSTS.includes(new URL(url).hostname);
