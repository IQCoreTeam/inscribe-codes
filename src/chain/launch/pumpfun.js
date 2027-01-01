// pump.fun launcher, built in the browser with pump's own SDK: no outside
// service hands us a transaction to sign. One transaction creates the coin
// (holder rewards on, as every coin launched here), optionally makes the
// creator's opening buy, and pays the platform fee; the fee is only ever paid if
// the create lands. The fresh mint keypair signs, then the wallet signs and
// sends. Returns { mint, sig }.
//
// A coin can trade against SOL or against another asset pump accepts as the
// quote (a tokenized stock): `pair` is that asset's mint, and the opening buy is
// then paid in it.
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { OnlinePumpSdk, PUMP_SDK, getBuyV3TokenAmountFromQuoteAmount, newBondingCurve } from "@pump-fun/pump-sdk";
import BN from "bn.js";
import { confirmOrCheck } from "../burner.js";

const FEE_WALLET = new PublicKey("5eCDJGbuS1k5ELso8h6fnMVEJpjmrCHoX1sS92Txa9Rh");
export const FEE_SOL = 0.069;
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const PACKET_BYTES = 1232; // the most one Solana transaction may weigh
const WALLET_ROOM = 150; // wallets append their own instructions when they sign
// Our own table of the addresses every pump launch names: pump's settings
// accounts and fee recipients (read from its SDK and on-chain state) and our fee
// wallet. Frozen at creation, so its entries can never change. Pump's event
// authority is left out on purpose: a wallet cannot preview a launch that reads
// it from a table.
const LOOKUP_TABLE = new PublicKey("AtRe4mry44Hv6dLcaboy5jTB651XjAiSe2db5nBbhdWP");

// The mints pump accepts as a coin's quote right now, read from its program.
export const pumpQuoteMints = async (connection) =>
  new Set((await new OnlinePumpSdk(connection).fetchSupportedQuoteMints()).map((q) => q.mint.toBase58()));

// Parse a decimal opening-buy string into raw quote units (u64 BN).
export function parseQuoteAmount(buy, decimals) {
  const raw = String(buy == null ? "0" : buy).trim() || "0";
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) throw new Error("the opening buy must be a number");
  const [whole, fraction = ""] = raw.split(".");
  if (fraction.length > decimals) throw new Error("the opening buy has more decimal places than this pair allows (" + decimals + ")");
  const quoteAmount = new BN((whole || "0") + fraction.padEnd(decimals, "0"), 10);
  if (quoteAmount.bitLength() > 64) throw new Error("the opening buy is too large");
  return quoteAmount;
}

// buy: the opening buy as a decimal string in the pair's own units ("0.5").
// checkOnly: build and simulate the launch, then stop before the wallet (the
// form's check). A launch that would fail throws with `wouldFail` = the reason.
export async function launchOnPump({ connection, wallet, name, symbol, uri, pair = "", buy = "0", checkOnly = false, onStep = () => {} }) {
  if (!wallet || !wallet.publicKey) throw new Error("connect your Solana wallet before launching the token");
  const user = wallet.publicKey;
  const online = new OnlinePumpSdk(connection);
  const quoteMint = pair ? new PublicKey(pair) : WSOL;

  onStep("reading pump's launch terms");
  // resolveQuoteMint throws for a mint pump does not accept as a quote.
  const [global, quote] = await Promise.all([online.fetchGlobal(), pair ? online.resolveQuoteMint(quoteMint) : null]);
  if (!global.isHolderRewardEnabled) throw new Error("pump has holder rewards switched off right now; nothing was sent. try again later.");

  const decimals = quote ? quote.decimals : 9;
  const quoteAmount = parseQuoteAmount(buy, decimals);

  const mint = Keypair.generate();
  const params = {
    mint: mint.publicKey, name, symbol, uri, creator: user, user, mayhemMode: false, holderReward: true, creatorFeeBps: new BN(0),
    quoteMint, quoteTokenProgram: quote ? quote.quoteTokenProgram : undefined, pumpQuote: quote && quote.pumpQuote ? quote.pumpQuote.accounts : undefined,
  };
  const instructions = [ComputeBudgetProgram.setComputeUnitLimit({ units: 650_000 }), await PUMP_SDK.createV2Instruction(params)];

  if (!quoteAmount.isZero()) {
    // The coin does not exist yet, so the buy is priced against the curve the
    // create is about to open.
    const [feeConfig, quoteControl] = await Promise.all([online.fetchFeeConfig(), quote ? online.fetchQuoteControl() : undefined]);
    const bondingCurve = newBondingCurve(global, quoteMint, quoteControl, params.creatorFeeBps, true, quote && quote.pumpQuote ? quote.pumpQuote.curve : undefined);
    bondingCurve.creator = user;
    bondingCurve.isMayhemMode = false;
    const amount = getBuyV3TokenAmountFromQuoteAmount({
      global, feeConfig, mintSupply: global.tokenTotalSupply, bondingCurve, amount: quoteAmount, curveBaseTokenBalance: global.tokenTotalSupply,
    });
    if (amount.lten(0)) throw new Error("the opening buy is too small for this pair");
    instructions.push(...(await PUMP_SDK.buyExactQuoteInV3Instructions({ ...params, bondingCurve, amount, quoteAmount, associatedUserAccountInfo: null, slippage: 0 })));
  }
  instructions.push(SystemProgram.transfer({ fromPubkey: user, toPubkey: FEE_WALLET, lamports: Math.round(FEE_SOL * 1e9) }));

  const block = await connection.getLatestBlockhash();
  const message = new TransactionMessage({ payerKey: user, recentBlockhash: block.blockhash, instructions });
  const build = (tables) => { const t = new VersionedTransaction(message.compileToV0Message(tables)); t.sign([mint]); return t; };
  const fits = (t, room) => { try { return t.serialize().length <= PACKET_BYTES - room; } catch (e) { return false; } };
  let tx = build([]);
  if (!fits(tx, WALLET_ROOM)) {
    // A launch with an opening buy names more accounts than one transaction can
    // list in full. The table abbreviates the ones every launch shares; it
    // cannot add or alter an instruction.
    const table = (await connection.getAddressLookupTable(LOOKUP_TABLE)).value;
    if (table && table.isActive() && !table.state.authority) tx = build([table]);
  }
  if (!fits(tx, 0)) throw new Error("this launch does not fit in one transaction; nothing was sent");

  // A launch that would fail says so here, before the wallet is asked.
  onStep("checking the launch before your wallet opens");
  const { value } = await connection.simulateTransaction(tx);
  if (value.err) {
    const log = (value.logs || []).filter((l) => /Error Message|insufficient/i.test(l)).pop();
    const wouldFail = log ? log.replace(/^.*Error Message: |^Program log: (Error: )?/, "") : JSON.stringify(value.err);
    throw Object.assign(new Error("this launch would fail, so nothing was sent: " + wouldFail), { wouldFail });
  }
  if (checkOnly) return null;

  onStep("approve the transaction in your wallet");
  const sent = await wallet.signAndSendTransaction(tx);
  const sig = (sent && sent.signature) || sent;

  onStep("confirming on solana");
  if (!(await confirmOrCheck(connection, sig, block.blockhash, block.lastValidBlockHeight))) {
    throw new Error("the launch transaction did not confirm in time; check " + sig + " on an explorer before retrying");
  }
  return { mint: mint.publicKey.toBase58(), sig };
}
