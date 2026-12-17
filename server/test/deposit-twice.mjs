// Security round 198: round 184 made deposit prepares share one blockhash reading for 5 s. A deposit message is a plain
// transfer from the player to the hot wallet, so two prepares of the same amount by the same player in those 5 s gave
// byte-identical transactions with one signature: the second was turned down as "already processed" (or, from a wallet
// that hands back the old signature, looked like a second deposit that never happened). Found by a trial merge of main
// into the launch branch, whose RPC cross-check test sends two 0.05 SOL deposits in a row. Now every message is
// unique (a compute unit limit with a random part, which costs the player nothing), so both land and both are credited.
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Message, Transaction, Connection, PublicKey } from '@solana/web3.js';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let rpc = null;
try {
  rpc = await startSvmRpc(); const conn = new Connection(rpc.url, 'confirmed');
  const house = Keypair.generate();
  const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: 'twice-admin-' + 'x'.repeat(40),
    DEPOSIT_WAIT_MS: '3000', WATCH_DEPOSITS: '0' });
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 3 * SOL } });
  const kp = nacl.sign.keyPair(), c = apiClient(srv.url); const { address } = await c.signIn(kp);
  await rpc.ctl({ airdrop: { address, lamports: 2 * SOL } });
  const prep = async (lamports) => (await c.api('/api/deposit/prepare', { lamports })).message;
  const sign = (message) => { const bytes = bs58.decode(message); return Transaction.populate(Message.from(bytes), [bs58.encode(nacl.sign.detached(bytes, kp.secretKey))]); };
  const m1 = await prep(0.05 * SOL), m2 = await prep(0.05 * SOL);
  check(m1 !== m2, 'two prepares of the same amount in a row give different messages');
  // each is still exactly a transfer of that amount from the player to the hot wallet, and nothing else that moves money
  for (const m of [m1, m2]) {
    const msg = Message.from(bs58.decode(m)), keys = msg.accountKeys.map((k) => k.toBase58());
    const ixs = msg.instructions.map((ix) => ({ program: keys[ix.programIdIndex], data: bs58.decode(ix.data) }));
    const transfers = ixs.filter((x) => x.program === '11111111111111111111111111111111');
    const other = ixs.filter((x) => x.program !== '11111111111111111111111111111111');
    check(transfers.length === 1 && Buffer.from(transfers[0].data).readBigUInt64LE(4) === BigInt(0.05 * SOL) && keys[0] === address && keys.includes(house.publicKey.toBase58()),
      'the message is one transfer of 0.05 SOL from the player to the hot wallet');
    check(other.every((x) => x.program === 'ComputeBudget111111111111111111111111111111'), 'anything else in it is a compute budget instruction: ' + other.map((x) => x.program).join());
    check(msg.header.numRequiredSignatures === 1, 'and only the player signs it');
    // no price is set (the player pays the base fee), and the limit is where a transfer with none would be: a wallet that
    // adds a priority price pays price x limit, and one that adds its own checks needs room for them (round 201)
    const cb = other.map((x) => Buffer.from(x.data));
    check(cb.every((d) => d[0] === 2), 'the only compute budget instruction sets a limit, never a price: ' + cb.map((d) => d[0]).join());
    const units = cb.filter((d) => d[0] === 2).map((d) => d.readUInt32LE(1));
    check(units.length === 1 && units[0] >= 200_000 && units[0] < 400_000, 'the limit is between 200,000 and 400,000 compute units: ' + units.join());
  }
  let s1, s2;
  try { s1 = await conn.sendRawTransaction(sign(m1).serialize()); s2 = await conn.sendRawTransaction(sign(m2).serialize()); }
  catch (e) { check(false, 'both deposits are sent: ' + String(e.message || e).split('\n')[0]); }
  check(s1 && s2 && s1 !== s2, 'the two deposits have two signatures');
  await sleep(200);
  const r1 = s1 ? await c.api('/api/deposit/confirm', { signature: s1 }) : {}, r2 = s2 ? await c.api('/api/deposit/confirm', { signature: s2 }) : {};
  const bal = (await c.api('/api/me')).balance;
  console.log('  confirms', r1.status, r2.status, 'balance', bal);
  check(bal === 0.1 * SOL, 'both are credited: ' + bal);
  srv.kill();
} finally {
  if (rpc) await rpc.close();
  await stopAll();
}
console.log(failed() ? `deposit twice: ${failed()} FAILED` : 'deposit twice: all checks passed');
process.exit(failed() ? 1 : 0);
