// Flap launcher (BNB Smart Chain). Flap ships no SDK; its documented
// integration path (docs.flap.sh, developers) is calling the Portal contract
// directly, so only the surface this module uses is transcribed here. v1
// launches the Standard Token V3 only: 0% tax, one click, like pump and Pons.
//
// Flap only accepts a token whose CREATE2 address ends in the vanity suffix
// 8888, so the launcher mines a salt in the browser (~65k keccak expected)
// before the wallet opens.
//
// Verified on-chain (Portal 0xe2cE...9De0, chainId 56, version() v5.29.1);
// addresses match docs.flap.sh deployed-contract-addresses.
import { AbiCoder, Interface, ZeroAddress, ZeroHash, getAddress, getBytes, getCreate2Address, hexlify, keccak256, parseEther } from "ethers";

export const PORTAL = "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0";
// The Standard Token V3 implementation the Portal clones (EIP-1167 proxy).
const STANDARD_IMPL = "0x88881b6f03090462a969eC7f48385744Eeb63333";
const SUFFIX = "8888";
// Dividend holders must hold at least 10,000 tokens (Portal rule).
const MIN_SHARE_BALANCE = parseEther("10000");

const ABI = [
  "function newTokenV7((string name,string symbol,string meta,uint8 dexThresh,bytes32 salt,uint8 migratorType,address quoteToken,uint256 quoteAmt,bytes permitData,bytes32 extensionID,bytes extensionData,uint8 dexId,uint16 buyTaxRate,uint16 sellTaxRate,uint64 taxDuration,uint64 antiFarmerDuration,address commissionReceiver,uint8 tokenVersion,(uint8 feeType,uint16 bps,address marketingAddress,address dividendToken,uint256 minimumShareBalance)[4] feeConfigs) params) payable returns (address token)",
  "event TokenCreated(uint256 ts, address creator, uint256 nonce, address token, string name, string symbol, string meta)",
  "error VanityAddressRequirementNotMet(address predicted)",
  "error FlapSaltLockedByAnotherUser(bytes32 salt, address locker)",
  "error FeatureDisabled()",
  "error NewTokenV7RuleViolation(uint8 rule)",
  "error MinimumShareBalanceTooLow()",
];
const portal = new Interface(ABI);

// EIP-1167 minimal-proxy creation code for the implementation, the init code
// the Portal deploys through CREATE2; its hash fixes salt -> token address.
const initCodeHash = keccak256("0x3d602d80600a3d3981f3363d3d373d3d3d363d73" + STANDARD_IMPL.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3");

// Mine a salt whose predicted token address ends in 8888. Works on one 85-byte
// EIP-1014 buffer (0xff ++ portal ++ salt ++ initCodeHash) and yields to the
// paint loop between batches so the progress label keeps moving.
async function mineSalt() {
  const buf = new Uint8Array(85);
  buf[0] = 0xff;
  buf.set(getBytes(PORTAL), 1);
  crypto.getRandomValues(buf.subarray(21, 53));
  buf.set(getBytes(initCodeHash), 53);
  const salt = buf.subarray(21, 53);
  for (let attempts = 1; attempts <= 1_500_000; attempts++) {
    if (keccak256(buf).endsWith(SUFFIX)) {
      return { salt: hexlify(salt), token: getCreate2Address(PORTAL, hexlify(salt), initCodeHash) };
    }
    for (let i = 31; i >= 0; i--) { salt[i] = (salt[i] + 1) & 0xff; if (salt[i]) break; }
    if (attempts % 16384 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error("could not mine a token address ending in " + SUFFIX + "; try again");
}

// The opening buy as integer wei; same validation the pump launcher applies.
export function parseBnb(buy) {
  const raw = String(buy == null ? "0" : buy).trim() || "0";
  if (!/^\d*(\.\d*)?$/.test(raw) || raw === ".") throw new Error("the opening buy must be a number");
  if ((raw.split(".")[1] || "").length > 18) throw new Error("the opening buy has more than 18 decimal places");
  return parseEther(raw);
}

// A Portal revert as words: its named custom errors, or a plain Error(string).
function revertReason(err) {
  const data = err && (err.data || (err.info && err.info.error && err.info.error.data));
  if (typeof data === "string" && data.length >= 10) {
    if (data.startsWith("0x08c379a0")) {
      try { return String(AbiCoder.defaultAbiCoder().decode(["string"], "0x" + data.slice(10))[0]); } catch (e) { /* fall through */ }
    }
    try {
      const parsed = portal.parseError(data);
      if (parsed) return parsed.name + (parsed.args.length ? "(" + parsed.args.join(", ") + ")" : "");
    } catch (e) { /* fall through */ }
  }
  return String((err && (err.shortMessage || err.reason || err.message)) || err);
}

// Returns { token, txHash }, or null when checkOnly is true. meta is the string
// flap.sh indexes: an IPFS CID from mirrorFlapMetadata, or the permanent IQ
// gateway URL. The launch is simulated before the wallet opens; one that would
// fail throws `wouldFail`.
export async function launchOnFlap({ signer, name, symbol, meta, buy = "0", checkOnly = false, onStep = () => {} }) {
  if (!signer) throw new Error("connect the wallet first");
  if (!name || !symbol) throw new Error("name and symbol are required");
  const value = parseBnb(buy);

  onStep("mining the " + SUFFIX + " vanity address");
  const mined = await mineSalt();

  // Portal v5.27+ requires standard V3 fee slot 0 to be DIVIDEND (feeType 2)
  // at 10000 bps: trading fees stream to token holders, like every coin
  // launched here. dexThresh 1 = graduate at 4/5 supply; migratorType 3 =
  // PancakeSwap Infinity CL; dexId 0 = PancakeSwap.
  const emptyFee = { feeType: 0, bps: 0, marketingAddress: ZeroAddress, dividendToken: ZeroAddress, minimumShareBalance: 0n };
  const data = portal.encodeFunctionData("newTokenV7", [{
    name: String(name).trim(), symbol: String(symbol).trim().toUpperCase(), meta: String(meta || "").trim(),
    dexThresh: 1, salt: mined.salt, migratorType: 3, quoteToken: ZeroAddress, quoteAmt: value,
    permitData: "0x", extensionID: ZeroHash, extensionData: "0x", dexId: 0,
    buyTaxRate: 0, sellTaxRate: 0, taxDuration: 0n, antiFarmerDuration: 0n,
    commissionReceiver: ZeroAddress, tokenVersion: 7,
    feeConfigs: [{ feeType: 2, bps: 10_000, marketingAddress: ZeroAddress, dividendToken: ZeroAddress, minimumShareBalance: MIN_SHARE_BALANCE }, emptyFee, emptyFee, emptyFee],
  }]);
  const txReq = { to: PORTAL, data, value };

  onStep("checking the launch before your wallet opens");
  try {
    await signer.provider.call({ ...txReq, from: await signer.getAddress() });
  } catch (e) {
    const wouldFail = revertReason(e);
    throw Object.assign(new Error("this launch would fail, so nothing was sent: " + wouldFail), { wouldFail });
  }
  if (checkOnly) return null;

  onStep("approve the transaction in your wallet");
  const tx = await signer.sendTransaction(txReq);

  onStep("confirming on bnb smart chain");
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error("the launch transaction reverted: " + (receipt ? receipt.hash : tx.hash));

  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== PORTAL.toLowerCase()) continue;
    try {
      const parsed = portal.parseLog(log);
      if (parsed && parsed.name === "TokenCreated") return { token: getAddress(parsed.args.token), txHash: receipt.hash };
    } catch (e) { /* not ours */ }
  }
  // The salt fixed the address up front, so the mined prediction stands in
  // if the event shape ever drifts under a Portal upgrade.
  return { token: mined.token, txHash: receipt.hash };
}

// Mirror the coin's image + links to Flap's own IPFS pin (the official upload
// endpoint; flap.sh and most BSC terminals only read files pinned there), so
// the coin renders on flap.sh too. Returns the meta string for the launch: the
// pinned CID, or `fallback` (the permanent IQ gateway URL) when the pin fails.
// Never throws: the IQ inscription is already on chain and stays the original.
export async function mirrorFlapMetadata({ imageUrl, description = "", website = "", twitter = "", telegram = "", creator, fallback }) {
  try {
    const img = await fetch(imageUrl, { signal: AbortSignal.timeout(8000) });
    if (!img.ok) return fallback;
    const blob = await img.blob();
    if (!blob.size) return fallback;
    const form = new FormData();
    form.append("operations", JSON.stringify({
      query: "mutation Create($file: Upload!, $meta: MetadataInput!) { create(file: $file, meta: $meta) }",
      variables: { file: null, meta: {
        description: String(description || "").trim(), creator: creator || ZeroAddress,
        website: website || null, twitter: twitter || null, telegram: telegram || null,
        github: null, youtube: null, debox: null, ave_community: null, buy: null, sell: null,
      } },
    }));
    form.append("map", JSON.stringify({ 0: ["variables.file"] }));
    form.append("0", blob, "image." + (blob.type.split("/")[1] || "png"));
    const res = await fetch("https://funcs.flap.sh/api/upload", { method: "POST", body: form, signal: AbortSignal.timeout(12000) });
    if (!res.ok) return fallback;
    const cid = (await res.json()).data?.create;
    return typeof cid === "string" && cid.trim() ? cid.trim() : fallback;
  } catch (e) {
    return fallback;
  }
}
