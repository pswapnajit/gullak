# Gullak

**Charge in your own currency. Your customer pays with whatever token they hold on Solana. You get the exact amount in USDC.**

Live: **https://gullak.alibi-line.workers.dev** · Demo video: **https://youtu.be/MNSwOdfgXPM**

A *gullak* is the clay piggy bank found in Indian homes and shops. This one is a payment link for small sellers: a chai stall, a tutor, a freelancer. The seller types "₹450, chai and samosa", gets a link and a QR code, and sends it. The customer may hold SOL, USDT, ZEC or a memecoin rather than USDC. Gullak shows them, in plain words, what paying with each token costs compared with CoinGecko's market price. It then builds a single Solana transaction that swaps just enough and pays the seller exactly 4.85 USDC. The seller's page turns green when the money lands.

There's no sign-up, no custody and no Gullak fee. The money moves from the customer's wallet to the seller's wallet in one transaction.

![Making a payment link](docs/1-create.png)

| The bill the customer opens | Their options, checked on Solana |
|---|---|
| ![Bill with QR code](docs/2-bill.png) | ![Payment options for a wallet](docs/3-options.png) |

## How it works

1. **The seller sets a price** in one of 14 currencies (INR, EUR, NGN, PHP, BRL, IDR and more). Gullak converts it to USDC at CoinGecko's rate, rounds up to the cent so the seller is never short, and locks that amount on the bill for 24 hours.
2. **The customer scans the QR code** with Phantom, Solflare or any wallet that supports Solana Pay. They can also open the link in a browser and connect a wallet there.
3. **Gullak reads the customer's wallet** and prices every token in it with CoinGecko. It drops tokens it can't price, tokens the wallet doesn't hold enough of, and tokens whose pools are too thin. For each remaining token it gets a Jupiter quote for *exactly* the bill's USDC. It shows the most the customer could pay and how far that is above CoinGecko's price. Routes more than 3% above the market price are never offered.
4. **One transaction does it all.** It runs the swap if one is needed, opens the seller's USDC account if it doesn't exist yet, and makes a `TransferChecked` of the exact amount, tagged with the bill's reference key. Before the customer is asked to sign, Gullak simulates the transaction on mainnet. Errors are explained in plain language, such as "This wallet has no SOL to pay the network fee", so nobody signs something that will fail.
5. **The bill page watches the chain.** It finds transactions that carry the bill's reference and marks the bill paid only when the seller's USDC balance rose by at least the billed amount. It links the receipt on Solscan.

Anyone can check any wallet without connecting it: "Check a wallet address" runs the same simulation for that address and says whether the payment would go through. That is how the screenshots above were made.

## How CoinGecko API is used

All CoinGecko calls are made by the Worker, with the key kept server-side, and are cached for 60 seconds.

| Endpoint | What Gullak uses it for |
|---|---|
| `GET /simple/price?ids=usd-coin&vs_currencies=usd,<currency>&include_last_updated_at=true` | **The exchange rate on every bill.** It gives the price of one USDC in rupees, naira, euros and the other currencies. That is how a ₹450 bill becomes 4.85 USDC. The rate and its timestamp are stored on the bill and shown to both sides ("₹92.95 per USDC, CoinGecko rate at 01:49"). |
| `GET /onchain/networks/solana/tokens/multi/{addresses}` | **Pricing the customer's wallet.** One call, up to 30 mints, returns each token's symbol, decimals, logo, `price_usd` and `total_reserve_in_usd`. The price decides whether the wallet holds enough of a token to cover the bill and is the "market price" each Jupiter quote is compared against. The reserve is the liquidity filter: a token needs at least $10k, and at least 20× the bill, in pools before it is offered. The logos are the token icons in the list. |

CoinGecko is credited in the page footer and next to every rate shown.

## How Solana is used

- **Solana Pay transaction requests.** The QR code encodes `solana:https://…/v1/pay/<bill>`. A wallet that scans it fetches the label and icon (GET), then posts the customer's account (POST). It gets back a ready-to-sign `VersionedTransaction` built for that wallet and its best token.
- **One atomic payment.** The transaction contains: compute budget → Jupiter ExactOut swap (setup, swap, cleanup, with its address lookup tables) → create the seller's USDC account (idempotent) → `TransferChecked` of exactly the bill's USDC to the seller, with the bill's reference as an extra read-only key. If any step fails, nothing moves.
- **Simulation before signing.** `simulateTransaction` with `replaceRecentBlockhash` runs on mainnet before the customer signs. The compute budget is then set to what the payment actually used plus 20%.
- **Finding the payment.** `getSignaturesForAddress(reference)` followed by `getTransaction` (jsonParsed). The bill is marked paid from the seller's `postTokenBalances − preTokenBalances` for USDC, so the check is that the seller received the money, not merely that a transaction exists.
- **Reading the customer's wallet.** `getBalance` and `getTokenAccountsByOwner` for both the Token and Token-2022 programs, via Helius RPC.

Gullak never holds funds or keys. The seller's address is only a destination, and the customer signs in their own wallet.

## Run it yourself

You need Node 22.7+, a free [CoinGecko Demo API key](https://www.coingecko.com/en/api) and a free [Helius](https://www.helius.dev) RPC key.

```bash
git clone https://github.com/pswapnajit/gullak && cd gullak
npm install
cp .env.example .dev.vars        # then fill in COINGECKO_API_KEY and HELIUS_API_KEY
npx wrangler kv namespace create INVOICES   # put the id it prints into wrangler.toml
npm run dev                      # http://localhost:8787
npm test                         # unit tests, no network needed
```

To deploy: `npx wrangler secret put COINGECKO_API_KEY`, `npx wrangler secret put HELIUS_API_KEY`, then `npm run deploy`. If you have a paid CoinGecko plan, set `COINGECKO_PLAN = "pro"` in `wrangler.toml`.

## API

| | |
|---|---|
| `GET /v1/currencies` | currencies a bill can be in |
| `GET /v1/rates?currency=inr` | one USDC in that currency, from CoinGecko |
| `POST /v1/invoices` `{shop, amount, currency, label}` | make a bill; returns its id (also its Solana Pay reference) |
| `GET /v1/invoices/:id` | the bill, and whether it has been paid (checks the chain) |
| `GET /v1/invoices/:id/options?wallet=` | which of the wallet's tokens can pay, what each costs, and why the others can't |
| `GET /v1/pay/:id` | Solana Pay label and icon |
| `POST /v1/pay/:id?mint=` `{account}` | a signed-by-nobody payment transaction for that wallet, with its mainnet simulation result |

## Code

- `src/money.ts`: bill → USDC rounding, which tokens qualify, and the over-market math (pure functions).
- `src/solana.ts`: the payment instructions, the transaction, and payment detection.
- `src/index.ts`: the Worker (CoinGecko, Helius, Jupiter, KV).
- `public/`: the page (plain HTML, CSS and JS; `@solana/web3.js` is loaded only when a customer pays).
- `test/`: unit tests for rounding, filtering, instruction layout and payment detection.

## Limits

- Bills are capped at 10,000 USDC and links last 24 hours.
- The seller receives USDC. Turning that into rupees or naira is done through whatever off-ramp they already use.
- The Solana Pay QR code picks the customer's best option automatically. To choose a different token, the customer opens the link in a browser.

MIT licensed.
