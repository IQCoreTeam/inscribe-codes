// Flap.sh launcher and bonding-curve adapter (BNB Smart Chain, chainId 56).
// Calls Flap Portal v5.29.0 directly from the connected wallet: newTokenV7
// deploys Standard Token V3 (vanity suffix 8888), newTokenV6 deploys Tax
// Token V3 (vanity suffix 7777). Every contract address below is verified live
// on BSC mainnet.
import {
  Contract,
  Interface,
  ZeroAddress,
  ZeroHash,
  formatEther,
  getAddress,
  getBytes,
  getCreate2Address,
  hexlify,
  keccak256,
  parseEther,
  randomBytes,
} from "ethers";

export const BSC_CHAIN_ID = 56;
export const BSC_CHAIN_HEX = "0x38";
export const BSC_DEFAULT_RPC = "https://bsc-rpc.publicnode.com";
export const BSC_EXPLORER = "https://bscscan.com";

export const PORTAL = "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0";
export const VAULT_PORTAL = "0x90497450f2a706f1951b5bdda52B4E5d16f34C06";
export const POOL_LAUNCH_PORTAL = "0x000042108465206185A077Edc3F3fd2b49060000";
export const STANDARD_IMPL = "0x88881b6f03090462a969eC7f48385744Eeb63333";
export const TAX_IMPL = "0x024f18294970B5c76c0691b87f138A0317156422";
export const IQ_CODEIN_BSC = "0x88af59e58C7E5DcbE7cc12972B90cff3fEEF7223";

export const FLAP_CONTRACTS = {
  portal: PORTAL,
  vaultPortal: VAULT_PORTAL,
  poolLaunchPortal: POOL_LAUNCH_PORTAL,
  standardTokenV3Impl: STANDARD_IMPL,
  taxTokenV3Impl: TAX_IMPL,
  taxTokenHelper: "0x53841c73217735F37BC1775538b03b23feFD8346",
  swapRegistry: "0x644A8f560138418bAD4EdEFC7c17878a3c2fBEB6",
  iqCodeInBsc: IQ_CODEIN_BSC,
};

export const FLAP_IPFS_UPLOAD = "https://funcs.flap.sh/api/upload";
export const FLAP_IPFS_GATEWAY = "https://flap.mypinata.cloud/ipfs";

// Verified live CDPV2 bonding curve constants on BSC mainnet (native BNB quote):
// (x + h) * (y + r) = K, totalSupply = 1_000_000_000 (18 decimals), 80% graduation.
export const FLAP_DEFAULT_CURVE = {
  totalSupplyTokens: 1_000_000_000,
  dexSupplyThresholdTokens: 800_000_000,
  rBnb: 6.14,
  hTokens: 107_036_752,
  kProduct: 6_797_205_657.28,
  protocolFeeBps: 125,
};

export const DEX_THRESH = { FOUR_FIFTHS: 1 };
export const MIGRATOR = { V3: 0, V2: 1, PCS_INFINITY_CL: 3 };
export const DEX_ID = { PANCAKESWAP: 0 };
export const TOKEN_VERSION = { TAX_V3: 6, STANDARD_V3: 7 };
export const TOKEN_STATUS = { INVALID: 0, TRADABLE: 1, IN_DUEL: 2, KILLED: 3, DEX: 4 };
export const FEE_TYPE = { NONE: 0, MARKETING_OR_VAULT: 1, DIVIDEND: 2, DEFLATION: 3, LP_BPS: 4 };

export const PORTAL_ABI = [
  "function version() view returns (string)",
  "function SALT_LOCK_FEE() view returns (uint256)",
  "function lockSalt(bytes32 salt, uint8 tokenVersion) payable",
  "function newTokenV6((string name,string symbol,string meta,uint8 dexThresh,bytes32 salt,uint8 migratorType,address quoteToken,uint256 quoteAmt,address beneficiary,bytes permitData,bytes32 extensionID,bytes extensionData,uint8 dexId,uint8 lpFeeProfile,uint16 buyTaxRate,uint16 sellTaxRate,uint64 taxDuration,uint64 antiFarmerDuration,uint16 mktBps,uint16 deflationBps,uint16 dividendBps,uint16 lpBps,uint256 minimumShareBalance,address dividendToken,address commissionReceiver,uint8 tokenVersion) params) payable returns (address token)",
  "function newTokenV7((string name,string symbol,string meta,uint8 dexThresh,bytes32 salt,uint8 migratorType,address quoteToken,uint256 quoteAmt,bytes permitData,bytes32 extensionID,bytes extensionData,uint8 dexId,uint16 buyTaxRate,uint16 sellTaxRate,uint64 taxDuration,uint64 antiFarmerDuration,address commissionReceiver,uint8 tokenVersion,(uint8 feeType,uint16 bps,address marketingAddress,address dividendToken,uint256 minimumShareBalance)[4] feeConfigs) params) payable returns (address token)",
  "function quoteExactInput((address inputToken,address outputToken,uint256 inputAmount) params) returns (uint256 outputAmount)",
  "function swapExactInput((address inputToken,address outputToken,uint256 inputAmount,uint256 minOutputAmount,bytes permitData) params) payable returns (uint256 outputAmount)",
  "function getTokenV8(address token) view returns ((uint8 status,uint256 reserve,uint256 circulatingSupply,uint256 price,uint8 tokenVersion,uint256 r,uint256 h,uint256 k,uint256 dexSupplyThresh,address quoteTokenAddress,bool nativeToQuoteSwapEnabled,bytes32 extensionID,uint256 buyTaxRate,uint256 sellTaxRate,address pool) state)",
  "event TokenCreated(uint256 ts, address creator, uint256 nonce, address token, string name, string symbol, string meta)",
  "event FlapTokenCirculatingSupplyChanged(address token, uint256 newSupply)",
  "error VanityAddressRequirementNotMet(address predicted)",
  "error FlapSaltLockedByAnotherUser(bytes32 salt, address locker)",
  "error FeatureDisabled()",
  "error NewTokenV7RuleViolation(uint8 rule)",
  "error InvalidTaxDistribution()",
  "error MinimumShareBalanceTooLow()",
  "error InvalidDexThresholdType(uint8 dexThresh)",
  "error SlippageTooHigh(uint256 actual, uint256 minExpected)",
  "error TokenNotTradable(address token)",
];

export const TOKEN_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function metaURI() view returns (string)",
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
];

export const portalInterface = new Interface(PORTAL_ABI);
export const tokenInterface = new Interface(TOKEN_ABI);

const MIN_SHARE_BALANCE = parseEther("10000");

export function getModeSpec(mode = "standard-v3") {
  if (mode === "tax-v3") {
    return {
      mode: "tax-v3",
      tokenImpl: TAX_IMPL,
      suffix: "7777",
      tokenVersion: TOKEN_VERSION.TAX_V3,
      migratorType: MIGRATOR.V2,
      entryPoint: "newTokenV6",
    };
  }
  return {
    mode: "standard-v3",
    tokenImpl: STANDARD_IMPL,
    suffix: "8888",
    tokenVersion: TOKEN_VERSION.STANDARD_V3,
    migratorType: MIGRATOR.PCS_INFINITY_CL,
    entryPoint: "newTokenV7",
  };
}

// EIP-1167 minimal proxy creation bytecode deployed by Portal via CREATE2.
export function buildEip1167InitCode(tokenImpl) {
  const cleanImpl = getAddress(tokenImpl).slice(2).toLowerCase();
  return "0x3d602d80600a3d3981f3363d3d373d3d3d363d73" + cleanImpl + "5af43d82803e903d91602b57fd5bf3";
}

export function predictFlapTokenAddress(salt, tokenImpl, portal = PORTAL) {
  const initCodeHash = keccak256(buildEip1167InitCode(tokenImpl));
  return getCreate2Address(getAddress(portal), salt, initCodeHash);
}

export function validateVanitySalt(salt, mode = "standard-v3", portal = PORTAL) {
  const spec = getModeSpec(mode);
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(salt || ""))) {
    return { valid: false, predictedToken: ZeroAddress, expectedSuffix: spec.suffix };
  }
  const predictedToken = predictFlapTokenAddress(salt, spec.tokenImpl, portal);
  return {
    valid: predictedToken.toLowerCase().endsWith(spec.suffix),
    predictedToken,
    expectedSuffix: spec.suffix,
  };
}

function buildCreate2Buffer(factory, initCodeHash, seedHex) {
  const buf = new Uint8Array(85);
  buf[0] = 0xff;
  buf.set(getBytes(factory), 1);
  const startSalt = seedHex && /^0x[0-9a-fA-F]{64}$/.test(seedHex)
    ? seedHex
    : keccak256(randomBytes(32));
  buf.set(getBytes(startSalt), 21);
  buf.set(getBytes(initCodeHash), 53);
  return buf;
}

function bumpSalt(saltSlice) {
  for (let i = 31; i >= 0; i--) {
    saltSlice[i] = (saltSlice[i] + 1) & 0xff;
    if (saltSlice[i] !== 0) return;
  }
}

// Synchronous CREATE2 vanity miner (~65,536 hashes expected). Reuses a single
// 85-byte EIP-1014 buffer and only formats the checksummed address on match.
export function mineVanitySalt(mode = "standard-v3", { portal = PORTAL, seedHex, maxAttempts = 1_500_000 } = {}) {
  const spec = getModeSpec(mode);
  const factory = getAddress(portal);
  const initCodeHash = keccak256(buildEip1167InitCode(spec.tokenImpl));
  const buf = buildCreate2Buffer(factory, initCodeHash, seedHex);
  const saltSlice = buf.subarray(21, 53);

  for (let attempts = 1; attempts <= maxAttempts; attempts++) {
    const hash = keccak256(buf);
    if (hash.endsWith(spec.suffix)) {
      const salt = hexlify(saltSlice);
      const predictedToken = getCreate2Address(factory, salt, initCodeHash);
      return { salt, predictedToken, suffix: spec.suffix, tokenImpl: spec.tokenImpl, attempts };
    }
    bumpSalt(saltSlice);
  }
  throw new Error("failed to mine Flap vanity salt ending in " + spec.suffix + " within " + maxAttempts + " attempts");
}

// Non-blocking vanity miner for browser UI: yields every batchSize hashes so
// the progress indicator keeps painting smoothly.
export async function mineVanitySaltAsync(mode = "standard-v3", { portal = PORTAL, seedHex, maxAttempts = 1_500_000, batchSize = 16384 } = {}) {
  const spec = getModeSpec(mode);
  const factory = getAddress(portal);
  const initCodeHash = keccak256(buildEip1167InitCode(spec.tokenImpl));
  const buf = buildCreate2Buffer(factory, initCodeHash, seedHex);
  const saltSlice = buf.subarray(21, 53);

  for (let attempts = 1; attempts <= maxAttempts; attempts++) {
    const hash = keccak256(buf);
    if (hash.endsWith(spec.suffix)) {
      const salt = hexlify(saltSlice);
      const predictedToken = getCreate2Address(factory, salt, initCodeHash);
      return { salt, predictedToken, suffix: spec.suffix, tokenImpl: spec.tokenImpl, attempts };
    }
    bumpSalt(saltSlice);
    if (attempts % batchSize === 0) await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error("failed to mine Flap vanity salt ending in " + spec.suffix + " within " + maxAttempts + " attempts");
}

// Parse a decimal BNB input string into integer wei, matching pumpfun.js validation.
export function parseBnbInput(buy = "0") {
  const raw = String(buy == null ? "0" : buy).trim() || "0";
  if (!/^\d*(\.\d*)?$/.test(raw) || raw === ".") throw new Error("opening buy must be a non-negative number");
  const [, fraction = ""] = raw.split(".");
  if (fraction.length > 18) throw new Error("opening buy has more than 18 decimal places");
  return parseEther(raw);
}

// Validate launch parameters against Portal v5.29.0 rules before signing.
export function validateLaunchOptions(opts) {
  if (!opts || !String(opts.name || "").trim()) throw new Error("name is required");
  if (!String(opts.symbol || "").trim()) throw new Error("symbol is required");
  if (!String(opts.meta || "").trim()) throw new Error("metadata URI or IPFS CID is required");
  const quoteAmtWei = BigInt(opts.quoteAmtWei ?? 0n);
  if (quoteAmtWei < 0n) throw new Error("opening buy cannot be negative");

  const mode = opts.mode || "standard-v3";
  const saltCheck = validateVanitySalt(opts.salt, mode, opts.portalAddress || PORTAL);
  if (!saltCheck.valid) {
    throw new Error("vanity salt invalid for " + mode + ": predicted " + saltCheck.predictedToken + " does not end with " + saltCheck.expectedSuffix);
  }

  if (mode === "tax-v3") {
    const buyTax = opts.buyTaxRateBps ?? 300;
    const sellTax = opts.sellTaxRateBps ?? 300;
    if (buyTax < 100 || buyTax > 1000 || sellTax < 100 || sellTax > 1000) {
      throw new Error("tax V3 buy/sell tax rates must be between 100 and 1000 bps (1% to 10%)");
    }
    const mkt = opts.mktBps ?? 5000;
    const defl = opts.deflationBps ?? 0;
    const div = opts.dividendBps ?? 5000;
    const lp = opts.lpBps ?? 0;
    if (mkt + defl + div + lp !== 10_000) {
      throw new Error("tax split must sum to 10000 bps (got " + (mkt + defl + div + lp) + ")");
    }
    const minShare = opts.minimumShareBalanceWei ?? MIN_SHARE_BALANCE;
    if (div > 0 && BigInt(minShare) < MIN_SHARE_BALANCE) {
      throw new Error("minimumShareBalance must be at least 10,000 tokens when dividendBps > 0");
    }
  } else {
    const minShare = opts.minimumShareBalanceWei ?? MIN_SHARE_BALANCE;
    if (BigInt(minShare) < MIN_SHARE_BALANCE) {
      throw new Error("standard V3 requires minimumShareBalance >= 10,000 tokens");
    }
  }
}

// Build an unsigned ethers v6 TransactionRequest for Portal.newTokenV7 (standard-v3)
// or Portal.newTokenV6 (tax-v3).
export function buildNewTokenTx(opts) {
  validateLaunchOptions(opts);
  const mode = opts.mode || "standard-v3";
  const portal = getAddress(opts.portalAddress || PORTAL);
  const quoteToken = opts.quoteToken ? getAddress(opts.quoteToken) : ZeroAddress;
  const quoteAmtWei = BigInt(opts.quoteAmtWei ?? 0n);
  const value = quoteToken === ZeroAddress ? quoteAmtWei : 0n;

  if (mode === "tax-v3") {
    const beneficiary = opts.beneficiary ? getAddress(opts.beneficiary) : ZeroAddress;
    if (beneficiary === ZeroAddress) throw new Error("tax V3 launch requires a non-zero beneficiary wallet");
    const params = {
      name: String(opts.name).trim(),
      symbol: String(opts.symbol).trim().toUpperCase(),
      meta: String(opts.meta).trim(),
      dexThresh: DEX_THRESH.FOUR_FIFTHS,
      salt: opts.salt,
      migratorType: MIGRATOR.V2,
      quoteToken,
      quoteAmt: quoteAmtWei,
      beneficiary,
      permitData: "0x",
      extensionID: ZeroHash,
      extensionData: "0x",
      dexId: DEX_ID.PANCAKESWAP,
      lpFeeProfile: 0,
      buyTaxRate: opts.buyTaxRateBps ?? 300,
      sellTaxRate: opts.sellTaxRateBps ?? 300,
      taxDuration: BigInt(opts.taxDurationSec ?? 365n * 86400n),
      antiFarmerDuration: BigInt(opts.antiFarmerDurationSec ?? 3600n),
      mktBps: opts.mktBps ?? 5000,
      deflationBps: opts.deflationBps ?? 0,
      dividendBps: opts.dividendBps ?? 5000,
      lpBps: opts.lpBps ?? 0,
      minimumShareBalance: BigInt(opts.minimumShareBalanceWei ?? MIN_SHARE_BALANCE),
      dividendToken: opts.dividendToken ? getAddress(opts.dividendToken) : quoteToken,
      commissionReceiver: opts.commissionReceiver ? getAddress(opts.commissionReceiver) : ZeroAddress,
      tokenVersion: TOKEN_VERSION.TAX_V3,
    };
    return {
      to: portal,
      data: portalInterface.encodeFunctionData("newTokenV6", [params]),
      value,
      chainId: BSC_CHAIN_ID,
    };
  }

  // Standard Non-Tax Token V3 via newTokenV7: Portal v5.27+ requires one
  // DIVIDEND slot at 10000 bps paying holders in quoteToken.
  const emptyFee = {
    feeType: FEE_TYPE.NONE,
    bps: 0,
    marketingAddress: ZeroAddress,
    dividendToken: ZeroAddress,
    minimumShareBalance: 0n,
  };
  const dividendFee = {
    feeType: FEE_TYPE.DIVIDEND,
    bps: 10_000,
    marketingAddress: ZeroAddress,
    dividendToken: quoteToken,
    minimumShareBalance: BigInt(opts.minimumShareBalanceWei ?? MIN_SHARE_BALANCE),
  };

  const paramsV7 = {
    name: String(opts.name).trim(),
    symbol: String(opts.symbol).trim().toUpperCase(),
    meta: String(opts.meta).trim(),
    dexThresh: DEX_THRESH.FOUR_FIFTHS,
    salt: opts.salt,
    migratorType: MIGRATOR.PCS_INFINITY_CL,
    quoteToken,
    quoteAmt: quoteAmtWei,
    permitData: "0x",
    extensionID: ZeroHash,
    extensionData: "0x",
    dexId: DEX_ID.PANCAKESWAP,
    buyTaxRate: 0,
    sellTaxRate: 0,
    taxDuration: 0n,
    antiFarmerDuration: 0n,
    commissionReceiver: ZeroAddress,
    tokenVersion: TOKEN_VERSION.STANDARD_V3,
    feeConfigs: [dividendFee, emptyFee, emptyFee, emptyFee],
  };

  return {
    to: portal,
    data: portalInterface.encodeFunctionData("newTokenV7", [paramsV7]),
    value,
    chainId: BSC_CHAIN_ID,
  };
}

// Decode a Portal revert error if ethers returned revert data.
export function decodePortalError(err) {
  const data = err && (err.data || (err.info && err.info.error && err.info.error.data));
  if (typeof data === "string" && data.startsWith("0x") && data.length >= 10) {
    try {
      const parsed = portalInterface.parseError(data);
      if (parsed) return parsed.name + (parsed.args.length ? "(" + parsed.args.join(", ") + ")" : "");
    } catch (e) { /* fall through */ }
  }
  return String((err && (err.shortMessage || err.reason || err.message)) || err);
}

// Build Flap-compatible metadata JSON referencing the permanent IQ BSC inscription.
export function buildFlapMetaJson({
  name, symbol, description = "", image = "", mediaUrl = "", srcTxHash = "",
  website = "", twitter = "", telegram = "", creator = ZeroAddress,
}) {
  return {
    name: String(name || "").trim(),
    symbol: String(symbol || "").trim().toUpperCase(),
    description: String(description || "").trim(),
    image: String(image || mediaUrl || "").trim(),
    iq_onchain_media: mediaUrl || image || null,
    iq_inscription_tx: srcTxHash || null,
    iq_chain: "bsc",
    iq_contract: IQ_CODEIN_BSC,
    website: website || mediaUrl || null,
    twitter: twitter || null,
    telegram: telegram || null,
    creator: creator || ZeroAddress,
  };
}

// Optional Flap IPFS pin helper (GraphQL multipart upload to funcs.flap.sh).
// Returns the raw IPFS CID string when reachable, or null when skipped/blocked.
export async function pinFlapIpfs({
  imageBlob, imageName = "token.png", name, symbol, description = "",
  website = "", twitter = "", telegram = "", creator = ZeroAddress, fetchImpl = fetch,
}) {
  if (!imageBlob) return null;
  const form = new FormData();
  const query = "mutation Create($file: Upload!, $meta: MetadataInput!) { create(file: $file, meta: $meta) }";
  form.append("operations", JSON.stringify({
    query,
    variables: {
      file: null,
      meta: {
        name: String(name || "").trim(),
        symbol: String(symbol || "").trim().toUpperCase(),
        description: String(description || "").trim(),
        website: website || null,
        twitter: twitter || null,
        telegram: telegram || null,
        creator: creator || ZeroAddress,
      },
    },
  }));
  form.append("map", JSON.stringify({ "0": ["variables.file"] }));
  form.append("0", imageBlob, imageName);
  const res = await fetchImpl(FLAP_IPFS_UPLOAD, { method: "POST", body: form, signal: AbortSignal.timeout(12000) });
  if (!res.ok) return null;
  const body = await res.json();
  return (body && body.data && body.data.create) || null;
}

// Returns { token, txHash, salt, mode }. Mirrors launchOnPons and launchOnPump.
// checkOnly: mines salt, builds calldata, and eth_calls it before opening the wallet.
export async function launchOnFlap({
  signer, mode = "standard-v3", name, symbol, meta, buy = "0", salt,
  beneficiary, buyTaxRateBps, sellTaxRateBps, mktBps, deflationBps, dividendBps, lpBps,
  minimumShareBalanceWei, dividendToken, commissionReceiver, portalAddress = PORTAL,
  checkOnly = false, onStep = () => {},
}) {
  if (!signer) throw new Error("connect the wallet first");
  if (!name || !symbol) throw new Error("name and symbol are required");
  const quoteAmtWei = typeof buy === "bigint" ? buy : parseBnbInput(buy);
  const spec = getModeSpec(mode);
  const from = await signer.getAddress();

  let usedSalt = salt;
  let predictedToken;
  if (!usedSalt) {
    onStep("mining " + spec.suffix + " vanity address");
    const mined = await mineVanitySaltAsync(mode, { portal: portalAddress });
    usedSalt = mined.salt;
    predictedToken = mined.predictedToken;
  } else {
    const check = validateVanitySalt(usedSalt, mode, portalAddress);
    if (!check.valid) throw new Error("vanity salt does not end with " + spec.suffix);
    predictedToken = check.predictedToken;
  }

  const txReq = buildNewTokenTx({
    mode,
    name,
    symbol,
    meta,
    salt: usedSalt,
    quoteAmtWei,
    beneficiary: beneficiary || from,
    buyTaxRateBps,
    sellTaxRateBps,
    mktBps,
    deflationBps,
    dividendBps,
    lpBps,
    minimumShareBalanceWei,
    dividendToken,
    commissionReceiver,
    portalAddress,
  });

  if (checkOnly) {
    onStep("checking the launch before your wallet opens");
    try {
      await signer.provider.call({ to: txReq.to, data: txReq.data, value: txReq.value, from });
      return { token: predictedToken, salt: usedSalt, mode };
    } catch (e) {
      const wouldFail = decodePortalError(e);
      throw Object.assign(new Error("this launch would fail, so nothing was sent: " + wouldFail), { wouldFail });
    }
  }

  onStep("approve the transaction in your wallet");
  const tx = await signer.sendTransaction(txReq);

  onStep("confirming on BNB Smart Chain");
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error("Flap launch transaction reverted: " + (receipt ? receipt.hash : tx.hash));

  const portalLower = getAddress(portalAddress).toLowerCase();
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== portalLower) continue;
    try {
      const parsed = portalInterface.parseLog(log);
      if (parsed && parsed.name === "TokenCreated") {
        return { token: getAddress(parsed.args.token), txHash: receipt.hash, salt: usedSalt, mode };
      }
    } catch (e) { /* skip unrelated log */ }
  }
  throw new Error("launch landed but no TokenCreated event was found: " + receipt.hash);
}

export function applySlippageBps(expectedOutputWei, slippageBps = 200) {
  const expected = BigInt(expectedOutputWei);
  if (expected < 0n) throw new Error("expectedOutputWei cannot be negative");
  if (slippageBps < 0 || slippageBps > 5000) throw new Error("slippageBps must be between 0 and 5000");
  return (expected * BigInt(10_000 - slippageBps)) / 10_000n;
}

export function buildBuyTx({ tokenAddress, bnbAmountWei, minTokenOutWei = 0n, quoteToken = ZeroAddress, permitData = "0x", portalAddress = PORTAL }) {
  const inputAmount = BigInt(bnbAmountWei);
  if (inputAmount <= 0n) throw new Error("buy amount must be positive");
  const portal = getAddress(portalAddress);
  const inputToken = getAddress(quoteToken);
  const outputToken = getAddress(tokenAddress);
  const data = portalInterface.encodeFunctionData("swapExactInput", [{
    inputToken,
    outputToken,
    inputAmount,
    minOutputAmount: BigInt(minTokenOutWei),
    permitData,
  }]);
  return { to: portal, data, value: inputToken === ZeroAddress ? inputAmount : 0n, chainId: BSC_CHAIN_ID };
}

export function buildSellTx({ tokenAddress, tokenAmountWei, minBnbOutWei = 0n, quoteToken = ZeroAddress, permitData = "0x", portalAddress = PORTAL }) {
  const inputAmount = BigInt(tokenAmountWei);
  if (inputAmount <= 0n) throw new Error("sell amount must be positive");
  const portal = getAddress(portalAddress);
  const inputToken = getAddress(tokenAddress);
  const outputToken = getAddress(quoteToken);
  const data = portalInterface.encodeFunctionData("swapExactInput", [{
    inputToken,
    outputToken,
    inputAmount,
    minOutputAmount: BigInt(minBnbOutWei),
    permitData,
  }]);
  return { to: portal, data, value: 0n, chainId: BSC_CHAIN_ID };
}

export async function quoteBuy(provider, tokenAddress, bnbAmountWei, quoteToken = ZeroAddress, portalAddress = PORTAL) {
  const amount = BigInt(bnbAmountWei);
  if (amount <= 0n) return 0n;
  const portal = new Contract(getAddress(portalAddress), PORTAL_ABI, provider);
  const out = await portal.quoteExactInput.staticCall({
    inputToken: getAddress(quoteToken),
    outputToken: getAddress(tokenAddress),
    inputAmount: amount,
  });
  return BigInt(out);
}

export async function quoteSell(provider, tokenAddress, tokenAmountWei, quoteToken = ZeroAddress, portalAddress = PORTAL) {
  const amount = BigInt(tokenAmountWei);
  if (amount <= 0n) return 0n;
  const portal = new Contract(getAddress(portalAddress), PORTAL_ABI, provider);
  const out = await portal.quoteExactInput.staticCall({
    inputToken: getAddress(tokenAddress),
    outputToken: getAddress(quoteToken),
    inputAmount: amount,
  });
  return BigInt(out);
}

export async function readPortalInfo(provider, portalAddress = PORTAL) {
  const portal = new Contract(getAddress(portalAddress), PORTAL_ABI, provider);
  const [version, saltLockFeeWei] = await Promise.all([portal.version(), portal.SALT_LOCK_FEE()]);
  return {
    version: String(version),
    saltLockFeeWei: BigInt(saltLockFeeWei),
    saltLockFeeBnb: formatEther(saltLockFeeWei),
  };
}

export async function readTokenStateV8(provider, tokenAddress, portalAddress = PORTAL) {
  const portal = new Contract(getAddress(portalAddress), PORTAL_ABI, provider);
  const raw = await portal.getTokenV8(getAddress(tokenAddress));
  return {
    status: Number(raw.status ?? raw[0]),
    reserve: BigInt(raw.reserve ?? raw[1]),
    circulatingSupply: BigInt(raw.circulatingSupply ?? raw[2]),
    price: BigInt(raw.price ?? raw[3]),
    tokenVersion: Number(raw.tokenVersion ?? raw[4]),
    r: BigInt(raw.r ?? raw[5]),
    h: BigInt(raw.h ?? raw[6]),
    k: BigInt(raw.k ?? raw[7]),
    dexSupplyThresh: BigInt(raw.dexSupplyThresh ?? raw[8]),
    quoteTokenAddress: getAddress(raw.quoteTokenAddress ?? raw[9]),
    nativeToQuoteSwapEnabled: Boolean(raw.nativeToQuoteSwapEnabled ?? raw[10]),
    extensionID: String(raw.extensionID ?? raw[11]),
    buyTaxRate: BigInt(raw.buyTaxRate ?? raw[12]),
    sellTaxRate: BigInt(raw.sellTaxRate ?? raw[13]),
    pool: getAddress(raw.pool ?? raw[14]),
  };
}

// Mirror of readPonsToken: reads live token metadata + Portal state on BSC.
export async function readFlapToken(provider, tokenAddress, portalAddress = PORTAL) {
  const addr = getAddress(tokenAddress);
  const tok = new Contract(addr, TOKEN_ABI, provider);
  const [name, symbol, decimals, totalSupply, metaURI, state] = await Promise.all([
    tok.name().catch(() => ""),
    tok.symbol().catch(() => ""),
    tok.decimals().then(Number).catch(() => 18),
    tok.totalSupply().then(BigInt).catch(() => 0n),
    tok.metaURI().catch(() => ""),
    readTokenStateV8(provider, addr, portalAddress).catch(() => null),
  ]);
  return { address: addr, name, symbol, decimals, totalSupply, metaURI, state };
}

// Resolve a token's on-chain metaURI into display metadata JSON (gateway JSON
// or IPFS CID on Flap's Pinata gateway). Returns null if unreachable or plain image.
export async function fetchFlapMetadata(metaURI) {
  const raw = String(metaURI || "").trim();
  if (!raw) return null;
  const url = /^https?:\/\//i.test(raw)
    ? raw
    : raw.startsWith("ipfs://")
      ? FLAP_IPFS_GATEWAY + "/" + raw.slice(7)
      : FLAP_IPFS_GATEWAY + "/" + raw;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("json") && !ct.includes("text/plain")) return null;
    const parsed = await res.json();
    if (parsed && typeof parsed.data === "string") {
      try { return JSON.parse(parsed.data); } catch (e) { /* return outer object */ }
    }
    return parsed;
  } catch (e) {
    return null;
  }
}

export function computeGraduationProgressPct(circulatingSupply, dexSupplyThresh = FLAP_DEFAULT_CURVE.dexSupplyThresholdTokens) {
  const c = typeof circulatingSupply === "bigint" ? Number(circulatingSupply) : Number(circulatingSupply || 0);
  const t = typeof dexSupplyThresh === "bigint" ? Number(dexSupplyThresh) : Number(dexSupplyThresh || 0);
  if (t <= 0 || c <= 0) return 0;
  return Math.min(100, Math.max(0, (c / t) * 100));
}

// Pure CDPV2 bonding-curve estimator for instant UI previews (BNB -> tokens).
export function estimateCurveBuy({
  bnbIn,
  circulatingSupply = 0,
  slippageBps = 200,
  buyTaxBps = 0,
  r = FLAP_DEFAULT_CURVE.rBnb,
  h = FLAP_DEFAULT_CURVE.hTokens,
  k = FLAP_DEFAULT_CURVE.kProduct,
  dexSupplyThresh = FLAP_DEFAULT_CURVE.dexSupplyThresholdTokens,
}) {
  const totalSupply = FLAP_DEFAULT_CURVE.totalSupplyTokens;
  const currentX = Math.max(1, totalSupply - circulatingSupply);
  const curveReserveBefore = Math.max(0, k / (currentX + h) - r);
  const priceBeforeBnb = (curveReserveBefore + r) / (currentX + h);
  if (!(bnbIn > 0)) {
    return {
      outputAmount: 0,
      minOutputAmount: 0,
      priceBeforeBnb,
      priceAfterBnb: priceBeforeBnb,
      priceImpactPct: 0,
      protocolFeeBnb: 0,
      taxFeePct: buyTaxBps / 100,
      newCirculatingSupply: circulatingSupply,
      graduationPctAfter: computeGraduationProgressPct(circulatingSupply, dexSupplyThresh),
    };
  }
  const protocolFeeBnb = (bnbIn * FLAP_DEFAULT_CURVE.protocolFeeBps) / 10_000;
  const netBnbIn = Math.max(0, bnbIn - protocolFeeBnb);
  const newReserve = curveReserveBefore + netBnbIn;
  const newX = Math.max(totalSupply - dexSupplyThresh, k / (newReserve + r) - h);
  const grossTokensOut = Math.max(0, currentX - newX);
  const outputAmount = grossTokensOut * (1 - buyTaxBps / 10_000);
  const minOutputAmount = outputAmount * (1 - slippageBps / 10_000);
  const priceAfterBnb = (newReserve + r) / (newX + h);
  const priceImpactPct = priceBeforeBnb > 0 ? Math.max(0, ((priceAfterBnb - priceBeforeBnb) / priceBeforeBnb) * 100) : 0;
  const newCirculatingSupply = Math.min(dexSupplyThresh, totalSupply - newX);
  return {
    outputAmount,
    minOutputAmount,
    priceBeforeBnb,
    priceAfterBnb,
    priceImpactPct,
    protocolFeeBnb,
    taxFeePct: buyTaxBps / 100,
    newCirculatingSupply,
    graduationPctAfter: computeGraduationProgressPct(newCirculatingSupply, dexSupplyThresh),
  };
}

// Pure CDPV2 bonding-curve estimator for instant UI previews (tokens -> BNB).
export function estimateCurveSell({
  tokensIn,
  circulatingSupply = 0,
  slippageBps = 200,
  sellTaxBps = 0,
  r = FLAP_DEFAULT_CURVE.rBnb,
  h = FLAP_DEFAULT_CURVE.hTokens,
  k = FLAP_DEFAULT_CURVE.kProduct,
  dexSupplyThresh = FLAP_DEFAULT_CURVE.dexSupplyThresholdTokens,
}) {
  const totalSupply = FLAP_DEFAULT_CURVE.totalSupplyTokens;
  const currentX = Math.max(1, totalSupply - circulatingSupply);
  const curveReserveBefore = Math.max(0, k / (currentX + h) - r);
  const priceBeforeBnb = (curveReserveBefore + r) / (currentX + h);
  if (!(tokensIn > 0)) {
    return {
      outputAmount: 0,
      minOutputAmount: 0,
      priceBeforeBnb,
      priceAfterBnb: priceBeforeBnb,
      priceImpactPct: 0,
      protocolFeeBnb: 0,
      taxFeePct: sellTaxBps / 100,
      newCirculatingSupply: circulatingSupply,
      graduationPctAfter: computeGraduationProgressPct(circulatingSupply, dexSupplyThresh),
    };
  }
  const netTokensIn = tokensIn * (1 - sellTaxBps / 10_000);
  const effectiveSell = Math.min(netTokensIn, circulatingSupply);
  const newX = currentX + effectiveSell;
  const newReserve = Math.max(0, k / (newX + h) - r);
  const grossBnbOut = Math.max(0, curveReserveBefore - newReserve);
  const protocolFeeBnb = (grossBnbOut * FLAP_DEFAULT_CURVE.protocolFeeBps) / 10_000;
  const outputAmount = Math.max(0, grossBnbOut - protocolFeeBnb);
  const minOutputAmount = outputAmount * (1 - slippageBps / 10_000);
  const priceAfterBnb = (newReserve + r) / (newX + h);
  const priceImpactPct = priceBeforeBnb > 0 ? Math.max(0, ((priceBeforeBnb - priceAfterBnb) / priceBeforeBnb) * 100) : 0;
  const newCirculatingSupply = Math.max(0, circulatingSupply - effectiveSell);
  return {
    outputAmount,
    minOutputAmount,
    priceBeforeBnb,
    priceAfterBnb,
    priceImpactPct,
    protocolFeeBnb,
    taxFeePct: sellTaxBps / 100,
    newCirculatingSupply,
    graduationPctAfter: computeGraduationProgressPct(newCirculatingSupply, dexSupplyThresh),
  };
}

export const STATUS_LABELS = {
  0: "Invalid",
  1: "Tradable",
  2: "In Duel",
  3: "Killed",
  4: "Graduated (DEX)",
};
