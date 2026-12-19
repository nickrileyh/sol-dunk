// Solana access. RpcChain talks to a real cluster (mainnet, devnet, a local validator); MockChain is the no-network
// stand-in for development (MOCK_CHAIN=1), where /api/dev/faucet credits test SOL.
//
// House transfers are signed and their signature recorded before they are broadcast (see payments.mjs), so this
// module splits "sign" from "broadcast".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import bs58 from 'bs58';
import { Connection, PublicKey, Keypair, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram } from '@solana/web3.js';

const SYSTEM = SystemProgram.programId.toBase58();
// the two token programs (SPL Token and Token-2022): USDC and every other token live in accounts one of them owns
export const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
// lamports the hot wallet keeps back when deciding whether it can pay: its rent-exempt minimum (890,880) plus fees.
// A transfer that would leave the account below the rent minimum fails on chain.
export const TX_FEE_MARGIN = 1_000_000;

// the compute-unit price for a house transfer. With PRIORITY_FEE_MAX_MICROLAMPORTS set it follows the network: the
// 75th percentile of what recent blocks paid to write the hot wallet, never below PRIORITY_FEE_MICROLAMPORTS, doubled
// for each earlier send of this transfer that expired before it landed, and never above the max, so a busy network
// can't leave a withdrawal stuck. Without a max it is the fixed PRIORITY_FEE_MICROLAMPORTS, as before.
export function feeFor(recent, attempts, CFG) {
  const min = CFG.priorityFee || 0, max = CFG.priorityFeeMax || 0;
  if (!(max > 0)) return min;
  const xs = (recent || []).filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const p75 = xs.length ? xs[Math.floor(0.75 * (xs.length - 1))] : 0;
  const bumped = Math.max(min, p75) * 2 ** Math.min(Math.max(0, attempts | 0), 10);
  return Math.min(max, Math.round(bumped));
}

// compute units one SetAuthority takes, with room to spare (measured: under 3,000 on the SPL Token program), and
// what a transaction handing `n` token accounts to the cold wallet costs at compute-unit price `price`
export const TOKEN_OWNER_CU = 6_000;
export const tokenOwnersFee = (n, price) => 5000 + (price > 0 ? Math.ceil(price * TOKEN_OWNER_CU * n / 1e6) : 0);
// a Token-2022 account whose owner can't be changed (ImmutableOwner, extension 7: every Token-2022 associated token
// account has it). Its tokens can only be moved by a transfer, so an evacuation leaves it for the operator
function fixedOwner(d) {
  if (d.length <= 166) return false;
  for (let i = 166; i + 4 <= d.length;) {
    const type = d.readUInt16LE(i), len = d.readUInt16LE(i + 2);
    if (type === 7) return true;
    if (type === 0 && len === 0) break;
    i += 4 + len;
  }
  return false;
}

export function validAddress(a) {
  try { return typeof a === 'string' && a.length >= 32 && a.length <= 44 && PublicKey.isOnCurve(new PublicKey(a).toBytes()); } catch { return false; }
}

// the hot wallet: from HOUSE_SECRET (base58 or a JSON byte array) or HOUSE_KEY_FILE. Off mainnet a key is made and
// kept in DATA_DIR/house-<network>.json if neither is set; on mainnet the config check refuses to start without one.
export function loadHouseKey(CFG, log) {
  // An error here must never quote the key: JSON.parse's message shows the start of what it was given, and a start-up
  // error goes to the logs (and anywhere they're shipped). So any failure becomes a message that names only the source.
  const parse = (s, from) => {
    let kp = null;
    try { s = String(s).trim(); kp = Keypair.fromSecretKey(s.startsWith('[') ? Uint8Array.from(JSON.parse(s)) : bs58.decode(s)); } catch { kp = null; }
    if (!kp) throw new Error(`${from} doesn't hold a valid Solana secret key (a JSON array of 64 numbers as solana-keygen and scripts/keygen.mjs write it, or base58). What it holds isn't shown here.`);
    return kp;
  };
  const read = (file, from) => {
    try { return fs.readFileSync(file, 'utf8'); }
    catch (e) {
      const uid = typeof process.getuid === 'function' ? process.getuid() : '?';
      throw new Error(`${from} ${file} can't be read (${e.code || 'error'}) by the server, which runs as uid ${uid}. With the bundled Docker setup the server runs as uid 1000: on the host, run \`chown 1000 deploy/secrets/house.json && chmod 600 deploy/secrets/house.json\`.`);
    }
  };
  // both set could be two different keys, and HOUSE_SECRET would quietly win: an old key left in .env after the file
  // got a new one would keep signing (security round 269). The bundled docker-compose sets HOUSE_KEY_FILE itself
  if (CFG.houseSecret && CFG.houseKeyFile) throw new Error('HOUSE_SECRET and HOUSE_KEY_FILE are both set, and they may hold different keys. Keep only one (with the bundled docker-compose, take HOUSE_SECRET out of .env)');
  if (CFG.houseSecret) return parse(CFG.houseSecret, 'HOUSE_SECRET'); // on mainnet the config check warns about it
  if (CFG.houseKeyFile) {
    const kp = parse(read(CFG.houseKeyFile, 'HOUSE_KEY_FILE'), 'HOUSE_KEY_FILE ' + CFG.houseKeyFile);
    const mode = (() => { try { return fs.statSync(CFG.houseKeyFile).mode & 0o777; } catch { return 0; } })();
    if (CFG.mainnet && (mode & 0o077)) log.alert('house-key-mode', `HOUSE_KEY_FILE ${CFG.houseKeyFile} can be read by other users on this machine (mode ${mode.toString(8)}). Make it readable by the server's user alone: chmod 600.`, { level: 'warn' });
    return kp;
  }
  if (CFG.mainnet) throw new Error('No house key on mainnet');
  const f = path.join(CFG.dataDir, `house-${CFG.network}.json`);
  if (fs.existsSync(f)) return parse(read(f, 'The house key file'), 'The house key file ' + f);
  fs.mkdirSync(CFG.dataDir, { recursive: true });
  const kp = Keypair.generate();
  fs.writeFileSync(f, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600, flag: 'wx' }); // new or not at all (round 443)
  log.info('made a new house wallet for ' + CFG.network, { address: kp.publicKey.toBase58(), file: f });
  return kp;
}


// Is this error the provider not answering (down, overloaded, timed out, behind), rather than the cluster's answer?
// Only these move a call to the next provider: a real answer, such as a failed simulation, is the same anywhere.
const NO_ANSWER = /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|other side closed|aborted|timed? ?out|\b(?:429|50[0-4]) [A-Z]|-32005|Node is behind|unhealthy/i;
export function noAnswer(e) {
  if (!e) return false;
  if (e.name === 'TypeError' || e.name === 'AbortError' || e.name === 'TimeoutError') return true;
  return NO_ANSWER.test(String(e.message || e)) || (e.cause ? noAnswer(e.cause) : false);
}
// a provider named by its host alone: the path or query of an RPC address often holds an API key
export function rpcHost(u) { try { return new URL(u).host; } catch { return 'an RPC provider'; } }

// Which cluster an RPC provider serves, from its genesis hash. An RPC_URL copied from the wrong .env (provider URLs for
// mainnet and devnet differ by a word) would put a test server's free test SOL against a hot wallet on mainnet, where
// withdrawals pay real SOL, or a real-money server on a cluster whose SOL is free. Every provider is checked before
// its first use, and one on the wrong cluster is never used.
export const GENESIS = {
  'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
};
// with the dev endpoints on (a free faucet) off mainnet, a provider that won't say which cluster it serves isn't trusted
export const unnamedRefused = (CFG) => !!(CFG.devEndpoints && !CFG.mock && CFG.network !== 'mainnet-beta');
// null when a provider with this genesis hash (null: it wouldn't say) fits NETWORK; otherwise the cluster it is on
// (strict: the dev endpoints are on, so a provider that won't name its cluster isn't used either: it could be mainnet)
export function networkMismatch(network, genesis, strict = false) {
  if (strict && !genesis && network !== 'mainnet-beta') return 'a cluster it won\'t name';
  const on = Object.keys(GENESIS).find((k) => GENESIS[k] === genesis) || (genesis ? 'a private or local cluster' : 'a cluster it won\'t name');
  if (network === 'mainnet-beta') return genesis === GENESIS['mainnet-beta'] ? null : on;
  if (genesis === GENESIS['mainnet-beta']) return 'mainnet-beta'; // never test or develop against real SOL
  if (GENESIS[network] && GENESIS[on] && on !== network) return on;
  return null; // devnet, testnet or localnet on a cluster of its own (solana-test-validator, the tests' LiteSVM)
}

// RPC_URL with RPC_URL_BACKUP behind it: each call goes to the provider in use and, if that one doesn't answer (see
// noAnswer), to the next. After moving off RPC_URL the server tries it again every RPC_RETRY_PRIMARY_MS. Every call
// is a read, or a send of a transaction already signed: sending one again through another provider can't pay twice,
// since the signature is the same and the cluster takes it once. A call that takes over RPC_TIMEOUT_MS counts as no
// answer. Payments only call a transfer expired when the node that reports its status has reached the finalized slot
// it checks against (payments.mjs), so a backup that lags behind can't make a withdrawal be paid again.
export class RpcFailover {
  constructor(CFG, log, make = (url, opts) => new Connection(url, opts)) {
    this.CFG = CFG; this.log = log;
    this.urls = [CFG.rpc, ...(CFG.rpcBackup || [])];
    const timeout = CFG.rpcTimeoutMs || 15_000;
    const opts = {
      commitment: 'confirmed',
      // with a backup, a provider that is rate-limiting us is skipped rather than retried for seconds
      disableRetryOnRateLimit: this.urls.length > 1,
      fetch: (u, o) => fetch(u, { ...o, signal: AbortSignal.timeout(timeout) }),
    };
    this.conns = this.urls.map((u) => make(u, opts));
    this.cur = 0; this.since = 0;
    this.net = this.urls.map(() => null); // 'ok' once its cluster is checked and fits NETWORK, or the cluster it's wrongly on
  }
  // the provider's cluster, checked once before its first use; throws (wrongNetwork) for one on the wrong cluster
  async checkNet(i) {
    if (this.net[i] === 'ok') return;
    if (!this.net[i]) {
      let g = null;
      const c = this.conns[i];
      if (typeof c.getGenesisHash === 'function') try { g = await c.getGenesisHash(); } catch (e) { if (noAnswer(e)) throw e; } // no such method: unnamed
      const on = networkMismatch(this.CFG.network, g, unnamedRefused(this.CFG));
      this.net[i] = on || 'ok';
      if (!on) return;
    }
    const which = i === 0 ? 'RPC_URL' : 'RPC_URL_BACKUP', host = rpcHost(this.urls[i]);
    this.log.alert('rpc-wrong-network-' + i, `${which} (${host}) serves ${this.net[i]}, but NETWORK is ${this.CFG.network}. The server won't use it: no deposit is credited and no withdrawal is sent through it. Fix ${which} and restart.`, { level: 'error', everyMs: 60 * 60 * 1000 });
    throw Object.assign(new Error(`${which} (${host}) serves ${this.net[i]}, not ${this.CFG.network}`), { wrongNetwork: true });
  }
  // at start-up: every provider that answers is checked now (one that doesn't is checked before its first use)
  async checkAll(ms = 8000) {
    const wrong = [];
    await Promise.race([
      Promise.all(this.urls.map((_, i) => this.checkNet(i).catch((e) => { if (e.wrongNetwork) wrong.push(e.message); }))),
      new Promise((r) => setTimeout(r, ms).unref()),
    ]);
    return wrong;
  }
  order() {
    const n = this.conns.length, start = this.cur;
    const retry = start !== 0 && Date.now() - this.since >= (this.CFG.rpcRetryPrimaryMs || 60_000);
    const first = retry ? 0 : start;
    const out = [first];
    for (let k = 0; k < n; k++) { const i = (start + k) % n; if (!out.includes(i)) out.push(i); }
    if (!out.includes(0)) out.push(0);
    return { out, retry };
  }
  async call(name, args, at = null) {
    if (this.conns.length === 1) {
      try { await this.checkNet(0); if (at) at.i = 0; return await this.conns[0][name](...args); } catch (e) {
        // RPC_URL alone and it isn't answering: the operator hears it as with backups (before, only a server with
        // backups raised rpc-down), and the request that waited on it tells the player the network isn't answering
        if (!e || e.wrongNetwork || !noAnswer(e)) throw e;
        this.log.warn('rpc: no answer', { provider: rpcHost(this.urls[0]), call: name, err: String(e && e.message || e).slice(0, 200) });
        throw this.down(e);
      }
    }
    const { out, retry } = this.order();
    let last;
    for (const i of out) {
      try {
        await this.checkNet(i);
        const r = await this.conns[i][name](...args);
        this.use(i);
        if (at) at.i = i;
        return r;
      } catch (e) {
        if (e.wrongNetwork) { last = e; continue; } // never used: try the next
        if (!noAnswer(e)) { this.use(i); throw e; }
        last = e;
        if (i === 0 && retry) this.since = Date.now(); // RPC_URL is still down: wait another RPC_RETRY_PRIMARY_MS
        this.log.warn('rpc: no answer', { provider: rpcHost(this.urls[i]), call: name, err: String(e && e.message || e).slice(0, 200) });
      }
    }
    if (last && !last.wrongNetwork) throw this.down(last);
    throw last;
  }
  // no provider answered: the operator hears it, and the error is marked (rpcDown) so a request that waited on it
  // answers 503 "the Solana network isn't answering" (server.mjs wrap), not "Server error" logged as the server's fault
  down(e) {
    this.log.alert('rpc-down', `No RPC provider is answering (${this.urls.map(rpcHost).join(', ')}). Deposits and withdrawals wait until one does.`, { level: 'error', everyMs: 15 * 60 * 1000 });
    if (e && typeof e === 'object') { try { e.rpcDown = true; } catch { return Object.assign(new Error(String(e.message || e)), { rpcDown: true }); } return e; }
    return Object.assign(new Error(String(e)), { rpcDown: true });
  }
  // the same call asked of every provider but `not`, in order, until one answers: a second, independent opinion.
  // Returns { r, i } from the first that answers, or null when none of the others does (or there are none)
  async ask(name, args, not) { return this.askWith((c) => c[name](...args), not, name); }
  // the same with any reads of one provider (fn gets its connection), so they all come from the same node
  async askWith(fn, not, what = 'reads') {
    // a second opinion from another company first: an address on the same host as the one that answered (another API
    // key with the same provider) would only repeat what that provider said. Asked last, for a server set up with no
    // other (the settings check warns about that) (security round 146)
    const host = (i) => { try { return new URL(this.urls[i]).hostname.toLowerCase(); } catch { return String(i); } };
    const order = [...this.conns.keys()].filter((i) => i !== not);
    const own = not == null ? null : host(not);
    order.sort((a, b) => (host(a) === own) - (host(b) === own));
    for (const i of order) {
      try { await this.checkNet(i); return { r: await fn(this.conns[i]), i }; }
      catch (e) { if (!e.wrongNetwork && !noAnswer(e)) throw e; this.log.warn('rpc: no answer to a second opinion', { provider: rpcHost(this.urls[i]), call: what, err: String(e && e.message || e).slice(0, 200) }); }
    }
    return null;
  }
  use(i) {
    if (i === this.cur) return;
    const from = rpcHost(this.urls[this.cur]), to = rpcHost(this.urls[i]);
    this.cur = i;
    if (i === 0) {
      this.log.alert('rpc-primary-back', `RPC_URL (${to}) is answering again; the server is back on it.`, { level: 'info', everyMs: 0 });
    } else {
      this.since = Date.now();
      this.log.alert('rpc-failover', `${from} stopped answering; the server switched to ${to} (RPC_URL_BACKUP). It tries RPC_URL again every ${Math.round((this.CFG.rpcRetryPrimaryMs || 60_000) / 1000)} s.`, { everyMs: 15 * 60 * 1000 });
    }
  }
  // which provider calls go to now (its host only)
  get provider() { return rpcHost(this.urls[this.cur]); }
  // a stand-in for a web3 Connection whose methods go through call()
  proxy() {
    return new Proxy({}, { get: (_, name) => (name === 'then' ? undefined : (...args) => this.call(name, args)) });
  }
}

// what a deposit's crediting depends on, as one line two providers' answers can be compared by (a landed transaction's
// slot is fixed, so it is compared too)
export function txDigest(tr) {
  if (!tr || !tr.found) return 'not found';
  const t = (tr.transfers || []).map((x) => `${x.from}>${x.to}:${x.lamports}${x.seed ? 's' : ''}${x.inner ? 'i' : ''}`).sort().join(',');
  const k = (tr.tokens || []).map((x) => `${x.account}/${x.mint}/${x.owner}:${x.delta}`).sort().join(',');
  // who signed is part of it: the hot wallet among the signers makes the server treat it as one of its own sends
  // (security round 145)
  const g = (tr.signers || []).length > 1 ? ` (signed by ${tr.signers.join(', ')})` : '';
  return `slot ${tr.slot}, ${tr.failed ? 'failed' : 'ok'}, paid by ${tr.payer}${g}, transfers [${t}], tokens [${k}], hot wallet ${tr.houseDelta >= 0 ? '+' : ''}${tr.houseDelta}`;
}

export class RpcChain {
  constructor(CFG, house, log) {
    this.CFG = CFG; this.house = house; this.log = log;
    this.address = house.publicKey.toBase58();
    this.rpc = new RpcFailover(CFG, log);
    this.conn = this.rpc.proxy();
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
    // reserveList: the pinned reserve addresses, set by the server (lib/cold.mjs)
    const addrs = (this.reserveList || this.CFG.reserveAddresses).filter((a) => a !== this.address);
    // slot: the lowest slot any of these balances was read at. A withdrawal that landed after it may not show in them,
    // so db owed(slot) still counts it.
    const all = [this.address, ...addrs];
    const not = this.rpc.cur;
    const rs = await Promise.all(all.map((a) => this.conn.getBalanceAndContext(new PublicKey(a), 'confirmed')));
    let vals = rs.map((r) => r.value), slot = Math.min(...rs.map((r) => r.context.slot));
    // The bankroll sets the largest bet and the cover check, and one provider's word for it isn't enough: one that is
    // hacked or lies could say the hot and cold wallets hold 500 times what they do, and the server would take bets the
    // house can never pay (launch prep round 79). With RPC_URL_BACKUP set, every balance is read from a second
    // provider too and the lower of the two counts: a deposit one of them hasn't seen yet only lowers the largest bet
    // for a moment. When no other provider answers, a balance counts at most what both last agreed on, so a lie can't
    // raise it while the backup is down.
    if (this.rpc.conns.length > 1 && this.CFG.reserveCrossCheck !== 0) {
      const got = await this.rpc.askWith((c) => Promise.all(all.map((a) => c.getBalanceAndContext(new PublicKey(a), 'confirmed'))), not, 'second look at the bankroll');
      // what both last agreed on is kept in the database too (security round 361): kept only in memory, a restart (a
      // deploy, a crash, the stuck-server watchdog) while the backup was down left nothing to cap with, and a provider
      // that lied raised the bankroll 500 times and the largest bets with it
      if (!this.agreed) {
        this.agreed = new Map();
        if (this.agreedStore) { try { for (const [k, v] of Object.entries((await this.agreedStore.load()) || {})) if (Number.isFinite(v)) this.agreed.set(k, v); } catch (e) { this.log.error('could not read the bankroll both RPC providers last agreed on', { err: e }); } }
      }
      if (got) {
        const a = rpcHost(this.rpc.urls[not]), b = rpcHost(this.rpc.urls[got.i]);
        const high = [];
        vals = vals.map((v, i) => {
          const w = got.r[i].value, low = Math.min(v, w);
          // a provider a little behind differs by a deposit or two; one that lies is far out
          if (v - w > Math.max(this.CFG.reserveGapLamports ?? 1e9, w * 0.05)) high.push(`${all[i]}: ${(v / 1e9).toFixed(3)} SOL from ${a}, ${(w / 1e9).toFixed(3)} from ${b}`);
          this.agreed.set(all[i], low);
          return low;
        });
        slot = Math.min(slot, ...got.r.map((r) => r.context.slot));
        if (this.agreedStore) { const o = Object.fromEntries(this.agreed); if (JSON.stringify(o) !== this.agreedSaved) { this.agreedSaved = JSON.stringify(o); this.agreedStore.save(o).catch((e) => { this.agreedSaved = null; this.log.error('could not save the bankroll both RPC providers agreed on', { err: e }); }); } }
        if (high.length) this.log.alert('rpc-reserves-disagree', `Two RPC providers give the house's balances very differently (${high.join('; ')}). The lower is counted, so bets stay within what the house really holds, but one of them is wrong, out of date or has been tampered with: check the balances on a block explorer, and take a provider that lies out of RPC_URL / RPC_URL_BACKUP.`, { level: 'error', everyMs: 60 * 60_000 });
      } else {
        // a balance both never agreed on (a first start, or a reserve address added, while the backup is down) counts
        // nothing until one answers: taking the one provider's word for it is what the second look is there to stop
        vals = vals.map((v, i) => (this.agreed.has(all[i]) ? Math.min(v, this.agreed.get(all[i])) : 0));
        this.log.alert('rpc-second-look', `No second RPC provider answered for the house's balances, so they count at most what both last agreed on. Bets may be capped lower until one answers.`, { level: 'warn', everyMs: 60 * 60 * 1000 });
      }
    }
    const hot = vals[0], cold = addrs.map((address, i) => ({ address, lamports: vals[i + 1] }));
    this.cache = { at: Date.now(), slot, hot, cold, total: hot + cold.reduce((a, c) => a + c.lamports, 0) };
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
  //
  // A deposit is credited on what the RPC provider says the chain holds, and the server can't check that alone: a
  // provider that is hacked, or a man in the middle of a plain-http RPC_URL, could describe a transfer of any size that
  // never happened, and the house would pay it out. So when the hot wallet gains DEPOSIT_CROSSCHECK_LAMPORTS or more
  // (from anyone but itself) and there's another provider (RPC_URL_BACKUP), that provider is asked for the same
  // transaction too, and it counts only when both describe it the same way. Until the other sees it, or when none of
  // the others answers, it isn't found yet (read again later: the deposit watcher and the player's confirm both
  // retry); when they disagree, the operator hears it at once and it is never credited on one provider's word
  // (launch prep round 76).
  async readTransfers(signature, commitment) {
    const opts = { commitment, maxSupportedTransactionVersion: 0 }, at = {};
    const out = this.decodeTx(await this.rpc.call('getTransaction', [signature, opts], at));
    const min = this.CFG.depositCrossCheck;
    if (!(min > 0) || this.rpc.conns.length < 2) return out;
    // not found: read again later anyway, but a provider that hides a real deposit for good would leave the player's SOL
    // uncredited with nobody told. When another provider has had it for a while, the operator hears (launch prep round 81)
    if (!out.found) { await this.hiddenLook(signature, opts, at.i); return out; }
    if (!this.crossCheckWanted(out, min)) return out;
    const other = await this.rpc.ask('getTransaction', [signature, opts], at.i);
    if (!other) { this.log.warn('deposit: no other RPC provider answered to confirm it; read again later', { signature }); return { found: false, unconfirmed: true }; }
    const two = this.decodeTx(other.r);
    if (!two.found) return { found: false, unconfirmed: true }; // the other hasn't seen it yet (it lags, or it never happened)
    const a = txDigest(out), b = txDigest(two);
    if (a === b) return out;
    const hosts = [rpcHost(this.rpc.urls[at.i]), rpcHost(this.rpc.urls[other.i])];
    this.log.alert('rpc-disagree-' + signature, `Two RPC providers describe transaction ${signature} differently (${hosts[0]} and ${hosts[1]}): ${a} against ${b}. Nothing in it is credited until they agree. One of them is wrong, out of date or has been tampered with: look the transaction up in a block explorer, and if a provider lied, take it out of RPC_URL / RPC_URL_BACKUP and pause deposits (npm run admin -- pause deposits).`, { level: 'error', everyMs: 60 * 60_000 });
    return { found: false, disagree: true };
  }
  // worth a second opinion: SOL into the hot wallet past the line, from anyone but the hot wallet itself (its own sends
  // are checked against its own records instead). Who signed doesn't decide it: the signer list comes from the same
  // provider, so one that lies could name the hot wallet as a co-signer of a made-up deposit and skip the check, and
  // the deposit was credited on its word alone (security round 145)
  //
  // A failed one too: a failed transaction moved nothing, so the deposit watcher reads it once and moves on, and the
  // player's confirm is told nothing was sent. A provider that called a real deposit failed would have the player's SOL
  // in the hot wallet, never credited and never looked at again, with nobody told. So "failed" needs a second
  // provider's word too, like a deposit; when they disagree the operator hears it (launch prep round 81)
  crossCheckWanted(tr, min) {
    if (tr.failed) return true;
    const h = this.address;
    const inT = tr.transfers.filter((x) => x.to === h && x.from !== h).reduce((s, x) => s + x.lamports, 0);
    return inT >= min || tr.houseDelta >= min || (tr.tokens || []).some((x) => x.owner === h && BigInt(x.delta) > 0n);
  }
  // a provider says it has never seen a transaction: ask another. One that has had it for HIDDEN_ALERT_MS (from its block
  // time) means the first is far behind, or hiding it: nothing is credited on the other's word alone, but the operator
  // hears which provider, and the deposit waits until both see it (or that provider is taken out)
  async hiddenLook(signature, opts, skip) {
    const wait = this.CFG.hiddenAlertMs ?? 120_000;
    if (!(wait > 0)) return;
    const other = await this.rpc.ask('getTransaction', [signature, opts], skip).catch(() => null);
    if (!other || !other.r) return;
    const t = other.r.blockTime;
    if (t == null || Date.now() - t * 1000 < wait) return; // just landed: the first provider is likely a moment behind
    // only a transaction that names the hot wallet can be a deposit. Anyone signed in can send any transaction id to
    // the confirm, and a provider that keeps a shorter history than another has none of the old ones: each was an alert
    // of its own saying that provider was hiding transactions, so a player could flood the operator with alerts naming an
    // honest provider and bury a real hidden deposit (security round 152). Those make no alert now. Of the rest, the
    // first HIDDEN_ALERTS_EACH in an hour from one provider alert one by one; past that, one alert an hour counts them
    if (!this.namesHouse(other.r)) return;
    const hosts = [rpcHost(this.rpc.urls[skip]), rpcHost(this.rpc.urls[other.i])];
    const now = Date.now(), all = this.hiddenSeen || (this.hiddenSeen = new Map());
    let w = all.get(hosts[0]);
    if (!w || now - w.from > 60 * 60_000) { w = { from: now, sigs: new Set() }; all.set(hosts[0], w); }
    const fresh = !w.sigs.has(signature);
    if (fresh && w.sigs.size < 5000) w.sigs.add(signature);
    const what = `If it's a deposit, it isn't credited until both see it, so the player is waiting. One provider is far behind or hiding transactions: look it up in a block explorer, and if ${hosts[0]} is wrong, take it out of RPC_URL / RPC_URL_BACKUP.`;
    if (w.sigs.size <= 3 && w.sigs.has(signature)) {
      this.log.alert('rpc-hidden-' + signature, `${hosts[0]} says it has never seen transaction ${signature}, but ${hosts[1]} has had it since ${new Date(t * 1000).toISOString()}. ${what}`, { level: 'error', everyMs: 60 * 60_000 });
    } else if (fresh) {
      this.log.alert('rpc-hidden-many-' + hosts[0], `${hosts[0]} says it has never seen ${w.sigs.size} of the hot wallet's transactions in the last hour that ${hosts[1]} has (latest ${signature}, since ${new Date(t * 1000).toISOString()}). ${what}`, { level: 'error', everyMs: 60 * 60_000 });
    }
  }
  // the hot wallet is among the transaction's accounts (lookup tables included)
  namesHouse(tx) {
    try {
      const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta ? tx.meta.loadedAddresses : undefined });
      for (let i = 0; i < keys.length; i++) { const k = keys.get(i); if (k && k.toBase58() === this.address) return true; }
    } catch { return true; } // can't tell: say so rather than miss a real one
    return false;
  }
  decodeTx(tx) {
    if (!tx) return { found: false };
    const msg = tx.transaction.message;
    let keys = null;
    try { keys = msg.getAccountKeys({ accountKeysFromLookups: tx.meta ? tx.meta.loadedAddresses : undefined }); } catch { keys = null; }
    // who paid the fee: the first signer. The hot wallet pays for every transfer the server sends, and only those.
    const payer = keys && keys.get(0) ? keys.get(0).toBase58() : null;
    // every key that signed it: the hot wallet can sign without paying the fee (a co-signed transaction), and one it
    // signed has to be one of the server's own, whoever paid
    const signers = [];
    const nSig = msg.header ? msg.header.numRequiredSignatures : 1;
    if (keys) for (let i = 0; i < nSig; i++) { const k = keys.get(i); if (k) signers.push(k.toBase58()); }
    const programs = keys ? [...new Set(msg.compiledInstructions.map((ix) => keys.get(ix.programIdIndex)).filter(Boolean).map((k) => k.toBase58()))] : [];
    if (!tx.meta || tx.meta.err || !keys) return { found: true, failed: true, slot: tx.slot, payer, signers, programs, transfers: [], tokens: [], houseDelta: 0 };
    // token balances it changed (USDC and the like): who owned each account, and by how much it went up or down
    const tb = new Map();
    const tok = (list, k) => { for (const b of list || []) {
      const acct = keys.get(b.accountIndex);
      if (!acct || !b.uiTokenAmount) continue;
      const e = tb.get(b.accountIndex) || { account: acct.toBase58(), mint: b.mint, owner: b.owner || null, program: b.programId || null, decimals: b.uiTokenAmount.decimals, pre: 0n, post: 0n };
      try { e[k] = BigInt(b.uiTokenAmount.amount); } catch { continue; }
      tb.set(b.accountIndex, e);
    } };
    tok(tx.meta.preTokenBalances, 'pre'); tok(tx.meta.postTokenBalances, 'post');
    const tokens = [...tb.values()].filter((e) => e.post !== e.pre).map(({ pre, post, ...e }) => ({ ...e, delta: String(post - pre) }));
    // SOL moved by the System program: at the top level, and inside another program (a smart wallet, a multisig vault, an
    // app that sends in a bundle: those reach the System program through a cross-program call, listed under the
    // transaction's inner instructions). Transfer debits an account that signed; TransferWithSeed debits an account
    // derived from a base key, and the base is who signed, so the SOL is the base's.
    const transfers = [];
    const sys = (programIndex, accts, data, inner) => {
      const program = keys.get(programIndex);
      if (!program || program.toBase58() !== SYSTEM || data.length < 12) return;
      const kind = data.readUInt32LE(0);
      let from, to;
      if (kind === 2 && data.length === 12) { from = keys.get(accts[0]); to = keys.get(accts[1]); }
      else if (kind === 11 && data.length >= 20) { from = keys.get(accts[1]); to = keys.get(accts[2]); } // [funded, base, to]
      else return;
      if (!from || !to) return;
      const lamports = Number(data.readBigUInt64LE(4));
      if (!Number.isSafeInteger(lamports) || lamports <= 0) return;
      transfers.push({ from: from.toBase58(), to: to.toBase58(), lamports, ...(kind === 11 ? { seed: true } : {}), ...(inner ? { inner: true } : {}) });
    };
    for (const ix of msg.compiledInstructions) sys(ix.programIdIndex, ix.accountKeyIndexes, Buffer.from(ix.data), false);
    for (const g of tx.meta.innerInstructions || []) for (const ix of g.instructions || []) {
      let data;
      try { data = Buffer.from(typeof ix.data === 'string' ? bs58.decode(ix.data) : ix.data); } catch { continue; }
      sys(ix.programIdIndex, ix.accounts || ix.accountKeyIndexes || [], data, true);
    }
    // how much the hot wallet's balance went up or down: SOL can also reach it with no transfer at all (an account closed
    // into it, a program paying out of an account it owns), and the watcher sets that aside rather than miss it
    let houseDelta = 0;
    if (this.house && tx.meta.preBalances && tx.meta.postBalances) {
      const h = this.house.publicKey.toBase58();
      for (let i = 0; i < keys.length; i++) {
        const k = keys.get(i);
        if (k && k.toBase58() === h) { houseDelta = Number(tx.meta.postBalances[i]) - Number(tx.meta.preBalances[i]); break; }
      }
    }
    return { found: true, failed: false, slot: tx.slot, blockTime: tx.blockTime, payer, signers, programs, transfers, tokens, houseDelta };
  }
  // the hot wallet's token accounts, under both token programs: [{ account, mint, amount (a string), program }]
  async tokenAccounts() {
    const out = [];
    for (const program of TOKEN_PROGRAMS) {
      const r = await this.conn.getTokenAccountsByOwner(this.house.publicKey, { programId: new PublicKey(program) }, 'confirmed');
      for (const x of r.value) {
        const d = Buffer.from(x.account.data);
        if (d.length < 72) continue;
        out.push({ account: x.pubkey.toBase58(), mint: new PublicKey(d.subarray(0, 32)).toBase58(), amount: d.readBigUInt64LE(64).toString(), program, state: d[108], fixedOwner: fixedOwner(d) });
      }
    }
    return out;
  }
  // hand token accounts the hot wallet owns to `owner` (SetAuthority, account owner), signed but not sent. For an
  // evacuation: tokens players sent by mistake go to the cold wallet with the SOL, instead of staying behind for
  // whoever else holds the key (security launch round 97). The tokens stay in the same accounts; only who may move
  // them changes, so nothing has to be made at the cold address first and no rent is paid
  signTokenOwners(accounts, owner, { blockhash, lastValidBlockHeight }, fee = this.CFG.priorityFee) {
    const tx = new Transaction({ feePayer: this.house.publicKey, blockhash, lastValidBlockHeight });
    if (fee > 0) {
      tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: TOKEN_OWNER_CU * accounts.length }));
      tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee }));
    }
    const to = new PublicKey(owner).toBuffer();
    for (const a of accounts) {
      if (!TOKEN_PROGRAMS.includes(a.program)) throw new Error('not a token program: ' + a.program);
      const data = Buffer.alloc(35);
      data[0] = 6; data[1] = 2; data[2] = 1; to.copy(data, 3); // SetAuthority, AccountOwner, Some(owner)
      tx.add(new TransactionInstruction({ programId: new PublicKey(a.program), data, keys: [
        { pubkey: new PublicKey(a.account), isSigner: false, isWritable: true },
        { pubkey: this.house.publicKey, isSigner: true, isWritable: false }
      ] }));
    }
    tx.sign(this.house);
    return { signature: bs58.encode(tx.signature), raw: tx.serialize(), lastValid: lastValidBlockHeight };
  }
  // a token transfer out of one of the hot wallet's token accounts (TransferChecked), signed but not sent
  signTokenTransfer({ source, mint, dest, amount, decimals, program }, { blockhash, lastValidBlockHeight }, fee = this.CFG.priorityFee) {
    if (!TOKEN_PROGRAMS.includes(program)) throw new Error('not a token program: ' + program);
    const tx = new Transaction({ feePayer: this.house.publicKey, blockhash, lastValidBlockHeight });
    if (fee > 0) {
      tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 20_000 }));
      tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee }));
    }
    const data = Buffer.alloc(10);
    data.writeUInt8(12, 0); data.writeBigUInt64LE(BigInt(amount), 1); data.writeUInt8(decimals, 9);
    tx.add(new TransactionInstruction({ programId: new PublicKey(program), data, keys: [
      { pubkey: new PublicKey(source), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(mint), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(dest), isSigner: false, isWritable: true },
      { pubkey: this.house.publicKey, isSigner: true, isWritable: false }
    ] }));
    tx.sign(this.house);
    return { signature: bs58.encode(tx.signature), raw: tx.serialize(), lastValid: lastValidBlockHeight };
  }

  // The blockhash a transfer from the hot wallet is signed with, and the last block height it can land at. That height
  // is only the provider's word, and the server gives a send up and signs a new one once the chain is past it: a
  // provider that is hacked or lies could give a real blockhash with a height far too low, take the transfer without
  // passing it on, and once the server has given it up and paid again, send the first one too while its blockhash is
  // really still good, so the player is paid twice (launch prep round 80). With RPC_URL_BACKUP set, a second provider's
  // block height sets a floor: a blockhash is never good past that height plus 150 blocks (plus RESEND_HEIGHT_SLACK for a
  // second provider a little behind), so the later of the two counts. null: no other provider answered, or the two are
  // too far apart to both be right (below), so nothing is signed until that changes (a give-up needs one anyway).
  async latestBlockhash() {
    const bh = await this.conn.getLatestBlockhash('confirmed');
    if (this.rpc.conns.length < 2) return bh;
    const not = this.rpc.cur;
    const got = await this.rpc.askWith((c) => c.getBlockHeight('confirmed'), not, 'second look at the block height');
    if (!got) {
      this.log.alert('rpc-second-look', `No second RPC provider answered for the chain's block height, so nothing is signed from the hot wallet until one does. Withdrawals wait meanwhile.`, { level: 'warn', everyMs: 60 * 60 * 1000 });
      return null;
    }
    const slack = this.CFG.resendHeightSlack ?? 30, floor = got.r + 150 + slack;
    // the blockhash's height says where its provider thinks the chain is (it plus 150 blocks). Two providers that far
    // apart can't both be right, and there's no telling which is: one giving a height far too low (so a send is given up
    // while it can still land) looks just like the other saying the chain is far further on, and the higher height is
    // stored with the send, so a send signed on it could never be given up, even once the liar is taken out (security
    // round 150: a lying backup left a lost withdrawal stuck unpaid for good, and the alert named the honest provider).
    // So nothing is signed while they are that far apart, and the operator hears it naming both.
    if (Math.abs(got.r - (bh.lastValidBlockHeight - 150)) > 150 + slack) {
      const a = rpcHost(this.rpc.urls[not]), b = rpcHost(this.rpc.urls[got.i]);
      this.log.alert('rpc-blockheight-apart', `Two RPC providers disagree about the chain by far more than a provider can lag: ${a} gave a blockhash good until block ${bh.lastValidBlockHeight} (so it puts the chain near block ${bh.lastValidBlockHeight - 150}), and ${b} says the chain is at block ${got.r}. One of them is broken, far behind or lying, and there's no telling which, so nothing is signed from the hot wallet until they agree: withdrawals wait meanwhile. Check both against a block explorer and take the wrong one out of RPC_URL / RPC_URL_BACKUP.`, { level: 'error', everyMs: 60 * 60_000 });
      return null;
    }
    return { ...bh, lastValidBlockHeight: Math.max(bh.lastValidBlockHeight, floor) };
  }
  // the unix time (s) the chain stamped on its latest confirmed block, to check the server's clock against
  async blockTime() { return this.conn.getBlockTime(await this.conn.getSlot('confirmed')); }
  // what recent blocks paid per compute unit to write the hot wallet (for feeFor), looked up at most every 10 s; on an
  // RPC error the last answer, or none (feeFor then uses the floor)
  async recentFees() {
    if (!(this.CFG.priorityFeeMax > 0)) return [];
    if (this.fees && Date.now() - this.fees.at < 10_000) return this.fees.v;
    try {
      const r = await this.conn.getRecentPrioritizationFees({ lockedWritableAccounts: [this.house.publicKey] });
      this.fees = { at: Date.now(), v: r.map((x) => x.prioritizationFee) };
    } catch (e) {
      this.log.warn('priority fees: lookup failed, using the last known', { err: e });
      this.fees = { at: Date.now(), v: this.fees ? this.fees.v : [] };
    }
    return this.fees.v;
  }
  // sign a transfer from the hot wallet; nothing is sent yet
  signTransfer(to, lamports, { blockhash, lastValidBlockHeight }, fee = this.CFG.priorityFee) {
    const tx = new Transaction({ feePayer: this.house.publicKey, blockhash, lastValidBlockHeight });
    if (fee > 0) {
      tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000 }));
      tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee }));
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
  // What a second provider says of sends the one in use says landed, before they are marked sent (launch prep round
  // 78): a provider that is hacked or lies could say a withdrawal landed that it never passed on to the network, and
  // the player would be told it was paid while the SOL stayed in the hot wallet, with nothing left to send it again.
  // null: one provider only, nothing to ask. 'none': no other provider answered. Otherwise { st, a, b }: the other's
  // statuses (as statuses()), and the two providers' hosts.
  async secondStatuses(signatures) {
    if (this.rpc.conns.length < 2) return null;
    const not = this.rpc.cur;
    const got = await this.rpc.askWith(async (c) => {
      const out = [];
      for (let i = 0; i < signatures.length; i += 200) {
        const r = await c.getSignatureStatuses(signatures.slice(i, i + 200), { searchTransactionHistory: true });
        for (const x of r.value) out.push(x ? { status: x.confirmationStatus, err: x.err, slot: x.slot } : null);
      }
      return out;
    }, not, 'second look at landed sends');
    if (!got) {
      this.log.alert('rpc-second-look', `Sends from the hot wallet look landed, but no second RPC provider answered to confirm it, so they aren't marked sent yet. They are checked again on the next pass.`, { level: 'warn', everyMs: 60 * 60 * 1000 });
      return 'none';
    }
    return { st: got.r, a: rpcHost(this.rpc.urls[not]), b: rpcHost(this.rpc.urls[got.i]) };
  }
  // Before a transfer the hot wallet signed is given up and signed again (a withdrawal, a sweep, a token sent back), a
  // second provider has to agree that the first can never pay. On one provider's word alone, a provider that is hacked
  // or lies could hide a withdrawal that landed ("nothing on chain, and its blockhash has expired"), or call it failed,
  // and the server would pay the player again, as often as it liked (launch prep round 77). failed: the first provider
  // said it failed on chain (finalized); otherwise it said there's nothing on chain past lastValid.
  // 'gone': safe to sign again (one provider only: nothing more to ask). 'wait': look again later (the other hasn't
  // caught up, or none of the others answered). 'disagree': the other sees it differently; the operator is told and it
  // stays as it is until they look.
  async secondLook(signature, lastValid, failed = false) {
    if (this.rpc.conns.length < 2) return 'gone';
    const not = this.rpc.cur;
    const got = await this.rpc.askWith(async (c) => {
      const st = await c.getSignatureStatuses([signature], { searchTransactionHistory: true });
      const e = await c.getEpochInfo('finalized');
      return { s: st.value[0] || null, ctx: st.context.slot, slot: e.absoluteSlot, height: e.blockHeight };
    }, not, 'second look at a send');
    if (!got) {
      this.log.alert('rpc-second-look', `A transfer the hot wallet sent looks lost (${signature}), but no second RPC provider answered to confirm it, so it isn't signed again yet. It is checked again on the next pass.`, { level: 'warn', everyMs: 60 * 60 * 1000 });
      return 'wait';
    }
    const { s, ctx, slot, height } = got.r;
    const a = rpcHost(this.rpc.urls[not]), b = rpcHost(this.rpc.urls[got.i]);
    if (s && !s.err) {
      this.log.alert('rpc-disagree-' + signature, `Two RPC providers describe transfer ${signature} from the hot wallet differently: ${a} says it ${failed ? 'failed' : 'never landed'}, ${b} says it landed. It is not signed again, so nothing is paid twice. Look it up on a block explorer, take the provider that is wrong out of RPC_URL / RPC_URL_BACKUP and restart; if you can't tell, pause withdrawals (npm run admin -- pause withdrawals).`, { level: 'error', everyMs: 60 * 60 * 1000 });
      return 'disagree';
    }
    if (failed) return s && s.err && s.confirmationStatus === 'finalized' ? 'gone' : 'wait';
    if (s) return s.err && s.confirmationStatus === 'finalized' ? 'gone' : 'wait'; // failed there: it never paid
    return lastValid != null && height > Number(lastValid) + 20 && ctx >= slot ? 'gone' : 'wait';
  }
  // the finalized chain's tip: its slot and block height, from one answer
  async finalizedInfo() { const e = await this.conn.getEpochInfo('finalized'); return { slot: e.absoluteSlot, height: e.blockHeight }; }
  blockHeight(commitment = 'finalized') { return this.conn.getBlockHeight(commitment); }
  // signatures touching the hot wallet newer than `until`, oldest first
  // the hot wallet's transactions (or another address's: a retired hot wallet) after `until` (and before `before`, if
  // given), oldest first. One look reads at most pages × limit of the newest; complete: false says older ones are left
  // (the caller reads them later as a gap)
  async signaturesSince(until, commitment = 'confirmed', { before, pages = 20, limit = 1000, address = null } = {}) {
    const all = [];
    let complete = false;
    const who = address ? new PublicKey(address) : this.house.publicKey;
    for (let page = 0; page < pages; page++) {
      const r = await this.conn.getSignaturesForAddress(who, { until: until || undefined, before: before || undefined, limit }, commitment);
      all.push(...r);
      if (r.length < limit) { complete = true; break; }
      before = r[r.length - 1].signature;
    }
    return { sigs: all.reverse(), complete };
  }
  // the hot wallet's newest transactions as the provider in use lists them, and as another lists them. The deposit watcher
  // only reads what one provider lists, so one that is hacked or lies could leave a real deposit off the list and it was
  // never read: the player's SOL sat uncredited unless their own page confirmed it (launch prep round 82). null: no
  // other provider, or none answered
  async listedByTwo(limit) {
    if (this.rpc.conns.length < 2) return null;
    const at = {}, who = this.house.publicKey;
    const one = await this.rpc.call('getSignaturesForAddress', [who, { limit }, 'confirmed'], at);
    const two = await this.rpc.askWith((c) => c.getSignaturesForAddress(who, { limit }, 'confirmed'), at.i, 'second look at the hot wallet\'s transactions');
    if (!two) return null;
    return { one, two: two.r, hosts: [rpcHost(this.rpc.urls[at.i]), rpcHost(this.rpc.urls[two.i])] };
  }
  async health() {
    await Promise.race([this.conn.getBlockHeight('confirmed'), new Promise((_, rej) => setTimeout(() => rej(new Error('rpc timeout')), 3000))]);
    return true;
  }
}

// NETWORK decides which real-money checks apply (mainnet-beta refuses dev endpoints, a made-up house key, plain http
// and more), so a server whose RPC_URL is a mainnet node must say so. (GENESIS, above, has each cluster's hash; every
// provider, the backup too, is also checked before its first use.)
// An error's words with any address in them cut to its host: fetch names the whole RPC_URL when it can't use it ("Failed
// to parse URL from ...", "... a URL that includes credentials: ..."), and a provider's key sits in that address (a
// password, a path or ?api-key=). The warning goes to the alert channel and the overview, so the key must not
// (security round 178).
export function noKeys(text, ...urls) {
  const host = (u) => { try { const x = new URL(u); return x.protocol + '//' + x.host; } catch { return 'the RPC address'; } };
  let t = String(text);
  for (const u of urls) if (u) t = t.split(u).join(host(u));
  return t.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s)'"]+/gi, (m) => host(m));
}
// asks the RPC node which cluster it is on: { error } if that contradicts NETWORK, { warning } if it can't tell.
// Every provider is asked, RPC_URL_BACKUP too (launch prep round 134): the server moves to a backup whenever RPC_URL
// stops answering, so a backup on mainnet would carry a dev server's faucet SOL there just the same.
export async function checkNetwork(CFG, fetchImpl = fetch) {
  const warnings = [];
  for (const [i, url] of [CFG.rpc, ...(CFG.rpcBackup || [])].entries()) {
    const n = await checkOne(CFG, url, i === 0 ? 'RPC_URL' : 'RPC_URL_BACKUP', i === 0 ? 'the RPC node' : `the backup RPC node (${rpcHost(url)})`, fetchImpl);
    if (n.error) return n;
    if (n.warning) warnings.push(n.warning);
  }
  return warnings.length ? { warning: warnings.join('; ') } : {};
}
async function checkOne(CFG, url, which, node, fetchImpl) {
  let hash;
  // With the dev endpoints on (a free faucet), not knowing is refused too (security round 457): an RPC node that
  // wouldn't say which network it is on (a blocked method, a timeout at start) left a server with NETWORK=devnet and
  // DEV_ENDPOINTS=1 running on whatever node RPC_URL named, a mainnet one included, where faucet SOL could be withdrawn
  const unknown = (why) => (unnamedRefused(CFG)
    ? { error: `${why}, and DEV_ENDPOINTS is on: its faucet must never run on a mainnet node, so the server only starts once ${node} says it isn't one` }
    : { warning: why });
  try {
    const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }), signal: AbortSignal.timeout(5000) });
    hash = (await r.json()).result;
  } catch (e) { return unknown(`couldn't ask ${node} which network it is on (${noKeys(e.message || e, url)})`); }
  if (typeof hash !== 'string') return unknown(`${node} didn't say which network it is on`);
  const actual = Object.keys(GENESIS).find((k) => GENESIS[k] === hash);
  if (actual === CFG.network) return {};
  if (actual === 'mainnet-beta') return { error: `${which} is a mainnet node but NETWORK is ${CFG.network}: set NETWORK=mainnet-beta, so the checks real SOL needs apply` };
  if (CFG.network === 'mainnet-beta') return { error: `NETWORK is mainnet-beta but ${which} is ${actual ? 'a ' + actual : 'not a mainnet'} node` };
  if (actual && CFG.network !== 'localnet') return { error: `NETWORK is ${CFG.network} but ${which} is a ${actual} node` };
  if (actual) return {};
  return CFG.network === 'localnet' ? {} : { warning: `${which} isn't a public ${CFG.network} node (an unknown genesis hash)` };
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
  async blockTime() { return null; }
  async recentFees() { return []; }
  signTransfer() { return { signature: 'mock' + crypto.randomBytes(30).toString('hex'), raw: null, lastValid: 0 }; }
  async broadcast() {}
  async statuses(sigs) { return sigs.map(() => ({ status: 'finalized', err: null })); }
  async statusesAt(sigs) { return { contextSlot: 0, value: await this.statuses(sigs) }; }
  async finalizedInfo() { return { slot: 0, height: 0 }; }
  async blockHeight() { return 0; }
  async signaturesSince() { return { sigs: [], complete: true }; }
  async listedByTwo() { return null; }
  async tokenAccounts() { return []; }
  async health() { return true; }
}
