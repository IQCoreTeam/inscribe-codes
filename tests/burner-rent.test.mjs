import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@solana/web3.js" || specifier === "@iqlabs-official/solana-sdk") {
      return { shortCircuit: true, url: `mock:${specifier}` };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:@solana/web3.js") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export class Keypair { static fromSeed(s) { return { seed: s }; } }
          export class PublicKey {
            constructor(v) { this.v = String(v); }
            toBytes() { return new Uint8Array([1]); }
            static findProgramAddressSync(seeds) { return [new PublicKey(seeds.length)]; }
          }
          export const SystemProgram = { programId: "sys", transfer: (args) => args };
          export class TransactionInstruction { constructor(args) { Object.assign(this, args); } }
          export class Transaction {
            add() { return this; }
            sign() {}
            serialize() { return new Uint8Array([1]); }
          }
        `,
      };
    }
    if (url === "mock:@iqlabs-official/solana-sdk") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export const contract = {
            PROGRAM_ID: "iq",
            getCodeAccountPda: () => "code",
            getUserInventoryPda: () => "inventory",
            getUserPda: () => "state",
          };
          export const constants = {
            CODE_ACCOUNT_SPACE: 4215,
            USER_INVENTORY_SPACE: 4213,
          };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { TOKEN_ACCOUNT_RENT, estimateCost, getAccountRent, topUp } = await import("../src/chain/burner.js");

const rentAt = (rate) => (size) => (size + 128) * rate;
const INIT_BYTES = 4215 + 4213 + 1146 + 3 * 128; // 9958

test("pre-quote fallback defaults to SIMD-0437 5080 lamports/byte before RPC sync", () => {
  const est = estimateCost(100);
  const expectedSession = (94 + 128) * 5080;
  const expectedInit = INIT_BYTES * 5080;
  const expectedFloor = 128 * 5080;
  assert.equal(est.rent, expectedSession + expectedInit);
  assert.equal(est.total - est.network - est.codeInFee - est.rent, expectedFloor + 10_000_000);
});

for (const rate of [5080, 696, 6960]) {
  test(`getAccountRent and estimateCost track live RPC rent at ${rate} lamports/byte`, async () => {
    const rent = rentAt(rate);
    const initialized = [4215, 4213, 1146].map((size) => ({
      data: new Uint8Array(size),
      lamports: rent(size),
      owner: { equals: (id) => id === "iq" },
    }));
    const freshConn = {
      getMultipleAccountsInfo: async () => [null, null, null],
      getMinimumBalanceForRentExemption: async (size) => rent(size),
    };
    const freshAccountRent = await getAccountRent(freshConn, "burner");
    assert.equal(freshAccountRent, INIT_BYTES * rate);

    const freshEst = estimateCost(45600, { accountRent: freshAccountRent });
    assert.equal(freshEst.rent, (94 + 128) * rate + INIT_BYTES * rate);
    assert.equal(freshEst.total - freshEst.network - freshEst.codeInFee - freshEst.rent, 128 * rate + 10_000_000);

    // Pre-quote without accountRent also adopts the latest observed live rate.
    const preQuote = estimateCost(100);
    assert.equal(preQuote.rent, (94 + 128) * rate + INIT_BYTES * rate);

    // Returning user with all 3 PDAs already sized still updates live session/floor rent.
    const existingConn = {
      getMultipleAccountsInfo: async () => initialized,
      getMinimumBalanceForRentExemption: async (size) => rent(size),
    };
    assert.equal(await getAccountRent(existingConn, "burner"), 0);
    const returningEst = estimateCost(100, { accountRent: 0 });
    assert.equal(returningEst.rent, (94 + 128) * rate);
    assert.equal(returningEst.total - returningEst.network - returningEst.codeInFee - returningEst.rent, 128 * rate + 10_000_000);
  });
}

test("topUp enforces live 0-byte rent floor instead of legacy 890880", async () => {
  const rate = 696;
  const rent = rentAt(rate);
  const liveMin = rent(0); // 89,088 lamports
  let burnerBal = 0;
  let sent = 0;
  const wallet = { publicKey: "wallet", signTransaction: async (tx) => tx };
  const target = 1_000_000;

  // Wallet has enough for target + 5,000 fee + 89,088 live rent (but far less than legacy 890,880).
  const okConn = {
    getBalance: async (pk) => (pk === "wallet" ? target + 5000 + liveMin : burnerBal),
    getMinimumBalanceForRentExemption: async (size) => rent(size),
    getLatestBlockhash: async () => ({ blockhash: "bh", lastValidBlockHeight: 10 }),
    sendRawTransaction: async () => { sent++; burnerBal = target; return "sig"; },
    confirmTransaction: async () => ({ value: { err: null } }),
  };
  await topUp(okConn, wallet, "burner", target);
  assert.equal(sent, 1);

  // 1 lamport below live rent floor is rejected with dynamic rent message.
  const shortConn = {
    ...okConn,
    getBalance: async (pk) => (pk === "wallet" ? target + 5000 + liveMin - 1 : 0),
  };
  await assert.rejects(topUp(shortConn, wallet, "burner", target), /~0\.0001 of it must stay/);

  // Stock-token topUp combines live minRent with TOKEN_ACCOUNT_RENT.
  const stockToken = { mint: "mint", symbol: "NVDAx", decimals: 8, amount: 500 };
  const burnerPk = { toBytes: () => new Uint8Array([2]) };
  const walletPk = { toBytes: () => new Uint8Array([3]) };
  const stockShortConn = {
    ...okConn,
    getBalance: async (pk) => (pk === walletPk ? target + 5000 + liveMin + TOKEN_ACCOUNT_RENT - 1 : 0),
    getParsedAccountInfo: async () => ({ value: null }),
  };
  await assert.rejects(
    topUp(stockShortConn, { ...wallet, publicKey: walletPk }, burnerPk, target, stockToken),
    /~0\.0001 of it must stay/,
  );
});

test("getAccountRent rejects on foreign owner and failed missing-account rent RPC", async () => {
  await assert.rejects(
    getAccountRent({
      getMultipleAccountsInfo: async () => [{ data: new Uint8Array(4215), lamports: 1, owner: { equals: () => false } }, null, null],
      getMinimumBalanceForRentExemption: async () => 1,
    }, "burner"),
    /unexpected inscription account owner/,
  );

  await assert.rejects(
    getAccountRent({
      getMultipleAccountsInfo: async () => [null, null, null],
      getMinimumBalanceForRentExemption: async () => { throw new Error("RPC unavailable"); },
    }, "burner"),
    /RPC unavailable/,
  );

  // Returning user stays unblocked with clean fallback if baseline rent RPC glitches.
  const sized = [4215, 4213, 1146].map((size) => ({
    data: new Uint8Array(size),
    lamports: 1,
    owner: { equals: (id) => id === "iq" },
  }));
  const rentBefore = estimateCost(100, { accountRent: 0 }).rent;
  assert.equal(
    await getAccountRent({
      getMultipleAccountsInfo: async () => sized,
      getMinimumBalanceForRentExemption: async () => { throw new Error("temporary RPC glitch"); },
    }, "burner"),
    0,
  );
  assert.equal(estimateCost(100, { accountRent: 0 }).rent, rentBefore);
});

test("topUp reuses cached baseline rent on the same connection after getAccountRent", async () => {
  const rate = 5080;
  const rent = rentAt(rate);
  let rentCalls = 0;
  let burnerBal = 0;
  const target = 1_000_000;
  const wallet = { publicKey: "wallet", signTransaction: async (tx) => tx };
  const conn = {
    getMultipleAccountsInfo: async () => [4215, 4213, 1146].map((size) => ({
      data: new Uint8Array(size),
      lamports: rent(size),
      owner: { equals: (id) => id === "iq" },
    })),
    getMinimumBalanceForRentExemption: async (size) => { rentCalls++; return rent(size); },
    getBalance: async (pk) => (pk === "wallet" ? target + 5000 + rent(0) : burnerBal),
    getLatestBlockhash: async () => ({ blockhash: "bh", lastValidBlockHeight: 10 }),
    sendRawTransaction: async () => { burnerBal = target; return "sig"; },
    confirmTransaction: async () => ({ value: { err: null } }),
  };
  await getAccountRent(conn, "burner");
  assert.equal(rentCalls, 2);
  await topUp(conn, wallet, "burner", target);
  assert.equal(rentCalls, 2);
});
