// Solana access. RpcChain talks to a real cluster (mainnet, devnet, a local validator); MockChain is the no-network
// stand-in for development (MOCK_CHAIN=1), where /api/dev/faucet credits test SOL.
//
// House transfers are signed and their signature recorded before they are broadcast (see payments.mjs), so this
// module splits "sign" from "broadcast".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import bs58 from 'bs58';
import { Connection, PublicKey, Keypair, SystemProgram, Transaction, ComputeBudgetProgram } from '@solana/web3.js';

const SYSTEM = SystemProgram.programId.toBase58();
// lamports the hot wallet keeps back when deciding whether it can pay: its rent-exempt minimum (890,880) plus fees.
// A transfer that would leave the account below the rent minimum fails on chain.
export const TX_FEE_MARGIN = 1_000_000;

export function validAddress(a) {
  try { return typeof a === 'string' && a.length >= 32 && a.length <= 44 && PublicKey.isOnCurve(new PublicKey(a).toBytes()); } catch { return false; }
}

// the hot wallet: from HOUSE_SECRET (base58 or a JSON byte array) or HOUSE_KEY_FILE. Off mainnet a key is made and
// kept in DATA_DIR/house-<network>.json if neither is set; on mainnet the config check refuses to start without one.
export function loadHouseKey(CFG, log) {
  // a key with a typo must never reach the logs: JSON.parse's error quotes the text around the mistake, and when
  // nothing catches it Node prints the whole line it was parsing, which here is the hot wallet's secret key
  // (round 229). So every failure is replaced by one that names only where the key came from.
  const parse = (s, from) => {
    let bytes;
    try { s = String(s).trim(); bytes = s.startsWith('[') ? Uint8Array.from(JSON.parse(s)) : bs58.decode(s); }
    catch { throw new Error(`The house key in ${from} can't be read: it must be base58 or a JSON list of 64 numbers, as keygen.mjs writes it (the key itself isn't shown)`); }
    try { return Keypair.fromSecretKey(bytes); }
    catch { throw new Error(`The house key in ${from} isn't a whole Solana secret key: it needs 64 bytes, as keygen.mjs writes it (the key itself isn't shown)`); }
  };
  // both set could be two different keys, and HOUSE_SECRET would quietly win: an old key left in .env after the file
  // got a new one would keep signing (security round 269). The bundled docker-compose sets HOUSE_KEY_FILE itself
  if (CFG.houseSecret && CFG.houseKeyFile) throw new Error('HOUSE_SECRET and HOUSE_KEY_FILE are both set, and they may hold different keys. Keep only one (with the bundled docker-compose, take HOUSE_SECRET out of .env)');
  if (CFG.houseSecret) return parse(CFG.houseSecret, 'HOUSE_SECRET');
  if (CFG.houseKeyFile) {
    let text;
    try { text = fs.readFileSync(CFG.houseKeyFile, 'utf8'); } catch (e) { throw new Error(`HOUSE_KEY_FILE ${CFG.houseKeyFile} can't be read (${e.code || 'error'})`); }
    return parse(text, 'HOUSE_KEY_FILE');
  }
  if (CFG.mainnet) throw new Error('No house key on mainnet');
  const f = path.join(CFG.dataDir, `house-${CFG.network}.json`);
  if (fs.existsSync(f)) return parse(fs.readFileSync(f, 'utf8'), f);
  fs.mkdirSync(CFG.dataDir, { recursive: true });
  const kp = Keypair.generate();
  fs.writeFileSync(f, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600, flag: 'wx' }); // new or not at all (round 443)
  log.info('made a new house wallet for ' + CFG.network, { address: kp.publicKey.toBase58(), file: f });
  return kp;
}


export class RpcChain {
  constructor(CFG, house, log) {
    this.CFG = CFG; this.house = house; this.log = log;
    this.address = house.publicKey.toBase58();
    this.conn = new Connection(CFG.rpc, { commitment: 'confirmed', disableRetryOnRateLimit: false });
    this.cache = null;
  }
  async balance(address, commitment = 'confirmed') { return this.conn.getBalance(new PublicKey(address), commitment); }
  // the bankroll: the hot wallet plus the cold and other reserve addresses (read-only: the server holds no key for them)
  async reserves({ fresh = false } = {}) {
    if (!fresh && this.cache && Date.now() - this.cache.at < 15_000) return this.cache;
    // one reading at a time for everyone who doesn't need a fresh one: when the cache runs out, a burst of public
    // requests (the config every page load asks for) would otherwise each ask the RPC node for every balance
    if (!fresh && this.reading) return this.reading;
    const p = this.readReserves();
    if (!fresh) { this.reading = p; const done = () => { if (this.reading === p) this.reading = null; }; p.then(done, done); }
    return p;
  }
  async readReserves() {
    const addrs = this.CFG.reserveAddresses.filter((a) => a !== this.address);
    // slot: the lowest slot any of these balances was read at. A withdrawal that landed after it may not show in them,
    // so db owed(slot) still counts it.
    const rs = await Promise.all([this.address, ...addrs].map((a) => this.conn.getBalanceAndContext(new PublicKey(a), 'confirmed')));
    const hot = rs[0].value, cold = addrs.map((address, i) => ({ address, lamports: rs[i + 1].value }));
    this.cache = { at: Date.now(), slot: Math.min(...rs.map((r) => r.context.slot)), hot, cold, total: hot + cold.reduce((a, c) => a + c.lamports, 0) };
    return this.cache;
  }
  invalidate() { this.cache = null; this.reading = null; }

  // the deposit the player's wallet signs and sends: a plain transfer to the hot wallet, the player paying the fee
  // The blockhash comes from one shared reading, at most 5 s old (security round 184): every request asked the node, and
  // wallets are free, so 60 new ones on one address asking at their own limits spent 1,200 lookups a minute of the
  // house's RPC quota. A blockhash stays good for about a minute, so 5 s off costs the player nothing.
  async depositMessage(from, lamports) {
    const now = Date.now();
    if (!this.bh || now - this.bh.at > 5000) {
      const p = this.conn.getLatestBlockhash('confirmed');
      this.bh = { at: now, p };
      p.catch(() => { if (this.bh && this.bh.p === p) this.bh = null; });
    }
    const { blockhash, lastValidBlockHeight } = await this.bh.p;
    const payer = new PublicKey(from);
    // With a shared blockhash, two deposits of the same amount by the same player within 5 s were the same transaction
    // byte for byte: the second was turned down as already processed (security round 198). A compute unit limit with a
    // random part makes every message its own; it sets no price, so the player's fee stays the base fee. The limit stays
    // between 200,000 and 400,000, where a transfer with no limit set would be (round 201): a wallet that adds a priority
    // price charges price x limit, so up to 1,010,000 could cost the player five times its priority fee, and as low as
    // 10,000 could fail a deposit a wallet had added its own safety checks to.
    const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight })
      .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 + crypto.randomInt(200_000) }))
      .add(SystemProgram.transfer({ fromPubkey: payer, toPubkey: this.house.publicKey, lamports }));
    return bs58.encode(tx.serializeMessage());
  }

  // the plain system-program transfers in a transaction, decoded here rather than trusting a parsed view
  async readTransfers(signature, commitment) {
    const tx = await this.conn.getTransaction(signature, { commitment, maxSupportedTransactionVersion: 0 });
    if (!tx) return { found: false };
    if (!tx.meta || tx.meta.err) return { found: true, failed: true, slot: tx.slot };
    const msg = tx.transaction.message;
    const keys = msg.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses });
    const transfers = [];
    for (const ix of msg.compiledInstructions) {
      const program = keys.get(ix.programIdIndex);
      if (!program || program.toBase58() !== SYSTEM) continue;
      const data = Buffer.from(ix.data);
      if (data.length !== 12 || data.readUInt32LE(0) !== 2) continue; // SystemInstruction::Transfer { lamports: u64 }
      const from = keys.get(ix.accountKeyIndexes[0]), to = keys.get(ix.accountKeyIndexes[1]);
      if (!from || !to) continue;
      const lamports = Number(data.readBigUInt64LE(4));
      if (!Number.isSafeInteger(lamports)) continue;
      transfers.push({ from: from.toBase58(), to: to.toBase58(), lamports });
    }
    return { found: true, failed: false, slot: tx.slot, blockTime: tx.blockTime, transfers };
  }

  latestBlockhash() { return this.conn.getLatestBlockhash('confirmed'); }
  // sign a transfer from the hot wallet; nothing is sent yet
  signTransfer(to, lamports, { blockhash, lastValidBlockHeight }) {
    const tx = new Transaction({ feePayer: this.house.publicKey, blockhash, lastValidBlockHeight });
    if (this.CFG.priorityFee > 0) {
      tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000 }));
      tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.CFG.priorityFee }));
    }
    tx.add(SystemProgram.transfer({ fromPubkey: this.house.publicKey, toPubkey: new PublicKey(to), lamports }));
    tx.sign(this.house);
    return { signature: bs58.encode(tx.signature), raw: tx.serialize(), lastValid: lastValidBlockHeight };
  }
  // send a signed transaction. Whatever happens here, the caller never re-signs a transfer until the chain shows the
  // old signature can no longer land (its blockhash expired): a failed send may still have reached the network.
  async broadcast(raw) {
    await this.conn.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 10 });
  }
  // [{ status: 'processed'|'confirmed'|'finalized', err } | null], searching the whole history
  async statuses(signatures) {
    const out = [];
    for (let i = 0; i < signatures.length; i += 200) {
      const r = await this.conn.getSignatureStatuses(signatures.slice(i, i + 200), { searchTransactionHistory: true });
      for (const s of r.value) out.push(s ? { status: s.confirmationStatus, err: s.err, slot: s.slot } : null);
    }
    return out;
  }
  // the same, with the slot the answering node had reached when it looked
  async statusesAt(signatures) {
    const value = [];
    let contextSlot = Infinity;
    for (let i = 0; i < signatures.length; i += 200) {
      const r = await this.conn.getSignatureStatuses(signatures.slice(i, i + 200), { searchTransactionHistory: true });
      contextSlot = Math.min(contextSlot, r.context.slot);
      for (const s of r.value) value.push(s ? { status: s.confirmationStatus, err: s.err, slot: s.slot } : null);
    }
    return { contextSlot, value };
  }
  // the finalized chain's tip: its slot and block height, from one answer
  async finalizedInfo() { const e = await this.conn.getEpochInfo('finalized'); return { slot: e.absoluteSlot, height: e.blockHeight }; }
  blockHeight(commitment = 'finalized') { return this.conn.getBlockHeight(commitment); }
  // signatures touching the hot wallet newer than `until`, oldest first
  // the hot wallet's transactions after `until` (and before `before`, if given), oldest first. One look reads at most
  // pages × limit of the newest; complete: false says older ones are left (the caller reads them later as a gap)
  async signaturesSince(until, commitment = 'confirmed', { before, pages = 20, limit = 1000 } = {}) {
    const all = [];
    let complete = false;
    for (let page = 0; page < pages; page++) {
      const r = await this.conn.getSignaturesForAddress(this.house.publicKey, { until: until || undefined, before: before || undefined, limit }, commitment);
      all.push(...r);
      if (r.length < limit) { complete = true; break; }
      before = r[r.length - 1].signature;
    }
    return { sigs: all.reverse(), complete };
  }
  async health() {
    await Promise.race([this.conn.getBlockHeight('confirmed'), new Promise((_, rej) => setTimeout(() => rej(new Error('rpc timeout')), 3000))]);
    return true;
  }
}

// The genesis hash of each public cluster. NETWORK decides which real-money checks apply (mainnet-beta refuses dev
// endpoints, a made-up house key, plain http and more), so a server whose RPC_URL is a mainnet node must say so.
export const GENESIS = { 'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' };
// asks the RPC node which cluster it is on: { error } if that contradicts NETWORK, { warning } if it can't tell
export async function checkNetwork(CFG, fetchImpl = fetch) {
  let hash;
  // With the dev endpoints on (a free faucet), not knowing is refused too (security round 457): an RPC node that
  // wouldn't say which network it is on (a blocked method, a timeout at start) left a server with NETWORK=devnet and
  // DEV_ENDPOINTS=1 running on whatever node RPC_URL named, a mainnet one included, where faucet SOL could be withdrawn
  const unknown = (why) => (CFG.devEndpoints && !CFG.mock && CFG.network !== 'mainnet-beta'
    ? { error: `${why}, and DEV_ENDPOINTS is on: its faucet must never run on a mainnet node, so the server only starts once the RPC node says it isn't one` }
    : { warning: why });
  try {
    const r = await fetchImpl(CFG.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }), signal: AbortSignal.timeout(5000) });
    hash = (await r.json()).result;
  } catch (e) { return unknown(`couldn't ask the RPC node which network it is on (${e.message || e})`); }
  if (typeof hash !== 'string') return unknown('the RPC node didn\'t say which network it is on');
  const actual = Object.keys(GENESIS).find((k) => GENESIS[k] === hash);
  if (actual === CFG.network) return {};
  if (actual === 'mainnet-beta') return { error: `RPC_URL is a mainnet node but NETWORK is ${CFG.network}: set NETWORK=mainnet-beta, so the checks real SOL needs apply` };
  if (CFG.network === 'mainnet-beta') return { error: `NETWORK is mainnet-beta but RPC_URL is ${actual ? 'a ' + actual : 'not a mainnet'} node` };
  if (actual && CFG.network !== 'localnet') return { error: `NETWORK is ${CFG.network} but RPC_URL is a ${actual} node` };
  if (actual) return {};
  return CFG.network === 'localnet' ? {} : { warning: `RPC_URL isn't a public ${CFG.network} node (an unknown genesis hash)` };
}

// no network: unlimited reserves, deposits off (use /api/dev/faucet), withdrawals land at once
export class MockChain {
  constructor(CFG, house) { this.CFG = CFG; this.house = house; this.address = house.publicKey.toBase58(); }
  async balance() { return this.CFG.mockReserve; }
  async reserves() { return { at: Date.now(), hot: this.CFG.mockReserve, cold: [], total: this.CFG.mockReserve }; }
  invalidate() {}
  async depositMessage() { throw Object.assign(new Error('Deposits are disabled in mock mode. Use /api/dev/faucet.'), { status: 400 }); }
  async readTransfers() { throw Object.assign(new Error('Deposits are disabled in mock mode'), { status: 400 }); }
  async latestBlockhash() { return { blockhash: 'mock', lastValidBlockHeight: 0 }; }
  signTransfer() { return { signature: 'mock' + crypto.randomBytes(30).toString('hex'), raw: null, lastValid: 0 }; }
  async broadcast() {}
  async statuses(sigs) { return sigs.map(() => ({ status: 'finalized', err: null })); }
  async statusesAt(sigs) { return { contextSlot: 0, value: await this.statuses(sigs) }; }
  async finalizedInfo() { return { slot: 0, height: 0 }; }
  async blockHeight() { return 0; }
  async signaturesSince() { return { sigs: [], complete: true }; }
  async health() { return true; }
}
