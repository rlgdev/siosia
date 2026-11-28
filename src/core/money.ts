// 2.16 (PAY-13, V112): one rounding rule for money on both sides — Postgres' round(numeric, 2): on the
// number's decimal digits, half a cent away from zero. The engine, the app's price preview and the
// server then agree to the cent (10.70/h × 45 min = 8.025 → 8.03, never the binary 8.02).
// No imports: shared by the engine and the screens.

/**
 * 2.15 (V104): whole cents as Postgres' numeric round(x, 2) gives them — on the number's decimal
 * digits (119.995 → 12000, not the binary 119.99499… → 11999), half away from zero (−0.005 → −1).
 */
export const cents = (x: number): number => {
  const a = Math.abs(x);
  const s = String(a);
  const c = s.includes("e") ? Math.round(a * 100) : Math.round(Number(`${s}e2`));
  return x < 0 ? -c : c;
};

/** Money to the cent, as round(x::numeric, 2) (twin of the SQL). */
export const round2 = (x: number): number => cents(x) / 100;

/** A finite decimal as an exact integer and its power of ten ("10.7" → 107n, 1). */
function exact(x: number): { n: bigint; scale: number } | null {
  if (!Number.isFinite(x)) return null;
  const s = String(Math.abs(x));
  if (s.includes("e")) return null;
  const [int, frac = ""] = s.split(".");
  const n = BigInt(int + frac);
  return { n: x < 0 ? -n : n, scale: frac.length };
}

/**
 * The price of `minutes` at `perHour` — round(per_hour * minutes / 60.0, 2) as Postgres computes it:
 * exact decimal arithmetic, half a cent away from zero (10.70 × 45 / 60 = 8.025 → 8.03).
 */
export function priceFor(perHour: number, minutes: number): number {
  const r = exact(perHour);
  const m = exact(minutes);
  if (!r || !m) return round2((perHour * minutes) / 60);
  // value = r.n · m.n / (10^(r.scale + m.scale) · 60); in cents: · 100
  const num = r.n * m.n * 100n;
  const den = 10n ** BigInt(r.scale + m.scale) * 60n;
  const neg = num < 0n;
  const a = neg ? -num : num;
  let q = a / den;
  if ((a % den) * 2n >= den) q += 1n;
  const c = Number(q);
  return (neg ? -c : c) / 100;
}
