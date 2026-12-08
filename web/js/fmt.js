// Formatting for BigInt base-unit amounts, WAD fractions and 1e36 prices.

export const WAD = 10n ** 18n;
export const PRICE_SCALE = 10n ** 36n;

export function units(v, decimals, maxFrac = 4) {
  v = BigInt(v);
  const neg = v < 0n;
  if (neg) v = -v;
  const d = 10n ** BigInt(decimals);
  const whole = v / d;
  let frac = (v % d).toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "");
  const w = whole.toLocaleString("en-US");
  return (neg ? "-" : "") + (frac ? `${w}.${frac}` : w);
}

// Compact form for large figures: 1.25M, 830.4K.
export function compact(v, decimals) {
  const n = Number(BigInt(v)) / 10 ** decimals;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e4) return (n / 1e3).toFixed(1) + "K";
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function pct(wad, digits = 2) {
  return (Number(BigInt(wad)) / 1e16).toFixed(digits) + "%";
}

export function ratio(wad) {
  const n = Number(BigInt(wad)) / 1e18;
  if (!isFinite(n) || n > 1e6) return "∞";
  return n.toFixed(2);
}

// Human price from a 1e36-scaled base-unit price and the two decimals.
export function price(p, loanDec, collDec, digits = 4) {
  const n = Number(BigInt(p)) / 1e36 * 10 ** (collDec - loanDec);
  if (n === 0) return "0";
  if (n < 0.0001) return n.toExponential(3);
  return n.toLocaleString("en-US", { maximumFractionDigits: digits });
}

// Parse a user-typed decimal into base units; returns null if invalid.
// Digits and one dot only: a comma is refused rather than guessed at, since
// "1,5" and "1,500" mean different amounts to different readers.
export function parseUnits(text, decimals) {
  const s = String(text).trim();
  if (!/^\d*(\.\d*)?$/.test(s) || s === "" || s === ".") return null;
  const [w, f = ""] = s.split(".");
  if (f.length > decimals) return null;
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

// parseUnits with the reason when the text is not an amount:
// { value } or { error }.
export function parseAmount(text, decimals) {
  const s = String(text).trim();
  const value = parseUnits(s, decimals);
  if (value !== null) return { value };
  if (s.includes(",")) return { error: "Use a dot for decimals and no thousands separators, like 1500 or 1.5." };
  if (/^\d*\.\d+$/.test(s)) return { error: `At most ${decimals} decimals.` };
  return { error: "Enter a valid amount." };
}

export function short(addr) {
  return addr ? `${addr.slice(0, 8)}…${addr.slice(-6)}` : "";
}

// A moment given in milliseconds, as HH:MM:SS UTC.
export function clock(ms) {
  return new Date(ms).toISOString().slice(11, 19) + " UTC";
}

// A moment given in seconds, as YYYY-MM-DD HH:MM UTC ("n/a" if no date can
// show it: a malformed time must not stop the page rendering).
export function when(unix) {
  const d = new Date(Number(unix) * 1000);
  return Number.isNaN(d.getTime()) ? "n/a" : d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

export function countdown(unix) {
  let s = Number(unix) - Math.floor(Date.now() / 1000);
  if (s <= 0) return "ready";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `in ${h} h ${m} min` : `in ${m} min`;
}

export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
