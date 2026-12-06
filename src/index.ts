// Gullak API (Cloudflare Worker). Holds the CoinGecko and Helius keys; the page in public/ calls it.
//   GET  /v1/rates?currency=inr          what one USDC is worth in that currency (CoinGecko)
//   POST /v1/invoices                    create a bill {shop, amount, currency, label}
//   GET  /v1/invoices/:id                the bill and whether it has been paid
//   GET  /v1/invoices/:id/options?wallet= which of the wallet's tokens can pay it, and at what cost
//   GET  /v1/pay/:id, POST /v1/pay/:id   Solana Pay transaction request: wallets scan it and get a ready-to-sign payment

import { AddressLookupTableAccount, PublicKey, VersionedTransaction } from "@solana/web3.js";
import {
  CURRENCIES,
  MAX_OVER_MARKET_PCT,
  SOL,
  SOL_RESERVE,
  USDC,
  USDC_DECIMALS,
  candidates,
  fromRaw,
  optionLine,
  overMarketPct,
  usdcForBill,
  type Holding,
} from "./money.ts";
import { isWallet, paymentMessage, usdcReceived, type JupIx, type ParsedTx, type SwapParts } from "./solana.ts";

interface Env {
  COINGECKO_API_KEY: string;
  HELIUS_API_KEY: string;
  COINGECKO_PLAN?: string;
  INVOICES: KVNamespace;
  ASSETS: { fetch: (req: Request) => Promise<Response> };
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...CORS } });
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const JUP = "https://lite-api.jup.ag/swap/v1";
const LINK_HOURS = 24;
const MAX_OPTIONS = 5;
const PRIORITY_MICROLAMPORTS = 100_000; // 0.1 lamport per compute unit: well under a cent for a payment

// ---------- data sources ----------

function coingecko(env: Env, ctx: ExecutionContext) {
  const pro = env.COINGECKO_PLAN === "pro";
  const base = pro ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  const header = pro ? "x-cg-pro-api-key" : "x-cg-demo-api-key";
  return async (path: string, ttl = 60): Promise<any> => {
    const key = new Request(`https://cache.gullak/cg${path}`);
    const cache = (caches as unknown as { default: Cache }).default;
    const hit = await cache.match(key);
    if (hit) return hit.json();
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(base + path, { headers: { [header]: env.COINGECKO_API_KEY, accept: "application/json" } });
      if (res.status === 429) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      if (!res.ok) throw new HttpError(502, `CoinGecko ${res.status}`);
      const body = await res.text();
      ctx.waitUntil(cache.put(key, new Response(body, { headers: { "cache-control": `max-age=${ttl}` } })));
      return JSON.parse(body);
    }
    throw new HttpError(503, "CoinGecko is busy. Try again in a minute.");
  };
}

async function rpc(env: Env, method: string, params: unknown[]): Promise<any> {
  const res = await fetch(`https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body: any = await res.json().catch(() => ({}));
  if (body.error) throw new HttpError(502, `Solana RPC: ${body.error.message}`);
  return body.result;
}

async function rates(cg: ReturnType<typeof coingecko>, currency: string) {
  if (!CURRENCIES[currency]) throw new HttpError(400, "That currency isn't supported");
  const body = await cg(`/simple/price?ids=usd-coin&vs_currencies=usd,${currency}&include_last_updated_at=true`, 60);
  const c = body?.["usd-coin"];
  if (!(c?.[currency] > 0) || !(c?.usd > 0)) throw new HttpError(502, "CoinGecko has no rate for that currency right now");
  return { currency, fiatPerUsdc: Number(c[currency]), usdcUsd: Number(c.usd), at: Number(c.last_updated_at) };
}

// ---------- bills ----------

interface Invoice {
  id: string; // the Solana Pay reference
  shop: string;
  label: string;
  amount: number;
  currency: string;
  usdcRaw: string;
  fiatPerUsdc: number;
  usdcUsd: number;
  rateAt: number;
  createdAt: number;
  expiresAt: number;
  status: "open" | "paid";
  signature?: string;
  paidAt?: number;
}

async function createInvoice(env: Env, cg: ReturnType<typeof coingecko>, body: any): Promise<Invoice> {
  const shop = String(body?.shop ?? "").trim();
  if (!ADDRESS.test(shop) || !isWallet(shop)) throw new HttpError(400, "That isn't a Solana wallet address");
  const currency = String(body?.currency ?? "").toLowerCase();
  const amount = Number(body?.amount);
  if (!(amount > 0) || amount > 1e9) throw new HttpError(400, "Enter an amount");
  const label = String(body?.label ?? "").trim().slice(0, 60) || "Payment";
  const r = await rates(cg, currency);
  const usdcRaw = usdcForBill(amount, r.fiatPerUsdc);
  if (usdcRaw > 10_000n * 10n ** 6n) throw new HttpError(400, "Gullak is for everyday payments: up to 10,000 USDC");
  const id = new PublicKey(crypto.getRandomValues(new Uint8Array(32))).toBase58();
  const now = Math.floor(Date.now() / 1000);
  const inv: Invoice = {
    id, shop, label, amount, currency, usdcRaw: usdcRaw.toString(), fiatPerUsdc: r.fiatPerUsdc, usdcUsd: r.usdcUsd, rateAt: r.at,
    createdAt: now, expiresAt: now + LINK_HOURS * 3600, status: "open",
  };
  await env.INVOICES.put(`inv:${id}`, JSON.stringify(inv), { expirationTtl: 90 * 86400 });
  return inv;
}

async function loadInvoice(env: Env, id: string): Promise<Invoice> {
  if (!ADDRESS.test(id)) throw new HttpError(404, "No such bill");
  const raw = await env.INVOICES.get(`inv:${id}`);
  if (!raw) throw new HttpError(404, "No such bill");
  return JSON.parse(raw);
}

// Looks for a confirmed transaction that carries the bill's reference and pays the shop at least the bill.
async function checkPaid(env: Env, inv: Invoice): Promise<Invoice> {
  if (inv.status === "paid") return inv;
  const sigs: { signature: string; err: unknown }[] = await rpc(env, "getSignaturesForAddress", [inv.id, { limit: 10, commitment: "confirmed" }]);
  for (const s of sigs ?? []) {
    if (s.err) continue;
    const tx: ParsedTx | null = await rpc(env, "getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
    if (tx && usdcReceived(tx, inv.shop) >= BigInt(inv.usdcRaw)) {
      const paid: Invoice = { ...inv, status: "paid", signature: s.signature, paidAt: Math.floor(Date.now() / 1000) };
      await env.INVOICES.put(`inv:${inv.id}`, JSON.stringify(paid), { expirationTtl: 90 * 86400 });
      return paid;
    }
  }
  return inv;
}

const view = (inv: Invoice) => ({
  ...inv,
  usdc: fromRaw(inv.usdcRaw, USDC_DECIMALS),
  expired: inv.status === "open" && Date.now() / 1000 > inv.expiresAt,
  attribution: "Exchange rate from CoinGecko",
});

// ---------- what the customer can pay with ----------

async function holdings(env: Env, cg: ReturnType<typeof coingecko>, wallet: string): Promise<Holding[]> {
  const [lamports, classic, t22] = await Promise.all([
    rpc(env, "getBalance", [wallet]),
    rpc(env, "getTokenAccountsByOwner", [wallet, { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }, { encoding: "jsonParsed" }]),
    rpc(env, "getTokenAccountsByOwner", [wallet, { programId: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" }, { encoding: "jsonParsed" }]),
  ]);
  const amounts = new Map<string, { amount: number; decimals: number }>();
  for (const a of [...(classic?.value ?? []), ...(t22?.value ?? [])]) {
    const info = a.account?.data?.parsed?.info;
    const ui = Number(info?.tokenAmount?.uiAmount ?? 0);
    if (!(ui > 0) || info.mint === SOL) continue;
    const cur = amounts.get(info.mint);
    amounts.set(info.mint, { amount: (cur?.amount ?? 0) + ui, decimals: info.tokenAmount.decimals });
  }
  const sol = Math.max(0, Number(lamports?.value ?? 0) / 1e9 - SOL_RESERVE);
  if (sol > 0) amounts.set(SOL, { amount: sol, decimals: 9 });
  if (!amounts.size) return [];
  // CoinGecko prices up to 30 tokens per call: USDC, SOL and the wallet's other tokens.
  const mints = [...amounts.keys()].sort((a, b) => Number(b === USDC || b === SOL) - Number(a === USDC || a === SOL)).slice(0, 30);
  const body = await cg(`/onchain/networks/solana/tokens/multi/${mints.join(",")}`, 60);
  const info = new Map<string, any>((body?.data ?? []).map((d: any) => [d.attributes.address, d.attributes]));
  return mints.map((mint) => {
    const t = info.get(mint);
    return {
      mint,
      symbol: mint === SOL ? "SOL" : mint === USDC ? "USDC" : (t?.symbol ?? `${mint.slice(0, 4)}…`),
      name: t?.name ?? "",
      decimals: amounts.get(mint)!.decimals,
      amount: amounts.get(mint)!.amount,
      priceUsd: t?.price_usd ? Number(t.price_usd) : null,
      liquidityUsd: Number(t?.total_reserve_in_usd ?? 0),
      image: t?.image_url && t.image_url !== "missing.png" ? t.image_url : null,
    };
  });
}

async function quoteExactOut(inputMint: string, usdcRaw: bigint) {
  const res = await fetch(`${JUP}/quote?inputMint=${inputMint}&outputMint=${USDC}&amount=${usdcRaw}&swapMode=ExactOut&slippageBps=50&restrictIntermediateTokens=true`);
  const q: any = await res.json().catch(() => ({}));
  if (!res.ok || !q.inAmount) return null;
  return q;
}

interface Option {
  mint: string;
  symbol: string;
  image: string | null;
  payTokens: number; // what the route expects to take
  maxTokens: number; // the most it can take, or the payment fails
  overPct: number; // against CoinGecko's price
  line: string;
  quote?: any;
}

async function options(env: Env, cg: ReturnType<typeof coingecko>, inv: Invoice, wallet: string) {
  const usdc = fromRaw(inv.usdcRaw, USDC_DECIMALS);
  const billUsd = usdc * inv.usdcUsd;
  const held = await holdings(env, cg, wallet);
  const usable = candidates(held, billUsd);
  const out: Option[] = [];
  const skipped: { symbol: string; reason: string }[] = [];
  const tries = usable.slice(0, MAX_OPTIONS + 1);
  const quotes = await Promise.all(tries.map((h) => (h.mint === USDC ? null : quoteExactOut(h.mint, BigInt(inv.usdcRaw)))));
  tries.forEach((h, i) => {
    if (h.mint === USDC) {
      out.push({ mint: USDC, symbol: "USDC", image: h.image, payTokens: usdc, maxTokens: usdc, overPct: 0, line: `Pay ${usdc.toFixed(2)} USDC directly. No swap needed.` });
      return;
    }
    const q = quotes[i];
    if (!q) return skipped.push({ symbol: h.symbol, reason: "no swap route to USDC right now" });
    const pay = fromRaw(q.inAmount, h.decimals);
    const max = fromRaw(q.otherAmountThreshold, h.decimals);
    if (max > h.amount) return skipped.push({ symbol: h.symbol, reason: "not quite enough of it, counting the price buffer" });
    const over = overMarketPct(pay, h.priceUsd!, billUsd);
    if (over > MAX_OVER_MARKET_PCT) return skipped.push({ symbol: h.symbol, reason: `the swap costs ${over.toFixed(1)}% more than CoinGecko's price` });
    out.push({ mint: h.mint, symbol: h.symbol, image: h.image, payTokens: pay, maxTokens: max, overPct: over, line: optionLine(h.symbol, max, over), quote: q });
  });
  for (const h of held) {
    if (usable.includes(h)) continue;
    const value = h.mint === USDC ? h.amount : h.priceUsd ? h.amount * h.priceUsd : null;
    const reason =
      value == null ? "CoinGecko has no price for it" : value < billUsd * 1.01 ? "not enough to cover the bill" : "too little liquidity to swap safely";
    skipped.push({ symbol: h.symbol, reason });
  }
  out.sort((a, b) => (a.mint === USDC ? -1 : b.mint === USDC ? 1 : a.overPct - b.overPct));
  return { options: out, skipped: skipped.slice(0, 12), billUsd };
}

// ---------- the payment transaction ----------

async function lookupTables(env: Env, addresses: string[]): Promise<AddressLookupTableAccount[]> {
  if (!addresses.length) return [];
  const res = await rpc(env, "getMultipleAccounts", [addresses, { encoding: "base64" }]);
  return (res?.value ?? []).flatMap((acc: any, i: number) =>
    acc ? [new AddressLookupTableAccount({ key: new PublicKey(addresses[i]), state: AddressLookupTableAccount.deserialize(Buffer.from(acc.data[0], "base64")) })] : [],
  );
}

async function simulate(env: Env, tx: VersionedTransaction) {
  const r = await rpc(env, "simulateTransaction", [
    Buffer.from(tx.serialize()).toString("base64"),
    { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "processed" },
  ]);
  const v = r?.value;
  const text = `${JSON.stringify(v?.err ?? "")} ${(v?.logs ?? []).join(" ")}`;
  const error = !v?.err
    ? null
    : /AccountNotFound|InvalidAccountForFee/.test(text)
      ? "This wallet has no SOL to pay the network fee"
      : /insufficient (lamports|funds)|InsufficientFunds|0x1\b/.test(text)
        ? "This wallet doesn't hold enough to pay"
        : /0x1771|SlippageToleranceExceeded/.test(text)
          ? "The price moved. Try again"
          : `The payment would fail: ${JSON.stringify(v.err)}`;
  return { ok: !!v && !v.err, error, units: Number(v?.unitsConsumed ?? 0), detail: v?.err ? `${JSON.stringify(v.err)} ${(v.logs ?? []).slice(-4).join(" | ")}`.slice(0, 600) : null };
}

async function buildPayment(env: Env, cg: ReturnType<typeof coingecko>, inv: Invoice, account: string, mint: string | null) {
  if (inv.status === "paid") throw new HttpError(409, "This bill has already been paid");
  if (Date.now() / 1000 > inv.expiresAt) throw new HttpError(410, "This payment link has expired. Ask for a new one");
  if (!ADDRESS.test(account)) throw new HttpError(400, "Bad wallet address");
  const { options: opts, billUsd } = await options(env, cg, inv, account);
  const choice = mint ? opts.find((o) => o.mint === mint) : opts[0];
  if (!choice) throw new HttpError(400, mint ? "That token can't pay this bill" : "Nothing in this wallet can pay this bill");

  const payer = new PublicKey(account);
  const shop = new PublicKey(inv.shop);
  const reference = new PublicKey(inv.id);
  const amount = BigInt(inv.usdcRaw);
  let swap: SwapParts | null = null;
  if (choice.mint !== USDC) {
    const res = await fetch(`${JUP}/swap-instructions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ quoteResponse: choice.quote, userPublicKey: account, wrapAndUnwrapSol: true }),
    });
    const parts: any = await res.json().catch(() => ({}));
    if (!res.ok || !parts.swapInstruction) throw new HttpError(502, `Jupiter couldn't build the swap: ${parts.error ?? res.status}`);
    swap = {
      setup: parts.setupInstructions ?? [],
      swap: parts.swapInstruction as JupIx,
      cleanup: parts.cleanupInstruction ?? null,
      lookupTables: await lookupTables(env, parts.addressLookupTableAddresses ?? []),
    };
  }
  const { blockhash, lastValidBlockHeight } = (await rpc(env, "getLatestBlockhash", [{ commitment: "confirmed" }])).value;
  const build = (units: number) =>
    paymentMessage({ payer, shop, amount, reference, blockhash, swap, computeUnits: units, microLamports: PRIORITY_MICROLAMPORTS });
  // Simulate first, then size the compute budget to what it used.
  const sim = await simulate(env, build(1_400_000));
  const tx = build(sim.ok ? Math.ceil(sim.units * 1.2) + 10_000 : 400_000);
  const fiat = new Intl.NumberFormat("en", { style: "currency", currency: inv.currency.toUpperCase() }).format(inv.amount);
  const what = choice.mint === USDC ? `${choice.payTokens.toFixed(2)} USDC` : `about ${choice.payTokens.toPrecision(4)} ${choice.symbol}`;
  return {
    transaction: Buffer.from(tx.serialize()).toString("base64"),
    message: `${fiat} for ${inv.label}, paid with ${what}`,
    lastValidBlockHeight,
    option: { ...choice, quote: undefined },
    simulation: sim,
    billUsd,
  };
}

// ---------- routes ----------

async function handle(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const cg = coingecko(env, ctx);
  const path = url.pathname;

  if (path === "/v1/rates" && req.method === "GET") return json(await rates(cg, (url.searchParams.get("currency") ?? "").toLowerCase()));
  if (path === "/v1/currencies") return json(CURRENCIES);

  if (path === "/v1/invoices" && req.method === "POST") {
    const inv = await createInvoice(env, cg, await req.json().catch(() => null));
    return json(view(inv), 201);
  }
  let m = path.match(/^\/v1\/invoices\/([^/]+)$/);
  if (m && req.method === "GET") return json(view(await checkPaid(env, await loadInvoice(env, m[1]))));
  m = path.match(/^\/v1\/invoices\/([^/]+)\/options$/);
  if (m && req.method === "GET") {
    const wallet = url.searchParams.get("wallet") ?? "";
    if (!ADDRESS.test(wallet)) throw new HttpError(400, "Bad wallet address");
    const r = await options(env, cg, await loadInvoice(env, m[1]), wallet);
    return json({ ...r, options: r.options.map((o) => ({ ...o, quote: undefined })), attribution: "Prices from CoinGecko" });
  }

  // Solana Pay transaction request (https://docs.solanapay.com/spec#specification-transaction-request).
  m = path.match(/^\/v1\/pay\/([^/]+)$/);
  if (m && req.method === "GET") {
    const inv = await loadInvoice(env, m[1]);
    return json({ label: `Gullak · ${inv.label}`, icon: `${url.origin}/icon.png` });
  }
  if (m && req.method === "POST") {
    const body: any = await req.json().catch(() => ({}));
    const inv = await checkPaid(env, await loadInvoice(env, m[1]));
    const mint = url.searchParams.get("mint");
    return json(await buildPayment(env, cg, inv, String(body?.account ?? ""), mint && ADDRESS.test(mint) ? mint : null));
  }

  if (path === "/v1/health") return json({ ok: true });
  if (path.startsWith("/v1/")) throw new HttpError(404, "Not found");
  return env.ASSETS.fetch(req);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handle(req, env, ctx);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      return json({ error: e instanceof Error ? e.message : "Something went wrong" }, status);
    }
  },
};
