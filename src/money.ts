// Prices and amounts: what a bill in a local currency is in USDC, and what paying it with another token costs.
// Pure functions, so they can be tested without a network.

export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOL = "So11111111111111111111111111111111111111112";
export const USDC_DECIMALS = 6;

// Currencies a shop can charge in. CoinGecko quotes USDC in each of them.
export const CURRENCIES: Record<string, { name: string; digits: number }> = {
  usd: { name: "US dollar", digits: 2 },
  eur: { name: "Euro", digits: 2 },
  gbp: { name: "British pound", digits: 2 },
  inr: { name: "Indian rupee", digits: 2 },
  cad: { name: "Canadian dollar", digits: 2 },
  aud: { name: "Australian dollar", digits: 2 },
  sgd: { name: "Singapore dollar", digits: 2 },
  myr: { name: "Malaysian ringgit", digits: 2 },
  php: { name: "Philippine peso", digits: 2 },
  idr: { name: "Indonesian rupiah", digits: 0 },
  ngn: { name: "Nigerian naira", digits: 2 },
  brl: { name: "Brazilian real", digits: 2 },
  jpy: { name: "Japanese yen", digits: 0 },
  aed: { name: "UAE dirham", digits: 2 },
};

// A paying customer may pay at most this much over CoinGecko's price; worse routes are not offered.
export const MAX_OVER_MARKET_PCT = 3;
// SOL kept back for network fees and for opening token accounts.
export const SOL_RESERVE = 0.01;

/** The USDC a bill comes to, in raw units (6 decimals), rounded up to the cent so the shop is never short. */
export function usdcForBill(amount: number, fiatPerUsdc: number): bigint {
  if (!(amount > 0) || !(fiatPerUsdc > 0)) throw new Error("Amount and rate must be positive");
  const usdc = amount / fiatPerUsdc;
  const cents = Math.ceil(Number((usdc * 100).toFixed(6)));
  return BigInt(cents) * 10_000n;
}

export const fromRaw = (raw: bigint | string | number, decimals: number) => Number(raw) / 10 ** decimals;

export interface Holding {
  mint: string;
  symbol: string;
  name: string;
  decimals: number;
  amount: number; // whole tokens the wallet can spend
  priceUsd: number | null; // CoinGecko
  liquidityUsd: number; // CoinGecko: total reserve in the token's pools
  image: string | null;
}

/** Which holdings could pay a bill worth `billUsd`: priced by CoinGecko, enough of them, and enough liquidity to swap. */
export function candidates(holdings: Holding[], billUsd: number): Holding[] {
  return holdings
    .filter((h) => h.mint === USDC || (h.priceUsd != null && h.priceUsd > 0))
    .filter((h) => (h.mint === USDC ? h.amount : h.amount * (h.priceUsd ?? 0)) >= billUsd * 1.01)
    .filter((h) => h.mint === USDC || h.liquidityUsd >= Math.max(10_000, billUsd * 20))
    .sort((a, b) => (a.mint === USDC ? -1 : b.mint === USDC ? 1 : b.liquidityUsd - a.liquidityUsd));
}

/** How much more than CoinGecko's price a payment costs, in percent of the bill. */
export function overMarketPct(paidTokens: number, priceUsd: number, billUsd: number): number {
  return ((paidTokens * priceUsd - billUsd) / billUsd) * 100;
}

/** A plain sentence for a payment option. */
export function optionLine(symbol: string, maxTokens: number, overPct: number): string {
  const amount = maxTokens >= 1000 ? maxTokens.toLocaleString("en-US", { maximumFractionDigits: 0 }) : maxTokens.toPrecision(4);
  if (overPct <= 0.05) return `Pay up to ${amount} ${symbol}, at the market price.`;
  return `Pay up to ${amount} ${symbol}, ${overPct.toFixed(2)}% above the market price.`;
}
