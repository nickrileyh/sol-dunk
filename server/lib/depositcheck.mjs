// The live end-to-end script (scripts/e2e.mjs) signs the deposit message the server hands it, with nobody watching
// (security round 658). A server that was wrong, or not ours, could hand it any transaction: a transfer to another
// address, a larger amount, or more instructions. This reads the message first and accepts only what a deposit is:
// the player pays the fee, an optional compute unit limit (no price), and one System transfer of exactly the amount
// asked for, from the player to the house address the server's /api/config named. Anything else is refused.
import { Message, PublicKey, SystemProgram, SystemInstruction, ComputeBudgetProgram, ComputeBudgetInstruction, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';

export function checkDepositMessage(b58, { payer, house, lamports }) {
  let tx;
  try { tx = Transaction.populate(Message.from(bs58.decode(b58))); } catch (e) { throw new Error('the deposit message could not be read: ' + e.message); }
  const want = { payer: new PublicKey(payer).toBase58(), house: new PublicKey(house).toBase58() };
  if (!tx.feePayer || tx.feePayer.toBase58() !== want.payer) throw new Error('the deposit message has another fee payer');
  const ix = tx.instructions;
  const sys = ix.filter((i) => i.programId.equals(SystemProgram.programId));
  if (sys.length > 1) throw new Error('the deposit message has more than one transfer');
  let transfers = 0, limits = 0;
  for (const i of ix) {
    if (i.programId.equals(ComputeBudgetProgram.programId)) {
      if (ComputeBudgetInstruction.decodeInstructionType(i) !== 'SetComputeUnitLimit') throw new Error('the deposit message sets a compute budget other than a unit limit');
      const { units } = ComputeBudgetInstruction.decodeSetComputeUnitLimit(i);
      if (!(units >= 200_000 && units < 400_000) || ++limits > 1) throw new Error('the deposit message sets an unexpected compute unit limit');
    } else if (i.programId.equals(SystemProgram.programId)) {
      if (SystemInstruction.decodeInstructionType(i) !== 'Transfer') throw new Error('the deposit message has a System instruction other than a transfer');
      const t = SystemInstruction.decodeTransfer(i);
      if (t.fromPubkey.toBase58() !== want.payer) throw new Error('the deposit transfer comes from another account');
      if (t.toPubkey.toBase58() !== want.house) throw new Error('the deposit transfer goes to ' + t.toPubkey.toBase58() + ', not the house address ' + want.house);
      if (BigInt(t.lamports) !== BigInt(lamports)) throw new Error(`the deposit transfer is ${t.lamports} lamports, not the ${lamports} asked for`);
      transfers++;
    } else throw new Error('the deposit message calls another program: ' + i.programId.toBase58());
  }
  if (transfers !== 1) throw new Error('the deposit message has no transfer');
  return tx;
}

// The house address to check the deposit against (security round 685). /api/config comes from the same server that
// builds the deposit, so a wrong SERVER_URL (a typo, a look-alike, a hijacked name) names its own house there too and the
// check above passes. EXPECT_HOUSE pins it: a server naming another house is refused. On mainnet, where the deposit is
// real SOL, the script won't run without it.
export function houseToCheck(cfg, env = {}) {
  const pin = String(env.EXPECT_HOUSE || '').trim();
  if (pin && pin !== cfg.house) throw new Error(`the server at this address names ${cfg.house} as its house, not ${pin} (EXPECT_HOUSE): check SERVER_URL`);
  if (!pin && cfg.network === 'mainnet-beta') throw new Error('on mainnet, set EXPECT_HOUSE to the house address you expect: the deposit is real SOL and goes where the server says');
  return pin || cfg.house;
}
