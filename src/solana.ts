// Solana side: the payment transaction (swap if needed, then an exact USDC transfer tagged with the bill's
// reference, as Solana Pay specifies) and checking that a bill was paid.
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { USDC, USDC_DECIMALS } from "./money.ts";

export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYSTEM_PROGRAM = new PublicKey("11111111111111111111111111111111");
const USDC_MINT = new PublicKey(USDC);

export function ata(owner: PublicKey, mint: PublicKey = USDC_MINT, program: PublicKey = TOKEN_PROGRAM): PublicKey {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), program.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];
}

/** Opens the owner's token account if it doesn't exist; does nothing if it does. */
export function createAtaIdempotent(payer: PublicKey, owner: PublicKey, mint: PublicKey = USDC_MINT): TransactionInstruction {
  return new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata(owner, mint), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

/** The payment itself: exactly `amount` USDC from the payer to the shop, with the bill's reference as an extra
 * read-only key so the shop can find the transaction (Solana Pay's reference). */
export function payUsdc(payer: PublicKey, shop: PublicKey, amount: bigint, reference: PublicKey): TransactionInstruction {
  const data = Buffer.alloc(10);
  data[0] = 12; // TransferChecked
  data.writeBigUInt64LE(amount, 1);
  data[9] = USDC_DECIMALS;
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: ata(payer), isSigner: false, isWritable: true },
      { pubkey: USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: ata(shop), isSigner: false, isWritable: true },
      { pubkey: payer, isSigner: true, isWritable: false },
      { pubkey: reference, isSigner: false, isWritable: false },
    ],
    data,
  });
}

// Jupiter's instruction JSON.
export interface JupIx {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string;
}
export const fromJup = (ix: JupIx) =>
  new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.accounts.map((a) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
    data: Buffer.from(ix.data, "base64"),
  });

export interface SwapParts {
  setup: JupIx[];
  swap: JupIx;
  cleanup: JupIx | null;
  lookupTables: AddressLookupTableAccount[];
}

/** The whole payment: compute budget, the swap (if the customer isn't paying in USDC), then the exact transfer. */
export function paymentMessage(opts: {
  payer: PublicKey;
  shop: PublicKey;
  amount: bigint;
  reference: PublicKey;
  blockhash: string;
  swap: SwapParts | null;
  computeUnits: number;
  microLamports: number;
}): VersionedTransaction {
  const ixs: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: opts.computeUnits }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: opts.microLamports }),
  ];
  if (opts.swap) {
    ixs.push(...opts.swap.setup.map(fromJup), fromJup(opts.swap.swap));
    if (opts.swap.cleanup) ixs.push(fromJup(opts.swap.cleanup));
  }
  ixs.push(createAtaIdempotent(opts.payer, opts.shop), payUsdc(opts.payer, opts.shop, opts.amount, opts.reference));
  const message = new TransactionMessage({ payerKey: opts.payer, recentBlockhash: opts.blockhash, instructions: ixs }).compileToV0Message(
    opts.swap?.lookupTables ?? [],
  );
  return new VersionedTransaction(message);
}

// What a confirmed transaction did to the shop's USDC, from its token balances.
export interface ParsedTx {
  meta: {
    err: unknown;
    preTokenBalances?: { owner?: string; mint: string; uiTokenAmount: { amount: string } }[];
    postTokenBalances?: { owner?: string; mint: string; uiTokenAmount: { amount: string } }[];
  } | null;
}
export function usdcReceived(tx: ParsedTx, shop: string): bigint {
  if (!tx.meta || tx.meta.err) return 0n;
  const sum = (list: NonNullable<ParsedTx["meta"]>["postTokenBalances"]) =>
    (list ?? []).filter((b) => b.owner === shop && b.mint === USDC).reduce((n, b) => n + BigInt(b.uiTokenAmount.amount), 0n);
  return sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances);
}

/** A Solana Pay transaction-request link for a wallet to scan. */
export function solanaPayUrl(endpoint: string): string {
  return `solana:${encodeURIComponent(endpoint)}`;
}

export function isWallet(address: string): boolean {
  try {
    return PublicKey.isOnCurve(new PublicKey(address).toBytes());
  } catch {
    return false;
  }
}
