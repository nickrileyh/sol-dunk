/*
 * Sol Dunk wallets: finds the player's Solana wallets and talks to them, for real-SOL play.
 *
 * Two ways a wallet shows up in the page:
 *   - the Wallet Standard (https://github.com/wallet-standard/wallet-standard): Phantom, Solflare, Backpack and most
 *     others register themselves through two window events. This is the path used whenever a wallet offers it.
 *   - the older injected objects (window.phantom.solana, window.solflare, window.backpack), for wallets or versions
 *     that don't register.
 *
 * Every wallet is wrapped in the same small adapter:
 *   { id, name, icon, standard, connect() -> address, signMessage(bytes) -> signature bytes,
 *     signAndSend(messageBytes, chainId) -> base58 signature, watch(cb) -> stop, disconnect() }
 * The server hands the page only a transaction's message (what the wallet signs); wireTx() turns it into a whole
 * unsigned transaction for wallets that want one.
 *
 * Also: deep links that open the page inside a phone wallet's own browser, and wallet errors in plain words.
 * Shared by the client and the tests (tests/unit/wallet.test.cjs, server/test/wallet-flow.mjs).
 */
(function (root, factory) {
  const M = factory();
  if (typeof module === 'object' && module.exports) module.exports = M;
  else root.DunkWallet = M;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---- base58
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function b58encode(bytes) {
    bytes = Uint8Array.from(bytes);
    if (!bytes.length) return '';
    const digits = [0];
    for (const b of bytes) {
      let carry = b;
      for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
      while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
    }
    let out = '';
    for (const b of bytes) { if (b === 0) out += '1'; else break; }
    if (bytes.length && bytes.every((b) => b === 0)) return out;
    for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i]];
    return out;
  }
  function b58decode(s) {
    if (typeof s !== 'string') throw new Error('base58: not a string');
    if (!s) return new Uint8Array(0);
    const bytes = [0];
    for (const ch of s) {
      const v = B58.indexOf(ch);
      if (v < 0) throw new Error('base58: bad character');
      let carry = v;
      for (let j = 0; j < bytes.length; j++) { carry += bytes[j] * 58; bytes[j] = carry & 0xff; carry >>= 8; }
      while (carry) { bytes.push(carry & 0xff); carry >>= 8; }
    }
    let zeros = 0;
    for (const ch of s) { if (ch === '1') zeros++; else break; }
    const body = s.length === zeros ? [] : bytes.reverse();
    return Uint8Array.from([...new Array(zeros).fill(0), ...body]);
  }

  // ---- networks and transactions
  // the server's NETWORK to the Wallet Standard chain id
  function chainId(network) {
    return { 'mainnet-beta': 'solana:mainnet', mainnet: 'solana:mainnet', devnet: 'solana:devnet', testnet: 'solana:testnet', localnet: 'solana:localnet' }[network] || 'solana:devnet';
  }
  // how many signatures a legacy message needs: its first byte (a v0 message starts 0x80 | version, then the count)
  function signersOf(msg) { return msg[0] & 0x80 ? msg[1] : msg[0]; }
  // the unsigned transaction on the wire: a short-vec count of signatures, each 64 zero bytes, then the message
  function wireTx(msg) {
    msg = Uint8Array.from(msg);
    const n = signersOf(msg);
    if (!(n >= 1 && n < 128)) throw new Error('Unexpected transaction message');
    const out = new Uint8Array(1 + 64 * n + msg.length);
    out[0] = n;
    out.set(msg, 1 + 64 * n);
    return out;
  }
  // an explorer link for a transaction (opens in a new tab; nothing is loaded from it)
  function explorerTx(signature, network) {
    const c = network === 'mainnet-beta' || network === 'mainnet' ? '' : network === 'localnet' ? '?cluster=custom' : '?cluster=' + network;
    return 'https://explorer.solana.com/tx/' + encodeURIComponent(signature) + c;
  }

  // ---- phones
  function isMobile(ua) { return /Android|iPhone|iPad|iPod|Mobile/i.test(ua || ''); }
  // links that open this page inside a wallet's own browser, where the wallet is in the page
  function deepLinks(url) {
    let origin = url;
    try { origin = new URL(url).origin; } catch (e) { /* keep url */ }
    const u = encodeURIComponent(url), ref = encodeURIComponent(origin);
    return [
      { id: 'phantom', name: 'Phantom', href: 'https://phantom.app/ul/browse/' + u + '?ref=' + ref },
      { id: 'solflare', name: 'Solflare', href: 'https://solflare.com/ul/v1/browse/' + u + '?ref=' + ref }
    ];
  }

  // ---- errors in plain words
  function friendly(e) {
    const msg = String((e && (e.message || e.error && e.error.message)) || e || '');
    const code = e && (e.code != null ? e.code : e.error && e.error.code);
    if (code === 4001 || /reject|cancel|denied|declined|closed/i.test(msg)) return 'You cancelled in your wallet.';
    if (code === 4100 || /unauthori[sz]ed|not connected/i.test(msg)) return 'Your wallet isn’t connected to this page. Connect it again.';
    if (/insufficient|not enough|0x1\b/i.test(msg)) return 'Your wallet doesn’t have enough SOL for that and the network fee.';
    if (/blockhash|expired/i.test(msg)) return 'That took too long and the network moved on. Try again.';
    return msg || 'Something went wrong in your wallet.';
  }

  // ---- adapters
  const SIGN_IN = 'solana:signIn', SIGN_MSG = 'solana:signMessage', SIGN_TX = 'solana:signTransaction', SEND_TX = 'solana:signAndSendTransaction', CONNECT = 'standard:connect', EVENTS = 'standard:events', DISCONNECT = 'standard:disconnect';
  const asBytes = (x) => (x instanceof Uint8Array ? x : Uint8Array.from(x));

  // a Wallet Standard wallet that can sign in and send a Solana transaction
  function usableStandard(w) {
    return !!(w && w.features && w.features[CONNECT] && (w.features[SIGN_MSG] || w.features[SIGN_TX]) && (w.chains || []).some((c) => /^solana:/.test(c)));
  }
  function fromStandard(w) {
    let account = null;
    const pick = (accounts) => (accounts || []).find((a) => (a.chains || w.chains || []).some((c) => /^solana:/.test(c))) || (accounts || [])[0] || null;
    const a = {
      id: 'std:' + w.name, name: w.name, icon: w.icon || '', standard: true,
      canSend: !!w.features[SEND_TX], canSignTx: !!w.features[SIGN_TX], canSignIn: !!w.features[SIGN_IN],
      get address() { return account ? account.address : null; },
      async connect() {
        const r = await w.features[CONNECT].connect();
        account = pick((r && r.accounts) || w.accounts);
        if (!account) throw new Error('The wallet didn’t share an account');
        return account.address;
      },
      async signMessage(bytes) {
        if (!w.features[SIGN_MSG]) throw Object.assign(new Error(w.name + ' can’t sign a message'), { noSignMessage: true });
        const out = await w.features[SIGN_MSG].signMessage({ account, message: asBytes(bytes) });
        const r = Array.isArray(out) ? out[0] : out;
        return asBytes(r.signature);
      },
      // Sign In With Solana: the wallet writes the sign-in text from the server's fields and checks the domain in it
      // against the page that asked, warning the player on a look-alike site. Returns { address, signedMessage, signature }
      async signIn(input) {
        const out = await w.features[SIGN_IN].signIn(input);
        const r = Array.isArray(out) ? out[0] : out;
        return { address: r.account && r.account.address, signedMessage: asBytes(r.signedMessage), signature: asBytes(r.signature) };
      },
      // sign (never send) a transaction: the sign-in for wallets that can't sign a message, like a Ledger. Returns the
      // signed transaction's bytes
      async signTx(msg, chain) {
        const out = await w.features[SIGN_TX].signTransaction({ account, chain, transaction: wireTx(msg) });
        const r = Array.isArray(out) ? out[0] : out;
        return asBytes(r.signedTransaction);
      },
      async signAndSend(msg, chain) {
        if (!w.features[SEND_TX]) throw new Error(w.name + ' can’t send transactions from this page. Try Phantom or Solflare.');
        const out = await w.features[SEND_TX].signAndSendTransaction({ account, chain, transaction: wireTx(msg), options: { preflightCommitment: 'confirmed' } });
        const r = Array.isArray(out) ? out[0] : out;
        return typeof r.signature === 'string' ? r.signature : b58encode(r.signature);
      },
      // calls cb(address or null) when the wallet switches account or disconnects
      watch(cb) {
        if (!w.features[EVENTS]) return () => {};
        return w.features[EVENTS].on('change', (p) => {
          if (!p || !('accounts' in p)) return;
          const next = pick(p.accounts);
          const addr = next ? next.address : null;
          if (addr !== (account && account.address)) { account = next; cb(addr); }
        });
      },
      async disconnect() { try { if (w.features[DISCONNECT]) await w.features[DISCONNECT].disconnect(); } catch (e) { /* the wallet may already be gone */ } account = null; }
    };
    return a;
  }

  // the older injected objects (Phantom's API, which Solflare and Backpack mostly follow)
  function fromInjected(id, name, p) {
    let address = null;
    const pk = (x) => (x && x.publicKey ? x.publicKey : p.publicKey);
    return {
      id: 'inj:' + id, name, icon: '', standard: false, canSend: typeof p.request === 'function' || typeof p.signAndSendTransaction === 'function',
      canSignIn: typeof p.signIn === 'function',
      get address() { return address; },
      // Phantom's own Sign In With Solana (as fromStandard's)
      async signIn(input) { const r = await p.signIn(input); return { address: r.address ? r.address.toString() : null, signedMessage: asBytes(r.signedMessage), signature: asBytes(r.signature) }; },
      async connect() { const r = await p.connect(); const k = pk(r); if (!k) throw new Error('The wallet didn’t share an account'); address = k.toString(); return address; },
      async signMessage(bytes) { const s = await p.signMessage(asBytes(bytes), 'utf8'); return asBytes(s && s.signature ? s.signature : s); },
      async signAndSend(msg) {
        if (typeof p.request !== 'function') throw new Error(name + ' can’t send transactions from this page. Try its latest version, or Phantom.');
        const r = await p.request({ method: 'signAndSendTransaction', params: { message: b58encode(msg) } });
        return typeof r.signature === 'string' ? r.signature : b58encode(r.signature);
      },
      watch(cb) {
        if (typeof p.on !== 'function') return () => {};
        const onAcct = (k) => { const a = k ? k.toString() : null; if (a !== address) { address = a; cb(a); } };
        const onDisc = () => { if (address) { address = null; cb(null); } };
        p.on('accountChanged', onAcct); p.on('disconnect', onDisc);
        return () => { if (typeof p.off === 'function') { p.off('accountChanged', onAcct); p.off('disconnect', onDisc); } else if (typeof p.removeListener === 'function') { p.removeListener('accountChanged', onAcct); p.removeListener('disconnect', onDisc); } };
      },
      async disconnect() { try { if (typeof p.disconnect === 'function') await p.disconnect(); } catch (e) { /* ignore */ } address = null; }
    };
  }

  // Listens for Wallet Standard wallets from the moment it's made (make it as the page loads), and lists every
  // wallet the page can use, a registered one before an injected one of the same name.
  function createRegistry(win) {
    const std = [];
    const subs = new Set();
    const api = Object.freeze({
      register(...wallets) {
        for (const w of wallets) if (w && !std.includes(w)) std.push(w);
        subs.forEach((f) => { try { f(); } catch (e) { /* a listener's problem */ } });
        return () => { for (const w of wallets) { const i = std.indexOf(w); if (i >= 0) std.splice(i, 1); } };
      }
    });
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('wallet-standard:register-wallet', (ev) => { try { ev.detail(api); } catch (e) { /* a broken wallet */ } });
      try {
        const Ev = win.CustomEvent || (typeof CustomEvent !== 'undefined' ? CustomEvent : null);
        if (Ev) win.dispatchEvent(new Ev('wallet-standard:app-ready', { detail: api }));
      } catch (e) { /* no events here */ }
    }
    return {
      api,
      onChange(f) { subs.add(f); return () => subs.delete(f); },
      list() {
        const out = [], seen = new Set();
        const norm = (n) => String(n || '').toLowerCase().replace(/\s+wallet$/, '').trim();
        for (const w of std) if (usableStandard(w) && !seen.has(norm(w.name))) { seen.add(norm(w.name)); out.push(fromStandard(w)); }
        const inj = [];
        if (win) {
          const ph = (win.phantom && win.phantom.solana) || (win.solana && win.solana.isPhantom ? win.solana : null);
          if (ph) inj.push(['phantom', 'Phantom', ph]);
          if (win.solflare && win.solflare.isSolflare !== false) inj.push(['solflare', 'Solflare', win.solflare]);
          if (win.backpack && (win.backpack.solana || win.backpack.connect)) inj.push(['backpack', 'Backpack', win.backpack.solana || win.backpack]);
        }
        for (const [id, name, p] of inj) if (!seen.has(norm(name)) && typeof p.connect === 'function' && typeof p.signMessage === 'function') { seen.add(norm(name)); out.push(fromInjected(id, name, p)); }
        return out;
      }
    };
  }

  return { b58encode, b58decode, chainId, wireTx, explorerTx, isMobile, deepLinks, friendly, createRegistry, fromStandard, fromInjected };
});
