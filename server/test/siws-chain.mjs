// The sign-in message is Sign In With Solana: a wallet that reads it can check that the site asking is the one named
// in it, and warn when another site relays it. The pattern is copied from @solana/wallet-standard-util 1.2.0
// (parseSignInMessageText). Its Chain ID is one the standard names: "mainnet", not the cluster's "mainnet-beta", which
// a wallet checking the chain could take for a chain it isn't on (security round 202).
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';
const F = (n, k) => `(?:\\n${n}: (?<${k}>[^\\n]+))?`;
const MESSAGE = new RegExp('^(?<domain>[^\\n]+?) wants you to sign in with your Solana account:\\n(?<address>[^\\n]+)(?:\\n|$)(?:\\n(?<statement>[\\S\\s]*?)(?:\\n|$))??'
  + F('URI', 'uri') + F('Version', 'version') + F('Chain ID', 'chainId') + F('Nonce', 'nonce') + F('Issued At', 'issuedAt') + F('Expiration Time', 'expirationTime')
  + F('Not Before', 'notBefore') + F('Request ID', 'requestId') + '(?:\\nResources:(?<resources>(?:\\n- [^\\n]+)*))?\\n*$');
const CHAINS = ['mainnet', 'testnet', 'devnet', 'localnet', 'solana:mainnet', 'solana:testnet', 'solana:devnet', 'solana:localnet'];
try {
  const site = 'https://play.soldunk.example';
  const srv = await bootServer({ PUBLIC_URL: site });
  const address = 'So11111111111111111111111111111111111111112';
  const r = await fetch(srv.url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json', origin: site }, body: JSON.stringify({ address }) }).then((x) => x.json());
  const m = MESSAGE.exec(r.message || '');
  check(!!m, 'the sign-in message reads as Sign In With Solana: ' + JSON.stringify(r.message));
  if (m) {
    const g = m.groups;
    check(g.domain === 'play.soldunk.example' && g.uri === site, 'it names the site that asks (domain and URI): ' + g.domain + ' ' + g.uri);
    check(g.address === address && g.version === '1' && !!g.nonce && !!g.issuedAt && !!g.expirationTime, 'the wallet, version, nonce, issue and expiry times are all there');
    check(CHAINS.includes(g.chainId), 'its Chain ID is one the standard names: ' + g.chainId);
  }
  // each network the server runs on gets a chain id the standard names (mainnet-beta is "mainnet")
  for (const network of ['mainnet-beta', 'devnet', 'testnet', 'localnet']) {
    const c = loadConfig({ NETWORK: network, MOCK_CHAIN: network === 'mainnet-beta' ? '' : '1' });
    check(CHAINS.includes(c.CFG.signinChain), network + ' signs in with Chain ID ' + c.CFG.signinChain);
  }
} finally {
  await stopAll();
  console.log(failed() ? 'siws-chain: ' + failed() + ' FAILED' : 'siws-chain: all checks passed');
  process.exit(failed() ? 1 : 0);
}
