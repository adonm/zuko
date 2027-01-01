// Zero-dependency Chromium WebRTC E2E driver over the Chrome DevTools Protocol.
// Requires Node >= 22 (global WebSocket, fetch).
// Usage: node scripts/e2e_browser.mjs <mode:test|gamescope> <baseUrl> <pairToken>
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function findChrome() {
  if (process.env.CHROMIUM_BIN && fs.existsSync(process.env.CHROMIUM_BIN)) return process.env.CHROMIUM_BIN;
  const candidates = [];
  const pwDir = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(pwDir)) {
    for (const entry of fs.readdirSync(pwDir).sort().reverse()) {
      if (entry.startsWith('chromium-')) candidates.push(path.join(pwDir, entry, 'chrome-linux64', 'chrome'));
      if (entry.startsWith('chromium_headless_shell-')) {
        candidates.push(path.join(pwDir, entry, 'chrome-linux', 'headless_shell'));
      }
    }
  }
  for (const name of ['chromium', 'chromium-browser', 'google-chrome']) {
    try {
      const p = execSync(`command -v ${name}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
      if (p) candidates.push(p);
    } catch {}
  }
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error('Chromium not found; set CHROMIUM_BIN');
}

const CHROME = findChrome();
const mode = process.argv[2] || 'test';
const baseUrl = process.argv[3];
const token = process.argv[4];
const viaHash = process.argv[5] === 'hash';
if (!baseUrl || !token) {
  console.error('usage: node scripts/e2e_browser.mjs <mode> <baseUrl> <pairToken> [hash]');
  process.exit(2);
}
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zuko-chrome-e2e-'));

const chrome = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--disable-gpu-sandbox', '--disable-dev-shm-usage',
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--autoplay-policy=no-user-gesture-required',
  '--window-size=1280,800',
  `--user-data-dir=${profileDir}`,
  '--remote-debugging-port=0',
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

const wsUrl = await new Promise((resolve, reject) => {
  let errBuf = '';
  const t = setTimeout(() => reject(new Error(`chrome DevTools timeout: ${errBuf}`)), 20000);
  chrome.stderr.on('data', (d) => {
    errBuf += d.toString();
    const m = errBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) { clearTimeout(t); resolve(m[1]); }
  });
  chrome.on('exit', (code) => { clearTimeout(t); reject(new Error(`chrome exited ${code}: ${errBuf}`)); });
});

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let nextId = 1;
const pending = new Map();
const logs = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
  } else if (msg.method === 'Runtime.consoleAPICalled') {
    const txt = (msg.params.args || []).map(a => (a.value !== undefined ? String(a.value) : (a.description || ''))).join(' ');
    logs.push(`[${msg.params.type}] ${txt}`);
  } else if (msg.method === 'Runtime.exceptionThrown') {
    logs.push(`[exception] ${String((msg.params.exceptionDetails.exception && msg.params.exceptionDetails.exception.description) || msg.params.exceptionDetails.text)}`);
  }
};

function cdp(method, params = {}, sessionId = undefined, timeoutMs = 60000) {
  const id = nextId++;
  const p = new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, timeoutMs);
    pending.set(id, {
      resolve: (v) => { clearTimeout(t); resolve(v); },
      reject: (e) => { clearTimeout(t); reject(e); },
    });
  });
  ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
  return p;
}

let sid;
async function evalJs(expression, timeoutMs = 60000) {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid, timeoutMs);
  if (r.exceptionDetails) {
    const desc = (r.exceptionDetails.exception && (r.exceptionDetails.exception.description || r.exceptionDetails.exception.value)) || r.exceptionDetails.text;
    throw new Error(`eval failed: ${desc}`);
  }
  return r.result.value;
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(label, fn, timeoutMs = 30000, intervalMs = 200) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try { const v = await fn(); if (v) return v; last = v; } catch (e) { last = e.message; }
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timeout: ${label} last=${JSON.stringify(last)}`);
}

let failed = false;
try {
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
  ({ sessionId: sid } = await cdp('Target.attachToTarget', { targetId, flatten: true }));
  await cdp('Runtime.enable', {}, sid);
  await cdp('Page.enable', {}, sid);
  const navUrl = viaHash ? baseUrl.replace(/\/+$/, '') + '/#' + token : baseUrl;
  await cdp('Page.navigate', { url: navUrl }, sid);
  await waitFor('zukoTest ready', () => evalJs("typeof window.zukoTest === 'object'"), 20000);
  const env = await evalJs('({ secure: window.isSecureContext, subtle: !!crypto.subtle, ds: typeof DecompressionStream })');
  if (!env.secure || !env.subtle || env.ds !== 'function') throw new Error(`insecure/incomplete browser env: ${JSON.stringify(env)}`);

  if (!viaHash) {
    await evalJs(`(() => {
      window.__pairDone = false;
      window.__pairErr = '';
      window.zukoTest.pairAndConnect(${JSON.stringify(token)}, 'browser-e2e')
        .catch(e => { window.__pairErr = String((e && e.message) || e); })
        .finally(() => { window.__pairDone = true; });
      return true;
    })()`);
  }
  await waitFor('pair + attach', async () => {
    const r = await evalJs("({ done: window.__pairDone, err: window.__pairErr, pe: (document.getElementById('pair-error')||{}).textContent || '', st: window.zukoTest.getState() })");
    if (r.err) throw new Error(`pair threw: ${r.err}`);
    if (r.pe) throw new Error(`pair-error UI: ${r.pe}`);
    return r.st.attached ? true : null;
  }, 60000, 400);
  await evalJs('window.zukoTest.waitForAttached(30000).then(() => true)', 35000);
  let st = await evalJs('window.zukoTest.getState()');
  console.log('attached:', JSON.stringify({ attached: st.attached, isOwner: st.isOwner, termConnected: st.termConnected, path: st.path }));
  if (!st.attached || !st.termConnected) throw new Error('not attached');

  const marker = `BROWSER_TERM_OK_${Math.floor(Math.random() * 1e9)}`;
  await evalJs(`window.zukoTest.sendTermText(${JSON.stringify(`echo ${marker}\r`)}); true`);
  await waitFor('terminal marker', async () => {
    const s = await evalJs('window.zukoTest.getState()');
    const re = new RegExp(`(?:\\r\\n|\\n|\\r)${marker}(?:\\r\\n|\\n|\\r)`);
    return re.test(s.termTail) ? true : null;
  }, 20000, 250);
  await sleep(300);
  const termColors = await evalJs(`(() => {
    const c = document.getElementById('term-canvas');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, Math.min(c.width, 400), Math.min(c.height, 200)).data;
    const set = new Set();
    for (let i = 0; i < d.length; i += 4) set.add(d[i] + ',' + d[i + 1] + ',' + d[i + 2]);
    return set.size;
  })()`);
  if (termColors < 2) throw new Error('terminal canvas blank');
  console.log(`terminal verified (${marker}, canvas colors=${termColors})`);

  await evalJs('window.zukoTest.openDesktop(); true');
  await waitFor('desktop frames decoded to canvas', async () => {
    const s = await evalJs('window.zukoTest.getState()');
    if (s.deskConnected && s.deskFrameW > 0 && s.deskFrameH > 0) {
      const px = await evalJs(`(() => {
        const c = document.getElementById('desktop-canvas');
        if (!c || !c.width) return 0;
        const ctx = c.getContext('2d');
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        const set = new Set();
        for (let i = 0; i < d.length; i += 16) set.add(d[i] + ',' + d[i + 1] + ',' + d[i + 2]);
        return set.size;
      })()`);
      if (px > 1) return s;
    }
    return null;
  }, 45000, 400);
  st = await evalJs('window.zukoTest.getState()');
  console.log(`desktop verified: ${st.deskFrameW}x${st.deskFrameH} hud="${st.desktopHud}"`);
  if (mode === 'gamescope' && !st.desktopHud.includes('gamescope')) {
    throw new Error(`expected gamescope backend in HUD, got ${st.desktopHud}`);
  }

  await evalJs('window.zukoTest.closeDesktop(); true');
  await sleep(800);
  st = await evalJs('window.zukoTest.getState()');
  if (st.deskConnected || !st.termConnected) throw new Error('bad state after closeDesktop');

  await evalJs('window.zukoTest.disconnect(); true');
  await sleep(800);
  st = await evalJs('window.zukoTest.getState()');
  if (!st.landing) throw new Error('did not return to landing');

  await evalJs('window.zukoTest.connectSaved().then(() => window.zukoTest.waitForAttached(25000)).then(() => true)', 35000);
  st = await evalJs('window.zukoTest.getState()');
  if (!st.attached || !st.termConnected) throw new Error('reconnect failed');
  await evalJs('window.zukoTest.disconnect(); true');
  await sleep(500);

  const errs = logs.filter(l => l.startsWith('[error]') || l.startsWith('[exception]'));
  if (errs.length) {
    console.error(errs.slice(0, 15).join('\n'));
    throw new Error(`browser had ${errs.length} console errors`);
  }
  console.log(`BROWSER_E2E_${mode.toUpperCase()}_PASS (lastOffset=${st.lastOffset})`);
} catch (e) {
  failed = true;
  console.error('E2E FAILED:', (e && e.stack) || e);
  console.error(logs.slice(-40).join('\n'));
} finally {
  try { ws.close(); } catch {}
  chrome.kill('SIGKILL');
  try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
}
process.exit(failed ? 1 : 0);