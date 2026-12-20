import { describe, expect, test, mock } from "bun:test";
import { ZeroAddress, getAddress, parseEther } from "ethers";
import {
  BSC_CHAIN_ID,
  BSC_CHAIN_HEX,
  PORTAL,
  STANDARD_IMPL,
  TAX_IMPL,
  IQ_CODEIN_BSC,
  DEX_THRESH,
  MIGRATOR,
  TOKEN_VERSION,
  FEE_TYPE,
  portalInterface,
  getModeSpec,
  buildEip1167InitCode,
  predictFlapTokenAddress,
  validateVanitySalt,
  mineVanitySalt,
  mineVanitySaltAsync,
  parseBnbInput,
  validateLaunchOptions,
  buildNewTokenTx,
  decodePortalError,
  buildFlapMetaJson,
  applySlippageBps,
  buildBuyTx,
  buildSellTx,
  estimateCurveBuy,
  estimateCurveSell,
  computeGraduationProgressPct,
} from "../src/chain/launch/flap.js";
import { tradeUrl, tradeLabel } from "../src/services/markets.js";

// Deterministic seeds for fast, reproducible tests.
const SEED_8888 = "0x" + "11".repeat(32);
const SEED_7777 = "0x" + "22".repeat(32);
const SAMPLE_WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const SAMPLE_TX = "0x" + "ab".repeat(32);

describe("Flap BSC constants and mode specs", () => {
  test("verified mainnet contract addresses and chain id", () => {
    expect(BSC_CHAIN_ID).toBe(56);
    expect(BSC_CHAIN_HEX).toBe("0x38");
    expect(getAddress(PORTAL)).toBe("0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0");
    expect(getAddress(STANDARD_IMPL)).toBe("0x88881b6f03090462a969eC7f48385744Eeb63333");
    expect(getAddress(TAX_IMPL)).toBe("0x024f18294970B5c76c0691b87f138A0317156422");
    expect(getAddress(IQ_CODEIN_BSC)).toBe("0x88af59e58C7E5DcbE7cc12972B90cff3fEEF7223");
  });

  test("mode specs map standard-v3 to 8888/V7 and tax-v3 to 7777/V6", () => {
    const std = getModeSpec("standard-v3");
    expect(std.suffix).toBe("8888");
    expect(std.entryPoint).toBe("newTokenV7");
    expect(std.tokenVersion).toBe(TOKEN_VERSION.STANDARD_V3);
    expect(std.migratorType).toBe(MIGRATOR.PCS_INFINITY_CL);
    expect(std.tokenImpl).toBe(STANDARD_IMPL);

    const tax = getModeSpec("tax-v3");
    expect(tax.suffix).toBe("7777");
    expect(tax.entryPoint).toBe("newTokenV6");
    expect(tax.tokenVersion).toBe(TOKEN_VERSION.TAX_V3);
    expect(tax.migratorType).toBe(MIGRATOR.V2);
    expect(tax.tokenImpl).toBe(TAX_IMPL);
  });
});

describe("CREATE2 EIP-1167 vanity salt mining", () => {
  test("builds 55-byte EIP-1167 init code embedding implementation address", () => {
    const init = buildEip1167InitCode(STANDARD_IMPL);
    expect(init.startsWith("0x3d602d80600a3d3981f3363d3d373d3d3d363d73")).toBe(true);
    expect(init.endsWith("5af43d82803e903d91602b57fd5bf3")).toBe(true);
    expect((init.length - 2) / 2).toBe(55);
    expect(init).toContain(STANDARD_IMPL.slice(2).toLowerCase());
  });

  test("mines and validates standard-v3 salt ending in 8888", () => {
    const mined = mineVanitySalt("standard-v3", { seedHex: SEED_8888 });
    expect(mined.suffix).toBe("8888");
    expect(mined.predictedToken.toLowerCase().endsWith("8888")).toBe(true);
    expect(predictFlapTokenAddress(mined.salt, STANDARD_IMPL)).toBe(mined.predictedToken);
    const check = validateVanitySalt(mined.salt, "standard-v3");
    expect(check.valid).toBe(true);
    expect(check.predictedToken).toBe(mined.predictedToken);
  });

  test("mines and validates tax-v3 salt ending in 7777 asynchronously", async () => {
    const mined = await mineVanitySaltAsync("tax-v3", { seedHex: SEED_7777, batchSize: 4096 });
    expect(mined.suffix).toBe("7777");
    expect(mined.predictedToken.toLowerCase().endsWith("7777")).toBe(true);
    const check = validateVanitySalt(mined.salt, "tax-v3");
    expect(check.valid).toBe(true);
    expect(validateVanitySalt(mined.salt, "standard-v3").valid).toBe(false);
  });

  test("rejects malformed salt strings", () => {
    expect(validateVanitySalt("0x1234", "standard-v3").valid).toBe(false);
    expect(validateVanitySalt("", "tax-v3").valid).toBe(false);
  });
});

describe("Portal launch calldata encoding and validation", () => {
  const stdSalt = mineVanitySalt("standard-v3", { seedHex: SEED_8888 });
  const taxSalt = mineVanitySalt("tax-v3", { seedHex: SEED_7777 });

  test("encodes newTokenV7 for standard-v3 with DIVIDEND feeConfig", () => {
    const tx = buildNewTokenTx({
      mode: "standard-v3",
      name: "Test Coin",
      symbol: "tcoin",
      meta: "https://gateway.iqlabs.dev/data/" + SAMPLE_TX + "?network=bsc",
      salt: stdSalt.salt,
      quoteAmtWei: parseEther("0.05"),
    });
    expect(tx.to).toBe(PORTAL);
    expect(tx.chainId).toBe(56);
    expect(tx.value).toBe(parseEther("0.05"));

    const decoded = portalInterface.decodeFunctionData("newTokenV7", tx.data);
    const p = decoded[0];
    expect(p.name).toBe("Test Coin");
    expect(p.symbol).toBe("TCOIN");
    expect(p.dexThresh).toBe(BigInt(DEX_THRESH.FOUR_FIFTHS));
    expect(p.migratorType).toBe(BigInt(MIGRATOR.PCS_INFINITY_CL));
    expect(p.tokenVersion).toBe(BigInt(TOKEN_VERSION.STANDARD_V3));
    expect(p.buyTaxRate).toBe(0n);
    expect(p.sellTaxRate).toBe(0n);
    expect(p.feeConfigs.length).toBe(4);
    expect(p.feeConfigs[0].feeType).toBe(BigInt(FEE_TYPE.DIVIDEND));
    expect(p.feeConfigs[0].bps).toBe(10000n);
    expect(p.feeConfigs[1].feeType).toBe(BigInt(FEE_TYPE.NONE));
  });

  test("encodes newTokenV6 for tax-v3 with custom buy/sell taxes and split", () => {
    const tx = buildNewTokenTx({
      mode: "tax-v3",
      name: "Tax Coin",
      symbol: "taxc",
      meta: "https://gateway.iqlabs.dev/data/" + SAMPLE_TX + "?network=bsc",
      salt: taxSalt.salt,
      quoteAmtWei: parseEther("0.02"),
      beneficiary: SAMPLE_WALLET,
      buyTaxRateBps: 300,
      sellTaxRateBps: 500,
      mktBps: 4000,
      dividendBps: 6000,
    });
    expect(tx.to).toBe(PORTAL);
    expect(tx.value).toBe(parseEther("0.02"));

    const decoded = portalInterface.decodeFunctionData("newTokenV6", tx.data);
    const p = decoded[0];
    expect(p.symbol).toBe("TAXC");
    expect(p.migratorType).toBe(BigInt(MIGRATOR.V2));
    expect(p.tokenVersion).toBe(BigInt(TOKEN_VERSION.TAX_V3));
    expect(p.beneficiary).toBe(SAMPLE_WALLET);
    expect(p.buyTaxRate).toBe(300n);
    expect(p.sellTaxRate).toBe(500n);
    expect(p.mktBps).toBe(4000n);
    expect(p.dividendBps).toBe(6000n);
  });

  test("rejects invalid tax rates, split sums, and missing beneficiary", () => {
    expect(() => validateLaunchOptions({
      mode: "tax-v3", name: "Bad", symbol: "BAD", meta: "https://x", salt: taxSalt.salt,
      quoteAmtWei: 0n, buyTaxRateBps: 50, sellTaxRateBps: 300,
    })).toThrow(/100 and 1000 bps/);

    expect(() => validateLaunchOptions({
      mode: "tax-v3", name: "Bad", symbol: "BAD", meta: "https://x", salt: taxSalt.salt,
      quoteAmtWei: 0n, mktBps: 5000, dividendBps: 3000,
    })).toThrow(/10000 bps/);

    expect(() => buildNewTokenTx({
      mode: "tax-v3", name: "Bad", symbol: "BAD", meta: "https://x", salt: taxSalt.salt,
      quoteAmtWei: 0n,
    })).toThrow(/beneficiary/);
  });

  test("parses BNB inputs strictly", () => {
    expect(parseBnbInput("0")).toBe(0n);
    expect(parseBnbInput("")).toBe(0n);
    expect(parseBnbInput("0.05")).toBe(parseEther("0.05"));
    expect(() => parseBnbInput("-1")).toThrow();
    expect(() => parseBnbInput("abc")).toThrow();
  });
});

describe("Swap encoding, slippage, curve math, and metadata", () => {
  const tokenAddr = "0xC6Cbad2A8f1C3E8a099b0e1EC77AaaE2A2658888";

  test("encodes buy and sell swapExactInput transactions", () => {
    const buyTx = buildBuyTx({ tokenAddress: tokenAddr, bnbAmountWei: parseEther("0.1"), minTokenOutWei: 1000n });
    expect(buyTx.to).toBe(PORTAL);
    expect(buyTx.value).toBe(parseEther("0.1"));
    const decodedBuy = portalInterface.decodeFunctionData("swapExactInput", buyTx.data)[0];
    expect(decodedBuy.inputToken).toBe(ZeroAddress);
    expect(decodedBuy.outputToken).toBe(tokenAddr);
    expect(decodedBuy.inputAmount).toBe(parseEther("0.1"));
    expect(decodedBuy.minOutputAmount).toBe(1000n);

    const sellTx = buildSellTx({ tokenAddress: tokenAddr, tokenAmountWei: parseEther("1000"), minBnbOutWei: 500n });
    expect(sellTx.value).toBe(0n);
    const decodedSell = portalInterface.decodeFunctionData("swapExactInput", sellTx.data)[0];
    expect(decodedSell.inputToken).toBe(tokenAddr);
    expect(decodedSell.outputToken).toBe(ZeroAddress);
    expect(decodedSell.inputAmount).toBe(parseEther("1000"));
    expect(decodedSell.minOutputAmount).toBe(500n);
  });

  test("computes slippage bounds and decodes custom portal errors", () => {
    expect(applySlippageBps(10_000n, 200)).toBe(9_800n);
    expect(() => applySlippageBps(10_000n, 6000)).toThrow();
    const encodedErr = portalInterface.encodeErrorResult("FeatureDisabled", []);
    expect(decodePortalError({ data: encodedErr })).toBe("FeatureDisabled");
  });

  test("CDPV2 bonding curve buy and sell estimates are consistent", () => {
    const buy = estimateCurveBuy({ bnbIn: 0.05, circulatingSupply: 0, slippageBps: 200 });
    expect(buy.outputAmount).toBeGreaterThan(8_000_000);
    expect(buy.outputAmount).toBeLessThan(10_000_000);
    expect(buy.minOutputAmount).toBeCloseTo(buy.outputAmount * 0.98, 4);
    expect(buy.graduationPctAfter).toBeCloseTo((buy.newCirculatingSupply / 800_000_000) * 100, 4);

    const sell = estimateCurveSell({ tokensIn: buy.outputAmount, circulatingSupply: buy.newCirculatingSupply, slippageBps: 200 });
    expect(sell.outputAmount).toBeGreaterThan(0.048);
    expect(sell.outputAmount).toBeLessThan(0.05);
    expect(computeGraduationProgressPct(400_000_000, 800_000_000)).toBe(50);
  });

  test("builds IQ permanent BSC metadata JSON envelope", () => {
    const meta = buildFlapMetaJson({
      name: "Demo",
      symbol: "dmo",
      description: "On-chain test",
      image: "https://gateway.iqlabs.dev/img/" + SAMPLE_TX + ".png?network=bsc",
      mediaUrl: "https://gateway.iqlabs.dev/media/" + SAMPLE_TX + "?network=bsc",
      srcTxHash: SAMPLE_TX,
      creator: SAMPLE_WALLET,
    });
    expect(meta.symbol).toBe("DMO");
    expect(meta.iq_chain).toBe("bsc");
    expect(meta.iq_contract).toBe(IQ_CODEIN_BSC);
    expect(meta.iq_inscription_tx).toBe(SAMPLE_TX);
    expect(meta.iq_onchain_media).toContain("network=bsc");
  });
});

describe("Markets and EVM multi-chain wiring", () => {
  test("markets.js routes Solana, Robinhood, and BSC trade links cleanly", () => {
    expect(tradeUrl("solana", "So111")).toBe("https://pump.fun/coin/So111");
    expect(tradeLabel("solana")).toBe("TRADE ON PUMP.FUN");
    expect(tradeUrl("robinhood", "0xabc")).toBe("https://www.ponsfamily.com/launchpad/0xabc");
    expect(tradeLabel("robinhood")).toBe("TRADE ON PONS");
    expect(tradeUrl("bsc", "0x8888")).toBe("https://flap.sh/bnb/0x8888");
    expect(tradeLabel("bsc")).toBe("TRADE ON FLAP.SH");
  });

  test("evm.js switches cleanly between Robinhood and BSC without breaking defaults", async () => {
    const seenNetworks = [];
    mock.module("@iqlabs-official/ethereum-sdk", () => ({
      setNetwork: (mode, rpc) => seenNetworks.push([mode, rpc]),
      utils: {
        getBasicFee: async () => parseEther("0.0005"),
        getLinkedListFee: async () => parseEther("0.0015"),
      },
      writer: {},
    }));
    const evm = await import("../src/chain/evm.js");
    expect(evm.EVM_CHAINS.robinhood.chainId).toBe(4663);
    expect(evm.EVM_CHAINS.bsc.chainId).toBe(56);
    expect(evm.EVM_CHAINS.bsc.chainHex).toBe("0x38");
    expect(evm.EVM_CHAINS.bsc.codeIn).toBe(IQ_CODEIN_BSC);

    evm.setEvmNetwork("bsc");
    expect(evm.evmNetwork()).toBe("bsc");
    expect(evm.evmImgUrl(SAMPLE_TX, "bsc")).toBe("https://gateway.iqlabs.dev/img/" + SAMPLE_TX + ".png?network=bsc");
    expect(evm.evmMediaUrl(SAMPLE_TX, "bsc")).toBe("https://gateway.iqlabs.dev/media/" + SAMPLE_TX + "?network=bsc");
    expect(evm.evmDataUrl(SAMPLE_TX, "bsc")).toBe("https://gateway.iqlabs.dev/data/" + SAMPLE_TX + "?network=bsc");
    expect(evm.evmExplorerTx("bsc")).toBe("https://bscscan.com/tx/");
    expect(evm.estimateEvmCost(500, "bsc").totalLabel).toContain("BNB");
    expect(evm.estimateEvmCost(500, "robinhood").totalLabel).toContain("ETH");
    expect(seenNetworks.some(([m]) => m === "bsc")).toBe(true);
  });
});
