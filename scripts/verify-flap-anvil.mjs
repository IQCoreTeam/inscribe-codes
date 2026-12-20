// Local Foundry Anvil fork verification for src/chain/launch/flap.js against
// live BNB Smart Chain mainnet Flap Portal v5.29.0 (0 real BNB spent).
// Spawns an ephemeral loopback Anvil process on a random free port and cleans
// it up unconditionally via exit/signal traps.
import { spawn } from "node:child_process";
import net from "node:net";
import { Contract, JsonRpcProvider, Wallet, formatEther, parseEther } from "ethers";
import {
  BSC_DEFAULT_RPC,
  FLAP_CONTRACTS,
  TOKEN_ABI,
  applySlippageBps,
  buildBuyTx,
  buildSellTx,
  launchOnFlap,
  mineVanitySalt,
  quoteBuy,
  quoteSell,
  readFlapToken,
  readPortalInfo,
} from "../src/chain/launch/flap.js";

// Foundry Anvil default synthetic account #0 (local fork only, 0 real BNB).
const ANVIL_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ANVIL_BIN = process.env.ANVIL_BIN || "/opt/homebrew/bin/anvil";
const FORK_URL = process.env.BSC_FORK_RPC || BSC_DEFAULT_RPC;

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") return srv.close(() => reject(new Error("could not allocate loopback port")));
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForRpc(rpcUrl, timeoutMs = 25_000) {
  const started = Date.now();
  const provider = new JsonRpcProvider(rpcUrl, 56, { staticNetwork: true, cacheTimeout: -1 });
  while (Date.now() - started < timeoutMs) {
    try {
      if ((await provider.getBlockNumber()) > 0) return provider;
    } catch (e) { /* waiting for anvil */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("timed out waiting for Anvil BSC fork at " + rpcUrl);
}

function assertLoopback(rpcUrl) {
  const u = new URL(rpcUrl);
  if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") {
    throw new Error("refusing non-loopback RPC for fork test: " + rpcUrl);
  }
}

async function main() {
  let anvilProc = null;
  const cleanup = () => {
    if (anvilProc && !anvilProc.killed) {
      try { anvilProc.kill("SIGTERM"); } catch (e) {}
      anvilProc = null;
    }
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(143); });

  try {
    let rpcUrl = process.env.ANVIL_RPC_URL;
    if (rpcUrl) {
      assertLoopback(rpcUrl);
      console.log("[fork] Using existing loopback Anvil RPC: " + rpcUrl);
    } else {
      const port = await findFreePort();
      rpcUrl = "http://127.0.0.1:" + port;
      console.log("[fork] Starting local Anvil BSC mainnet fork on " + rpcUrl + " (fork: " + FORK_URL + ")");
      anvilProc = spawn(ANVIL_BIN, [
        "--host", "127.0.0.1",
        "--port", String(port),
        "--fork-url", FORK_URL,
        "--chain-id", "56",
        "--silent",
      ], { stdio: ["ignore", "pipe", "pipe"] });
      anvilProc.stderr.on("data", (chunk) => {
        const msg = chunk.toString().trim();
        if (msg) console.error("[anvil] " + msg);
      });
    }

    const provider = await waitForRpc(rpcUrl);
    const [blockNum, netInfo] = await Promise.all([provider.getBlockNumber(), provider.getNetwork()]);
    console.log("[fork] Connected: chainId=" + netInfo.chainId + " forkBlock=" + blockNum);

    console.log("\n=== 1. Verified Live BSC Bytecode on Fork ===");
    for (const [label, addr] of [
      ["Portal", FLAP_CONTRACTS.portal],
      ["VaultPortal", FLAP_CONTRACTS.vaultPortal],
      ["PoolLaunchPortal", FLAP_CONTRACTS.poolLaunchPortal],
      ["StandardTokenV3Impl", FLAP_CONTRACTS.standardTokenV3Impl],
      ["TaxTokenV3Impl", FLAP_CONTRACTS.taxTokenV3Impl],
      ["IQCodeInBsc", FLAP_CONTRACTS.iqCodeInBsc],
    ]) {
      const code = await provider.getCode(addr);
      if (!code || code === "0x") throw new Error("missing bytecode for " + label + " at " + addr);
      console.log("  " + label.padEnd(20) + " " + addr + "  bytes=" + ((code.length - 2) / 2));
    }

    const portalInfo = await readPortalInfo(provider);
    console.log("\n=== 2. Live Flap Portal State ===");
    console.log("  version        : " + portalInfo.version);
    console.log("  SALT_LOCK_FEE  : " + portalInfo.saltLockFeeBnb + " BNB");

    const signer = new Wallet(ANVIL_KEY, provider);
    const sampleIqMeta = "https://gateway.iqlabs.dev/data/0x" + "ab".repeat(32) + "?network=bsc";

    console.log("\n=== 3. Launch A: Standard V3 (newTokenV7, 8888 suffix, 0.05 BNB buy) ===");
    const v7Salt = mineVanitySalt("standard-v3");
    const v7Check = await launchOnFlap({
      signer, mode: "standard-v3", name: "Inscribe Flap Standard", symbol: "IFSTD",
      meta: sampleIqMeta, buy: "0.05", salt: v7Salt.salt, checkOnly: true,
    });
    if (v7Check.token.toLowerCase() !== v7Salt.predictedToken.toLowerCase()) {
      throw new Error("checkOnly CREATE2 mismatch on V7");
    }
    const v7Out = await launchOnFlap({
      signer, mode: "standard-v3", name: "Inscribe Flap Standard", symbol: "IFSTD",
      meta: sampleIqMeta, buy: "0.05", salt: v7Salt.salt,
    });
    if (v7Out.token.toLowerCase() !== v7Salt.predictedToken.toLowerCase() || !v7Out.token.toLowerCase().endsWith("8888")) {
      throw new Error("V7 deployed token mismatch: " + v7Out.token);
    }
    const v7Info = await readFlapToken(provider, v7Out.token);
    if (v7Info.metaURI !== sampleIqMeta) throw new Error("metaURI mismatch: " + v7Info.metaURI);
    if (!v7Info.state || v7Info.state.status !== 1 || v7Info.state.tokenVersion !== 7) {
      throw new Error("unexpected V7 token state");
    }
    console.log("  txHash         : " + v7Out.txHash);
    console.log("  deployed token : " + v7Out.token + " (exact CREATE2 8888 match)");
    console.log("  metaURI()      : " + v7Info.metaURI);
    console.log("  stateV8        : status=" + v7Info.state.status + " ver=" + v7Info.state.tokenVersion + " reserve=" + formatEther(v7Info.state.reserve) + " BNB supply=" + formatEther(v7Info.state.circulatingSupply));

    console.log("\n=== 4. Launch B: Tax V3 (newTokenV6, 7777 suffix, 3%/5% tax, 0.05 BNB buy) ===");
    const v6Salt = mineVanitySalt("tax-v3");
    const v6Out = await launchOnFlap({
      signer, mode: "tax-v3", name: "Inscribe Flap Tax", symbol: "IFTAX",
      meta: sampleIqMeta, buy: "0.05", salt: v6Salt.salt,
      beneficiary: signer.address, buyTaxRateBps: 300, sellTaxRateBps: 500, mktBps: 4000, dividendBps: 6000,
    });
    if (v6Out.token.toLowerCase() !== v6Salt.predictedToken.toLowerCase() || !v6Out.token.toLowerCase().endsWith("7777")) {
      throw new Error("V6 deployed token mismatch: " + v6Out.token);
    }
    const v6Info = await readFlapToken(provider, v6Out.token);
    if (!v6Info.state || v6Info.state.status !== 1 || v6Info.state.tokenVersion !== 6 || v6Info.state.buyTaxRate !== 300n || v6Info.state.sellTaxRate !== 500n) {
      throw new Error("unexpected V6 token state");
    }
    console.log("  txHash         : " + v6Out.txHash);
    console.log("  deployed token : " + v6Out.token + " (exact CREATE2 7777 match)");
    console.log("  stateV8        : status=" + v6Info.state.status + " ver=" + v6Info.state.tokenVersion + " buyTax=" + v6Info.state.buyTaxRate + "bps sellTax=" + v6Info.state.sellTaxRate + "bps");

    console.log("\n=== 5. Live Quote + Buy/Sell Execution on Fork ===");
    const buyAmt = parseEther("0.1");
    const quotedBuy = await quoteBuy(provider, v7Out.token, buyAmt);
    const minBuy = applySlippageBps(quotedBuy, 200);
    const buyReceipt = await (await signer.sendTransaction(buildBuyTx({
      tokenAddress: v7Out.token, bnbAmountWei: buyAmt, minTokenOutWei: minBuy,
    }))).wait();
    if (!buyReceipt || buyReceipt.status !== 1) throw new Error("buy swap failed");

    const tok = new Contract(v7Out.token, TOKEN_ABI, signer);
    const balAfterBuy = BigInt(await tok.balanceOf(signer.address));
    const sellAmt = balAfterBuy / 2n;
    const quotedSell = await quoteSell(provider, v7Out.token, sellAmt);
    const minSell = applySlippageBps(quotedSell, 200);

    await (await tok.approve(FLAP_CONTRACTS.portal, sellAmt)).wait();
    const sellReceipt = await (await signer.sendTransaction(buildSellTx({
      tokenAddress: v7Out.token, tokenAmountWei: sellAmt, minBnbOutWei: minSell,
    }))).wait();
    if (!sellReceipt || sellReceipt.status !== 1) throw new Error("sell swap failed");

    const balAfterSell = BigInt(await tok.balanceOf(signer.address));
    console.log("  quoteBuy(0.1 BNB)  : " + formatEther(quotedBuy) + " IFSTD");
    console.log("  buyTx              : " + buyReceipt.hash + " (gas=" + buyReceipt.gasUsed + ")");
    console.log("  balAfterBuy        : " + formatEther(balAfterBuy) + " IFSTD");
    console.log("  quoteSell(50%)     : " + formatEther(quotedSell) + " BNB");
    console.log("  sellTx             : " + sellReceipt.hash + " (gas=" + sellReceipt.gasUsed + ")");
    console.log("  balAfterSell       : " + formatEther(balAfterSell) + " IFSTD");

    console.log("\n[PASS] Anvil BSC mainnet fork verification succeeded (0 real BNB spent).");
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error("[FAIL] Anvil BSC fork verification error:", err);
  process.exit(1);
});
