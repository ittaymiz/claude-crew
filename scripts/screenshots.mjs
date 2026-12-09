// Retake the README screenshots from demo data.
//   1. DEMO=1 PORT=4399 node server.js
//   2. node scripts/screenshots.mjs            (writes docs/screenshots/*.png)
// Drives headless Chrome over its debugging protocol. No npm packages needed (Node 22+ for WebSocket).
// Set CHROME to your Chrome binary if it is not in the default macOS place.
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const OUT = process.argv[2] || new URL('../docs/screenshots', import.meta.url).pathname;
const URL_ = process.env.DEMO_URL || 'http://127.0.0.1:4399/';
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
mkdirSync(OUT, { recursive: true });
const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=9333', '--user-data-dir=' + mkdtempSync(join(tmpdir(), 'crew-shots-')), '--hide-scrollbars', 'about:blank',
], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let targets = [];
for (let i = 0; i < 40 && !targets.some((t) => t.type === 'page'); i++) {
  await sleep(500);
  try { targets = await (await fetch('http://127.0.0.1:9333/json')).json(); } catch {}
}
const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let seq = 0; const waits = new Map();
ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (waits.has(d.id)) { waits.get(d.id)(d); waits.delete(d.id); } });
const cdp = (method, params = {}) => new Promise((r) => { const id = ++seq; waits.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expr) => (await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;

async function size(w, h) { await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: false }); }
async function shot(name, clip) {
  const p = { format: 'png', captureBeyondViewport: true };
  if (clip) p.clip = { ...clip, scale: 1 };
  const r = await cdp('Page.captureScreenshot', p);
  writeFileSync(`${OUT}/${name}.png`, Buffer.from(r.result.data, 'base64'));
  console.log('saved', name);
}
// box of an element (page coordinates), with padding
const box = (sel, pad = 12) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const b = e.getBoundingClientRect();
  return { x: Math.max(0, b.left + scrollX - ${pad}), y: Math.max(0, b.top + scrollY - ${pad}), width: b.width + ${pad * 2}, height: b.height + ${pad * 2} }; })()`);
const freeze = () => js(`(() => { const s = document.createElement('style'); s.textContent = '*,*::before,*::after{animation:none!important;transition:none!important} #toasts{display:none!important}'; document.head.appendChild(s); })()`);

await cdp('Page.enable'); await cdp('Runtime.enable');
await size(1600, 1000);
await cdp('Page.navigate', { url: URL_ });
await sleep(2500);
await js(`localStorage.clear(); localStorage.setItem('soundMode', JSON.stringify('off')); location.reload()`);
await sleep(2500);
await freeze();


// 3. your turn section
await shot('your-turn', await box('#yourturn', 6));
// 4. the feature-team card
const wfCard = await js(`[...document.querySelectorAll('section.sc')].find((e) => e.textContent.includes('Saved carts'))?.id`);
await shot('workflow-card', await box('#' + wfCard));
// 5. the helpers card
const helpCard = await js(`[...document.querySelectorAll('section.sc')].find((e) => e.textContent.includes('search slow'))?.id`);
await shot('helpers-card', await box('#' + helpCard));
// 6. the goal card
const goalCard = await js(`[...document.querySelectorAll('section.sc')].find((e) => e.textContent.includes('Order export'))?.id`);
await shot('goal-card', await box('#' + goalCard));

// 7. fold both asks for later, then the overview and the full board
await js(`document.querySelector('[data-later][data-on="1"]').click()`); await sleep(500);
await js(`document.querySelector('[data-later][data-on="1"]').click()`); await sleep(500); await freeze();
await shot('later', await box('#yourturn', 6));
await shot('overview', { x: 0, y: 0, width: 1600, height: 1000 });
await js(`window.scrollTo(0, 0)`);

// 8. transcript drawer
await js(`document.querySelector('.ar[data-file]').click()`); await sleep(1200); await freeze();
await shot('transcript', { x: 0, y: 0, width: 1600, height: 1000 });
await js(`document.getElementById('dclose').click()`); await sleep(300);

// 9. detailed view
await js(`document.getElementById('viewBtn').click()`); await sleep(700); await freeze();
await shot('detailed-view', { x: 0, y: 0, width: 1600, height: 1400 });
await js(`document.getElementById('viewBtn').click()`); await sleep(300);

// 10. goals tab
await js(`document.querySelector('.tabs button[data-tab="goals"]').click()`); await sleep(900); await freeze();
const gh = Math.min(1600, await js('document.documentElement.scrollHeight'));
await shot('goals', { x: 0, y: 0, width: 1600, height: gh });

ws.close(); chrome.kill();
