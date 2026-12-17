// Inline everything into one self-contained HTML file.
//   node build.cjs                 -> dist/index.html (demo SOL)
//   SERVER_URL=/ NETWORK=devnet node build.cjs -> dist/index.server.html, served by server/server.mjs
//   SOL_ICON=path/to/sol.svg node build.cjs   -> also show that icon next to SOL amounts
// The pages players load (the root index.html that GitHub Pages serves, and dist/index.server.html) are built without
// code comments or indentation, which are about a quarter of what a phone downloads; dist/index.html, the claude.ai demo, keeps them,
// so tools/split_build.py can still turn it back into src/. Only comments and indentation go: slimJs() keeps every other character,
// and its output parses to exactly the same program (checked with a full JS parser on src/ and older versions).
const fs = require('fs');
const path = require('path');

// ------------------------------------------------------------ comment stripping for the served pages
const KW = new Set(['return','typeof','case','do','else','in','of','new','delete','void','throw','instanceof','yield','await']);
function slimJs(src) {
  const done = []; let cur = '', i = 0, n = src.length;
  const emit = (t) => { const k = t.lastIndexOf('\n'); if (k < 0) { cur += t; return; } done.push(cur, t.slice(0, k + 1)); cur = t.slice(k + 1); };
  const stack = [];           // template nesting: depth of ${ braces per open template
  let last = '';              // last significant token kind: 'id','num','str','punc:x','kw','re'
  const regexOK = () => last === '' || last === 'kw' || (last.startsWith('punc:') && !/^punc:[)\]}]$/.test(last));
  const lineStart = () => /^[ \t]*$/.test(cur);
  const dropLine = () => {    // a comment alone on its line: drop the line's indentation and its newline
    cur = '';
    if (src[i] === '\n') i++;
  };
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') {
      const alone = lineStart();
      let j = src.indexOf('\n', i); if (j < 0) j = n;
      i = j;
      if (alone) dropLine(); else cur = cur.replace(/[ \t]+$/, '');
      continue;
    }
    if (c === '/' && d === '*') {
      const alone = lineStart();
      let j = src.indexOf('*/', i + 2); if (j < 0) throw new Error('unclosed comment');
      const body = src.slice(i, j + 2); i = j + 2;
      const after = src.slice(i).match(/^[ \t]*(\n|$)/);
      if (alone && after) { i += after[0].length - (after[1] ? 1 : 0); dropLine(); }
      else if (body.includes('\n')) { cur = cur.replace(/[ \t]+$/, ''); emit('\n'); } else emit(' ');
      continue;
    }
    if (c === '\'' || c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== c) { if (src[j] === '\\') j++; if (src[j] === '\n') throw new Error('newline in string at ' + i); j++; }
      emit(src.slice(i, j + 1)); i = j + 1; last = 'str'; continue;
    }
    if (c === '`' || (c === '}' && stack.length && stack[stack.length - 1] === 0)) {
      if (c === '}') stack.pop();
      let j = i + 1;
      for (;;) {
        if (j >= n) throw new Error('unclosed template at ' + i);
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '`') { emit(src.slice(i, j + 1)); i = j + 1; last = 'str'; break; }
        if (src[j] === '$' && src[j + 1] === '{') { emit(src.slice(i, j + 2)); i = j + 2; stack.push(0); last = 'punc:{'; break; }
        j++;
      }
      continue;
    }
    if (c === '/' && regexOK()) {
      let j = i + 1, cls = false;
      while (j < n) {
        const e = src[j];
        if (e === '\\') { j += 2; continue; }
        if (e === '\n') throw new Error('newline in regex at ' + i);
        if (cls) { if (e === ']') cls = false; }
        else if (e === '[') cls = true;
        else if (e === '/') break;
        j++;
      }
      j++; while (j < n && /[a-z]/i.test(src[j])) j++;
      emit(src.slice(i, j)); i = j; last = 're'; continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i; while (j < n && /[\w$]/.test(src[j])) j++;
      const w = src.slice(i, j); emit(w); i = j;
      last = KW.has(w) && src[i - w.length - 1] !== '.' ? 'kw' : 'id'; continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(d))) {
      let j = i; while (j < n && /[\w.]/.test(src[j])) j++;
      emit(src.slice(i, j)); i = j; last = 'num'; continue;
    }
    if (c === ' ' || c === '\t') { if (cur !== '') emit(c); i++; continue; }   // indentation goes too
    if (c === '\n') { cur = cur.replace(/[ \t]+$/, ''); emit(c); i++; continue; }
    if (/\s/.test(c)) { emit(c); i++; continue; }
    if (stack.length) { if (c === '{') stack[stack.length - 1]++; else if (c === '}') stack[stack.length - 1]--; }
    emit(c); i++; last = 'punc:' + c;
  }
  return done.join('') + cur;
}
// CSS: drop /* comments */ outside strings (a CSS comment is no token at all, so nothing takes its place).
const slimCss = (css) => css.replace(/("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\/\*[\s\S]*?\*\//g, (m, str) => str || '')
  .replace(/^[ \t]+|[ \t]+$/gm, '').replace(/\n{2,}/g, '\n');
// The page's markup: drop <!-- comments --> and the blank lines they leave.
const slimHtml = (h) => h.replace(/[ \t]*<!--[\s\S]*?-->[ \t]*\n?/g, '');
module.exports = { slimJs, slimCss, slimHtml };
if (require.main !== module) return;
const r = (f) => fs.readFileSync(path.join(__dirname, 'src', f), 'utf8');
const cfg = { serverUrl: process.env.SERVER_URL || null, network: process.env.NETWORK || 'devnet', demoStart: 10, minBet: 0.001, maxBet: 100 };
// Optional SOL token icon shown next to amounts: put the official asset at src/sol-icon.svg (or .png/.webp),
// or point SOL_ICON at it. It is inlined as a data URI so the single-file build stays self-contained.
const iconFile = process.env.SOL_ICON ? path.resolve(process.env.SOL_ICON)
  : ['sol-icon.svg', 'sol-icon.png', 'sol-icon.webp'].map((f) => path.join(__dirname, 'src', f)).find((f) => fs.existsSync(f));
if (iconFile) {
  const mime = { '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp' }[path.extname(iconFile).toLowerCase()];
  if (!mime) throw new Error('SOL icon must be .svg, .png or .webp');
  cfg.solIconUrl = 'data:' + mime + ';base64,' + fs.readFileSync(iconFile).toString('base64');
}
// The display font (src/fonts, see OFL.txt there) is inlined as a data URI too. A comment keeps its file name, so
// tools/split_build.py can turn a build back into src/fonts.
// An unclosed block in style.css doesn't break the build, it quietly swallows every rule after it (a lost "}" after
// a merge once left the last blocks inside a mouse-only @media, so phones never got them). Refuse to build that.
{
  const bare = r('style.css').replace(/\/\*[\s\S]*?\*\//g, '').replace(/"[^"\n]*"|'[^'\n]*'/g, '');
  let depth = 0, line = 1, bad = 0;
  for (const ch of bare) {
    if (ch === '\n') line++;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth < 0) { bad = line; break; }
  }
  if (bad || depth) throw new Error('src/style.css: ' + (bad ? 'a "}" with no block to close' : depth + ' block(s) never closed') + ' — check the braces, usually after a merge');
}
const style = r('style.css').replace(/url\("fonts\/([\w.-]+\.woff2)"\)/g, (m, f) =>
  '/*fonts/' + f + '*/url("data:font/woff2;base64,' + fs.readFileSync(path.join(__dirname, 'src', 'fonts', f)).toString('base64') + '")');
let html = r('index.html');
const parts = {
  '/*@@STYLE@@*/': style,
  '/*@@CONFIG@@*/': 'window.SOL_DUNK_CONFIG = ' + JSON.stringify(cfg) + ';',
  '/*@@ENGINE@@*/': r('engine.cjs'),
  '/*@@PAYTABLE@@*/': r('paytable.cjs'),
  '/*@@BOT@@*/': r('bot.cjs'),
  '/*@@POTS@@*/': r('pots.cjs'),
  '/*@@MISSIONS@@*/': r('missions.cjs'),
  '/*@@TROPHIES@@*/': r('trophies.cjs'),
  '/*@@SPECIAL@@*/': r('special.cjs'),
  '/*@@DUEL@@*/': r('duel.cjs'),
  '/*@@LEVELS@@*/': r('levels.cjs'),
  '/*@@WALLET@@*/': r('wallet.cjs'),
  '/*@@GAME@@*/': r('game.js')
};
let lean = slimHtml(html);    // the same page without comments, for players (see the top of this file)
for (const [k, v] of Object.entries(parts)) {
  if (v.includes('</script')) throw new Error(k + ' contains a closing script tag');
  html = html.replace(k, () => v);
  const sv = k === '/*@@STYLE@@*/' ? slimCss(v) : k === '/*@@CONFIG@@*/' ? v : slimJs(v);
  if (k !== '/*@@STYLE@@*/') new (require('vm').Script)(sv, { filename: k });   // refuse to write a page that wouldn't parse
  lean = lean.replace(k, () => sv);
}
fs.mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
const out = path.join(__dirname, 'dist', cfg.serverUrl ? 'index.server.html' : 'index.html');
fs.writeFileSync(out, cfg.serverUrl ? lean : html);
// The demo build without comments is the repo's root index.html, so GitHub Pages (main branch, root folder) serves it.
if (!cfg.serverUrl) fs.writeFileSync(path.join(__dirname, 'index.html'), lean);
console.log('wrote', out, ((cfg.serverUrl ? lean : html).length / 1024).toFixed(1) + ' KB', cfg.serverUrl ? '(server: ' + cfg.serverUrl + ')' : '(demo; index.html ' + (lean.length / 1024).toFixed(1) + ' KB)');
