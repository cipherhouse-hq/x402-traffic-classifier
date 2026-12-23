// The one place that says on which hosts the report can be bought. Every other host, branch previews
// and deployment addresses too, answers "closed" and shows no price. Empty: closed everywhere.
export const PAYMENT_HOSTS = ["x402.ratingplay.cc", "cipherhouse-x402-classifier.pages.dev"];

export const paymentsOpenAt = url => PAYMENT_HOSTS.includes(new URL(url).hostname);
