// Secondary-market trades. The backend builds the transaction on Tensor's
// program (list, buy, cancel) and returns it unsigned; the wallet itself signs
// and pays, there is no burner here. An item always trades in its collection's
// currency, which the backend decides.
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { call } from "../services/nft-backend.js";
import { base64ToBytes } from "./nft.js";
import { confirmOrCheck } from "./burner.js";
import { tokenBalance } from "./token.js";

// path: "/market/list" | "/market/buy" | "/market/delist". Returns the backend's
// reply with the decoded transaction; throws its error message otherwise.
export async function buildTrade(path, body) {
  const r = await call(path, body);
  if (r.status !== 200) throw new Error((r.json && r.json.error) || "market request failed (" + r.status + ")");
  return { ...r.json, tx: VersionedTransaction.deserialize(base64ToBytes(r.json.txV0)) };
}

// onSent fires once the wallet has signed and the transaction is on its way.
export async function sendTrade(connection, wallet, built, onSent) {
  const signed = await wallet.signTransaction(built.tx);
  const sig = await connection.sendRawTransaction(signed.serialize());
  onSent();
  // Tensor does not always return the expiry height; a blockhash lives ~150 blocks.
  const lastValid = built.lastValidBlockHeight || (await connection.getBlockHeight()) + 150;
  if (!(await confirmOrCheck(connection, sig, built.tx.message.recentBlockhash, lastValid))) throw new Error("the transaction was not confirmed; check your wallet before trying again");
  return sig;
}

// What the buyer holds of the listing's currency, in raw units (lamports for SOL).
export const buyerBalance = (connection, owner, mint) =>
  mint ? tokenBalance(connection, owner, new PublicKey(mint)) : connection.getBalance(owner);

// The real cost of a built SOL purchase when Tensor did not quote one: simulate
// it and read what leaves the buyer. null when it cannot be simulated (for
// instance the buyer cannot afford it).
export async function simulatedCost(connection, buyer, built) {
  const before = await connection.getBalance(buyer);
  const sim = await connection.simulateTransaction(built.tx, { sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: "base64", addresses: [buyer.toBase58()] } }).catch(() => null);
  const after = sim && !sim.value.err && sim.value.accounts && sim.value.accounts[0];
  return after ? before - after.lamports : null;
}

// Flap bonding-curve trade helpers (BSC). Lazy-import flap.js and ethers so
// Solana NFT pages keep zero EVM overhead.
export async function quoteFlapTrade({ provider, side = "buy", tokenAddress, amountWei, slippageBps = 200, portalAddress }) {
  const { quoteBuy, quoteSell, applySlippageBps, readTokenStateV8, PORTAL } = await import("./launch/flap.js");
  const portal = portalAddress || PORTAL;
  const inputWei = BigInt(amountWei || 0n);
  const [outputWei, state] = await Promise.all([
    inputWei > 0n
      ? (side === "sell" ? quoteSell(provider, tokenAddress, inputWei, undefined, portal) : quoteBuy(provider, tokenAddress, inputWei, undefined, portal))
      : Promise.resolve(0n),
    readTokenStateV8(provider, tokenAddress, portal).catch(() => null),
  ]);
  const minOutputWei = applySlippageBps(outputWei, slippageBps);
  return { side, inputWei, outputWei, minOutputWei, state };
}

// Execute a live Flap bonding-curve buy (BNB -> token) or sell (token -> BNB).
// For sells, approves the Portal if current ERC-20 allowance is below amountWei.
export async function sendFlapTrade({ signer, side = "buy", tokenAddress, amountWei, slippageBps = 200, portalAddress, onStep = () => {} }) {
  if (!signer) throw new Error("connect your BNB Smart Chain wallet first");
  const [{ Contract, getAddress }, flap] = await Promise.all([import("ethers"), import("./launch/flap.js")]);
  const portal = getAddress(portalAddress || flap.PORTAL);
  const token = getAddress(tokenAddress);
  const inputWei = BigInt(amountWei || 0n);
  if (inputWei <= 0n) throw new Error("trade amount must be positive");

  onStep("quoting on Flap Portal");
  const expectedOut = side === "sell"
    ? await flap.quoteSell(signer.provider, token, inputWei, undefined, portal)
    : await flap.quoteBuy(signer.provider, token, inputWei, undefined, portal);
  const minOut = flap.applySlippageBps(expectedOut, slippageBps);

  if (side === "sell") {
    const owner = await signer.getAddress();
    const erc20 = new Contract(token, flap.TOKEN_ABI, signer);
    const allowance = BigInt(await erc20.allowance(owner, portal));
    if (allowance < inputWei) {
      onStep("approve token spend in your wallet");
      const approveTx = await erc20.approve(portal, inputWei);
      onStep("confirming token approval");
      await approveTx.wait();
    }
  }

  const txReq = side === "sell"
    ? flap.buildSellTx({ tokenAddress: token, tokenAmountWei: inputWei, minBnbOutWei: minOut, portalAddress: portal })
    : flap.buildBuyTx({ tokenAddress: token, bnbAmountWei: inputWei, minTokenOutWei: minOut, portalAddress: portal });

  onStep("approve swap in your wallet");
  const tx = await signer.sendTransaction(txReq);
  onStep("confirming on BNB Smart Chain");
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error("Flap trade reverted: " + (receipt ? receipt.hash : tx.hash));
  return { txHash: receipt.hash, side, inputWei, quotedOutWei: expectedOut, minOutWei: minOut };
}
