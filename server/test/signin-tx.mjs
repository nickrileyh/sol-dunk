// Sign-in with a transaction that's never sent, for wallets that can't sign a plain message (a Ledger): the server
// accepts only its own memo transaction, signed by the wallet, with nothing added that does anything, and the
// transaction can never land on chain.
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, PublicKey, Transaction, TransactionInstruction, SystemProgram, ComputeBudgetProgram, Message, Connection } from '@solana/web3.js';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { MEMO } from '../lib/signin.mjs';

try {
  const s = await bootServer();
  const c = apiClient(s.url);
  const kp = Keypair.generate(), address = kp.publicKey.toBase58();
  // what a wallet's signTransaction gives back: the message with its signature in front
  const wire = (msgBytes, signers) => { const n = signers.length, out = new Uint8Array(1 + 64 * n + msgBytes.length); out[0] = n; signers.forEach((k, i) => out.set(nacl.sign.detached(msgBytes, k.secretKey), 1 + 64 * i)); out.set(msgBytes, 1 + 64 * n); return bs58.encode(out); };
  const verify = (signedTx) => c.api('/api/auth/verify', { address, signedTx });

  const n = await c.api('/api/auth/nonce', { address });
  check(typeof n.txMessage === 'string', 'the sign-in comes with a transaction to sign as well');
  const m = Message.from(bs58.decode(n.txMessage));
  check(m.accountKeys[0].toBase58() === address && m.instructions.length === 1 && m.accountKeys[m.instructions[0].programIdIndex].equals(MEMO), 'it is one memo, paid by the wallet');
  check(Buffer.from(bs58.decode(m.instructions[0].data)).toString('utf8') === n.message, 'and the memo is the sign-in message itself');

  // the same message, rebuilt with something added
  const variant = (extra, { blockhash = m.recentBlockhash, memo = n.message, payer = kp.publicKey } = {}) => {
    const t = new Transaction({ feePayer: payer, recentBlockhash: blockhash });
    for (const ix of extra) t.add(ix);
    t.add(new TransactionInstruction({ programId: MEMO, keys: [], data: Buffer.from(memo, 'utf8') }));
    return t.serializeMessage();
  };
  const thief = Keypair.generate();
  check((await verify(wire(variant([SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: thief.publicKey, lamports: 5 })]), [kp]))).status === 401, 'with a transfer added: refused');
  check((await verify(wire(variant([], { blockhash: Keypair.generate().publicKey.toBase58() }), [kp]))).status === 401, 'with another blockhash: refused');
  check((await verify(wire(variant([], { memo: n.message.replace(/Nonce: \w+/, 'Nonce: 00') }), [kp]))).status === 401, 'with another nonce in the memo: refused');
  check((await verify(wire(bs58.decode(n.txMessage), [thief]))).status === 401, 'signed by another key: refused');
  const two = new Transaction({ feePayer: kp.publicKey, recentBlockhash: m.recentBlockhash }).add(new TransactionInstruction({ programId: MEMO, keys: [{ pubkey: thief.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(n.message) }));
  check((await verify(wire(two.serializeMessage(), [kp, thief]))).status === 401, 'with a second signer: refused');
  check((await verify('not-a-transaction')).status === 401, 'not a transaction: refused');

  // a wallet that adds a priority fee is fine; the plain one is fine; either only once
  const withFee = wire(variant([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000 })]), [kp]);
  const ok = await verify(withFee);
  check(ok.status === 200 && !!ok.token, 'the wallet\'s signed transaction signs in (one with a compute-budget price added too): ' + (ok.error || ''));
  check((await verify(withFee)).status === 400, 'and only once');
  const n2 = await c.api('/api/auth/nonce', { address });
  const ok2 = await verify(wire(bs58.decode(n2.txMessage), [kp]));
  check(ok2.status === 200 && !!ok2.token, 'the transaction exactly as handed out signs in');
  c.setToken(ok2.token);
  check((await c.api('/api/me')).address === address, 'and the token works');

  // it can never land: its blockhash isn't a real one
  const rpc = await startSvmRpc();
  await rpc.ctl({ airdrop: { address, lamports: 1e9 } });
  const n3 = await c.api('/api/auth/nonce', { address });
  let landed = true;
  try { await new Connection(rpc.url, 'confirmed').sendRawTransaction(bs58.decode(wire(bs58.decode(n3.txMessage), [kp]))); } catch (e) { landed = !/Blockhash not found/i.test(String(e.message)); }
  check(!landed, 'sent to the test node, the sign-in transaction is refused: its blockhash isn\'t a real one');
  rpc.close(); s.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`sign-in tx: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('sign-in tx: all checks passed');
