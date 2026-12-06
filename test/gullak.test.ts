import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { USDC, SOL, usdcForBill, candidates, overMarketPct, optionLine, type Holding } from "../src/money.ts";
import { ata, createAtaIdempotent, payUsdc, paymentMessage, usdcReceived, solanaPayUrl, isWallet, ATA_PROGRAM, TOKEN_PROGRAM } from "../src/solana.ts";

const h = (over: Partial<Holding>): Holding => ({
  mint: "Mint111111111111111111111111111111111111111",
  symbol: "TOK",
  name: "Token",
  decimals: 6,
  amount: 100,
  priceUsd: 1,
  liquidityUsd: 1_000_000,
  image: null,
  ...over,
});

test("a bill rounds up to the cent, so the shop is never short", () => {
  assert.equal(usdcForBill(450, 92.95), 4_850_000n); // 4.8413 -> 4.85
  assert.equal(usdcForBill(10, 1), 10_000_000n); // exact stays exact
  assert.equal(usdcForBill(12.5, 0.924), 13_530_000n); // EUR 12.50 -> 13.53
  assert.equal(usdcForBill(0.1 + 0.2, 1), 300_000n); // float noise doesn't add a cent
  assert.throws(() => usdcForBill(0, 1));
  assert.throws(() => usdcForBill(5, 0));
});

test("only tokens that are priced, sufficient and liquid can pay; USDC comes first", () => {
  const usdc = h({ mint: USDC, symbol: "USDC", amount: 20, priceUsd: 1, liquidityUsd: 0 });
  const sol = h({ mint: SOL, symbol: "SOL", amount: 1, priceUsd: 140, liquidityUsd: 500_000_000 });
  const thin = h({ symbol: "THIN", amount: 1000, priceUsd: 1, liquidityUsd: 2_000 });
  const unpriced = h({ symbol: "NOPE", priceUsd: null });
  const tooLittle = h({ symbol: "SMALL", amount: 5, priceUsd: 1 });
  const got = candidates([thin, sol, unpriced, tooLittle, usdc], 10);
  assert.deepEqual(got.map((x) => x.symbol), ["USDC", "SOL"]);
  // Not enough USDC: it drops out.
  assert.deepEqual(candidates([h({ mint: USDC, symbol: "USDC", amount: 9 })], 10).length, 0);
  // Liquidity must cover 20x the bill for big bills.
  assert.equal(candidates([h({ amount: 10_000, liquidityUsd: 50_000 })], 5_000).length, 0);
});

test("over-market percentage and the sentence shown to the customer", () => {
  assert.equal(overMarketPct(1, 10, 10), 0);
  assert.ok(Math.abs(overMarketPct(1.01, 10, 10) - 1) < 1e-9);
  assert.equal(optionLine("SOL", 0.0785712, 0.01), "Pay up to 0.07857 SOL, at the market price.");
  assert.equal(optionLine("ZEC", 0.005796, 0.334), "Pay up to 0.005796 ZEC, 0.33% above the market price.");
  assert.equal(optionLine("BONK", 1234567.8, 0.8), "Pay up to 1,234,568 BONK, 0.80% above the market price.");
});

test("the USDC transfer is exact, checked, and tagged with the bill's reference", () => {
  const payer = Keypair.generate().publicKey;
  const shop = Keypair.generate().publicKey;
  const reference = Keypair.generate().publicKey;
  const ix = payUsdc(payer, shop, 4_850_000n, reference);
  assert.ok(ix.programId.equals(TOKEN_PROGRAM));
  assert.equal(ix.data[0], 12); // TransferChecked
  assert.equal(ix.data.readBigUInt64LE(1), 4_850_000n);
  assert.equal(ix.data[9], 6);
  const keys = ix.keys.map((k) => k.pubkey.toBase58());
  assert.deepEqual(keys, [ata(payer).toBase58(), USDC, ata(shop).toBase58(), payer.toBase58(), reference.toBase58()]);
  assert.equal(ix.keys[3].isSigner, true);
  assert.equal(ix.keys[4].isWritable, false);
  assert.equal(ix.keys[4].isSigner, false);
});

test("the shop's USDC account is opened idempotently", () => {
  const payer = Keypair.generate().publicKey;
  const shop = Keypair.generate().publicKey;
  const ix = createAtaIdempotent(payer, shop);
  assert.ok(ix.programId.equals(ATA_PROGRAM));
  assert.deepEqual([...ix.data], [1]);
  assert.ok(ix.keys[1].pubkey.equals(ata(shop)));
  assert.ok(ix.keys[2].pubkey.equals(shop));
});

test("a USDC-only payment is compute budget, open account, transfer", () => {
  const payer = Keypair.generate().publicKey;
  const tx = paymentMessage({
    payer,
    shop: Keypair.generate().publicKey,
    amount: 1_000_000n,
    reference: Keypair.generate().publicKey,
    blockhash: Keypair.generate().publicKey.toBase58(),
    swap: null,
    computeUnits: 50_000,
    microLamports: 100_000,
  });
  const msg = tx.message;
  assert.ok(msg.staticAccountKeys[0].equals(payer)); // the customer pays the fee
  const programs = msg.compiledInstructions.map((i) => msg.staticAccountKeys[i.programIdIndex].toBase58());
  assert.deepEqual(programs, [
    "ComputeBudget111111111111111111111111111111",
    "ComputeBudget111111111111111111111111111111",
    ATA_PROGRAM.toBase58(),
    TOKEN_PROGRAM.toBase58(),
  ]);
});

test("payment detection reads the shop's USDC balance change", () => {
  const shop = "AB4kJ9wBDYcStUBN1qm4PU2MhATvVod71Kp2ZBRFZY8Z";
  const bal = (owner: string, mint: string, amount: string) => ({ owner, mint, uiTokenAmount: { amount } });
  const tx = {
    meta: {
      err: null,
      preTokenBalances: [bal(shop, USDC, "1000000"), bal("someone", USDC, "9000000")],
      postTokenBalances: [bal(shop, USDC, "5850000"), bal("someone", USDC, "4150000"), bal(shop, SOL, "7")],
    },
  };
  assert.equal(usdcReceived(tx, shop), 4_850_000n);
  // A brand-new account has no pre balance.
  assert.equal(usdcReceived({ meta: { err: null, preTokenBalances: [], postTokenBalances: [bal(shop, USDC, "4850000")] } }, shop), 4_850_000n);
  // Failed transactions pay nothing.
  assert.equal(usdcReceived({ meta: { ...tx.meta, err: { InstructionError: [3, "Custom"] } } }, shop), 0n);
  assert.equal(usdcReceived({ meta: null }, shop), 0n);
});

test("Solana Pay link and wallet checks", () => {
  assert.equal(solanaPayUrl("https://gullak.example/v1/pay/abc?x=1"), "solana:https%3A%2F%2Fgullak.example%2Fv1%2Fpay%2Fabc%3Fx%3D1");
  assert.equal(isWallet("AB4kJ9wBDYcStUBN1qm4PU2MhATvVod71Kp2ZBRFZY8Z"), true);
  assert.equal(isWallet(ata(new PublicKey("AB4kJ9wBDYcStUBN1qm4PU2MhATvVod71Kp2ZBRFZY8Z")).toBase58()), false); // a token account, not a wallet
  assert.equal(isWallet("not-an-address"), false);
});
