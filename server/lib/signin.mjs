// Sign-in for wallets that can't sign a plain message (Phantom or Solflare on a Ledger, some older wallets): the wallet
// signs a transaction that only carries the sign-in message in a memo, and is never sent. Its blockhash is made from
// the message itself, so it can't be a real one and the transaction can never land on chain; the server checks the
// fee payer, the blockhash, the memo and that nothing else in it does anything (a wallet may add a compute-budget
// instruction), then the signature over the message bytes.
import crypto from 'node:crypto';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { PublicKey, Transaction, TransactionInstruction, VersionedTransaction, ComputeBudgetProgram } from '@solana/web3.js';

export const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const fakeBlockhash = (message) => bs58.encode(crypto.createHash('sha256').update('SOL DUNK sign-in, never sent\n' + message).digest());

// the transaction message the wallet is asked to sign (base58), from the sign-in message alone
export function signInTx(address, message) {
  const tx = new Transaction({ feePayer: new PublicKey(address), recentBlockhash: fakeBlockhash(message) })
    .add(new TransactionInstruction({ programId: MEMO, keys: [], data: Buffer.from(message, 'utf8') }));
  return bs58.encode(tx.serializeMessage());
}

// true when signedTx (base58 wire bytes) is that transaction, signed by address, with nothing added that does anything
export function checkSignInTx(address, message, signedTx) {
  let vt;
  try { vt = VersionedTransaction.deserialize(bs58.decode(String(signedTx))); } catch { return false; }
  const m = vt.message;
  if (m.version !== 'legacy' || m.header.numRequiredSignatures !== 1 || vt.signatures.length !== 1) return false;
  const keys = m.staticAccountKeys;
  if (!keys.length || keys[0].toBase58() !== address) return false;
  if (m.recentBlockhash !== fakeBlockhash(message)) return false;
  let memos = 0;
  for (const ix of m.compiledInstructions) {
    const prog = keys[ix.programIdIndex];
    if (prog.equals(MEMO)) { if (Buffer.from(ix.data).toString('utf8') !== message || ix.accountKeyIndexes.length) return false; memos++; continue; }
    if (prog.equals(ComputeBudgetProgram.programId)) continue; // a price or limit a wallet adds: harmless here
    return false;
  }
  if (memos !== 1) return false;
  try { return nacl.sign.detached.verify(m.serialize(), vt.signatures[0], new PublicKey(address).toBytes()); } catch { return false; }
}
