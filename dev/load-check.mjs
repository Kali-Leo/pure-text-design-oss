import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'ptd-load-'));
const port = 9300 + Math.floor(Math.random() * 400);
const chrome = spawn('google-chrome', ['--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + prof, 'about:blank'], { stdio: 'ignore' });
const sleep = t => new Promise(r => setTimeout(r, t));
let list = null;
for (let i = 0; i < 30 && !list; i++) { await sleep(300); list = await fetch(`http://127.0.0.1:${port}/json`).then(r => r.json()).catch(() => null); }
const ws = new WebSocket(list.find(t => t.type === 'page').webSocketDebuggerUrl);
await new Promise(r => ws.onopen = r);
let n = 0; const pend = {}, errs = [];
ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id && pend[d.id]) { pend[d.id](d); delete pend[d.id]; } if (d.method === 'Runtime.exceptionThrown') errs.push((d.params.exceptionDetails.exception || {}).description || d.params.exceptionDetails.text); };
const send = (method, params = {}) => new Promise(r => { const id = ++n; pend[id] = r; ws.send(JSON.stringify({ id, method, params })); });
await send('Runtime.enable');
await send('Page.navigate', { url: 'http://127.0.0.1:47833/' });
await sleep(3000);
const ok = (await send('Runtime.evaluate', { expression: 'typeof window.__ptdStart', returnByValue: true })).result.result.value;
ws.close(); chrome.kill();
setTimeout(() => fs.rmSync(prof, { recursive: true, force: true }), 500);
if (errs.length) { console.log('Editor startup failed:\n' + errs.map(e => String(e).split('\n').slice(0, 3).join('\n')).join('\n')); process.exit(1); }
if (ok !== 'function') { console.log('Editor did not start'); process.exit(1); }
