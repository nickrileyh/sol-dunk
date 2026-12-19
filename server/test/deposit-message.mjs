// The live end-to-end script checks the server's deposit message before it signs it (security round 658): one
// transfer of the amount asked for, from the player to the house address /api/config named, and nothing else.
// No server or network: the messages are built here the way lib/chain.mjs builds them, then changed one way each.
import { Keypair, Transaction, SystemProgram, ComputeBudgetProgram } from '@solana/web3.js';
import bs58 from 'bs58';
import { checkDepositMessage, houseToCheck } from '../lib/depositcheck.mjs';
import { RpcChain } from '../lib/chain.mjs';
import { check, failed } from './lib/harness.mjs';

const me = Keypair.generate().publicKey, house = Keypair.generate().publicKey, other = Keypair.generate().publicKey;
const bh = { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 };
const build = (ixs, payer = me) => bs58.encode(new Transaction({ feePayer: payer, ...bh }).add(...ixs).serializeMessage());
const limit = (units) => ComputeBudgetProgram.setComputeUnitLimit({ units });
const send = (lamports, to = house, from = me) => SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports });
const want = { payer: me.toBase58(), house: house.toBase58(), lamports: 50_000_000 };
const refused = (m, re) => { try { checkDepositMessage(m, want); return false; } catch (e) { return re.test(e.message); } };

let ok = true;
try { checkDepositMessage(build([limit(250_000), send(50_000_000)]), want); } catch (e) { ok = false; console.log('  ', e.message); }
check(ok, 'the server\'s own deposit message (a unit limit and the transfer) is accepted');
// and the message the server really builds (RpcChain.depositMessage, with a stand-in for the node's blockhash), five
// times over for its random unit limit, so a change to the server's deposit shows up here before the live script
const real = { conn: { getLatestBlockhash: async () => bh }, house: { publicKey: house } };
let real5 = 0;
for (let i = 0; i < 5; i++) { try { checkDepositMessage(await RpcChain.prototype.depositMessage.call(real, me.toBase58(), 50_000_000), want); real5++; } catch (e) { console.log('  ', e.message); } }
check(real5 === 5, 'the deposit message the server builds passes the check: ' + real5 + ' of 5');
ok = true; try { checkDepositMessage(build([send(50_000_000)]), want); } catch { ok = false; }
check(ok, 'and a transfer with no unit limit');
check(refused(build([limit(250_000), send(50_000_000, other)]), /not the house address/), 'a transfer to another address is refused');
check(refused(build([limit(250_000), send(60_000_000)]), /not the 50000000 asked for/), 'a larger amount is refused');
check(refused(build([limit(250_000), send(50_000_000), send(1, other)]), /more than one transfer/), 'a second transfer is refused');
check(refused(build([limit(250_000), send(50_000_000), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 })]), /other than a unit limit/), 'a priority price the player would pay is refused');
check(refused(build([limit(250_000), SystemProgram.assign({ accountPubkey: me, programId: other })]), /other than a transfer/), 'another System instruction (assigning the wallet to a program) is refused');
check(refused(build([limit(250_000), send(50_000_000), { programId: other, keys: [{ pubkey: me, isSigner: true, isWritable: true }], data: Buffer.alloc(0) }]), /calls another program/), 'an instruction for another program is refused');
check(refused(build([limit(250_000), send(50_000_000)], other), /another fee payer/), 'another fee payer is refused');
check(refused(build([limit(5_000_000), send(50_000_000)]), /unexpected compute unit limit/), 'a unit limit outside the server\'s range is refused');
check(refused(build([limit(250_000)]), /no transfer/), 'a message with no transfer is refused');
check(refused('not-a-message', /could not be read/), 'a message that can\'t be read is refused');

// security round 685: the house to check against can be pinned, and must be on mainnet
const H = house.toBase58(), O = other.toBase58();
const refusedBy = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
check(houseToCheck({ house: H, network: 'devnet' }, {}) === H, 'with no pin, a test network\'s own house is used');
check(houseToCheck({ house: H, network: 'devnet' }, { EXPECT_HOUSE: H }) === H, 'a pin that matches is used');
check(refusedBy(() => houseToCheck({ house: O, network: 'devnet' }, { EXPECT_HOUSE: H }), /names .* as its house, not/), 'a server naming another house than the pin is refused');
check(refusedBy(() => houseToCheck({ house: H, network: 'mainnet-beta' }, {}), /set EXPECT_HOUSE/), 'on mainnet the script needs the pin');

if (failed()) console.log(`deposit message: ${failed()} check(s) failed`); else console.log('deposit message: all checks passed');
process.exit(failed() ? 1 : 0);
