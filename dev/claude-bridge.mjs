import http from 'node:http';
import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dns from 'node:dns';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { aiPromptParts, aiParse, MCP_KINDS } from './ai-core.mjs';
import { neonBackend, turnstileKeys } from './neon.mjs';
import { traceMaterial } from './trace.mjs';

if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  const child = spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit', env: Object.assign({}, process.env, { NODE_USE_ENV_PROXY: '1' }) });
  child.on('exit', code => process.exit(code || 0));
  await new Promise(() => {});
}

const PORT = 47833, MAX = Infinity, TIMEOUT = 20 * 60000;
const MODEL = ['--model', 'sonnet'];
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'ptd-bridge-'));
let running = 0;
const queue = [];

function mcpArgs() {
  const list = mcpList(true);
  if (!list.length) return null;
  const cfg = { mcpServers: {} };
  for (const m of list) cfg.mcpServers[m.id] = Object.assign({ type: 'http', url: m.url }, m.token ? { headers: { Authorization: 'Bearer ' + m.token } } : {});
  const file = path.join(WORK, 'mcp.json');
  fs.writeFileSync(file, JSON.stringify(cfg), { mode: 0o600 });

  return ['--restricted', '--strict-mcp-config', '--mcp-config', file, '--allowedTools', ...list.map(m => 'mcp__' + m.id)];
}

const USAGE = path.join(os.homedir(), '.local/share/pure-text-design-oss/ai-usage.jsonl');

function runClaude(job) {
  return new Promise(resolve => {
    const extra = job.mcp && mcpArgs();
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--no-session-persistence', '--tools', '', ...(extra || ['--safe-mode']), ...MODEL];
    let sysFile = null;
    if (job.fixed) { sysFile = path.join(WORK, `sys-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.txt`); fs.writeFileSync(sysFile, job.fixed); args.push('--append-system-prompt-file', sysFile); }
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key === 'NEON_API_KEY' || key.startsWith('PTD_NEON_')) delete env[key];
    const p = spawn('claude', args, { cwd: WORK, env });
    let buf = '', err = '', result = null, began = false;
    const begin = ok => { if (began) return; began = true; job.started && job.started(ok); };
    const timer = setTimeout(() => p.kill('SIGTERM'), TIMEOUT);
    p.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch (e) { continue; }
        if (ev.type === 'stream_event' && ev.event && ev.event.type === 'message_start') begin(true);
        else if (ev.type === 'result') result = ev;
      }
    });
    p.stderr.on('data', d => err += d);
    p.on('close', code => {
      clearTimeout(timer);
      if (sysFile) try { fs.unlinkSync(sysFile); } catch (e) {}
      begin(false);
      if (result && typeof result.result === 'string') resolve({ code: result.is_error && !code ? 1 : code, out: result.result, err, usage: result.usage || null, cost: result.total_cost_usd, models: result.modelUsage || null });
      else resolve({ code: code || 1, out: buf, err });
    });
    p.on('error', e => { clearTimeout(timer); if (sysFile) try { fs.unlinkSync(sysFile); } catch (e2) {} begin(false); resolve({ code: -1, out: '', err: String(e) }); });
    p.stdin.end(job.text);
  });
}

const warm = new Map(), warming = new Set();
const keyOf = fixed => fixed ? crypto.createHash('sha1').update(fixed).digest('hex') : '';
function pump() {
  for (let i = 0; i < queue.length && running < MAX;) {
    const job = queue[i], key = keyOf(job.fixed);
    if (key && warming.has(key)) { i++; continue; }
    queue.splice(i, 1);
    running++;
    const first = !!key && !(warm.has(key) && Date.now() - warm.get(key) < 50 * 60000);
    if (first) warming.add(key);
    const started = ok => { if (!first || !warming.has(key)) return; warming.delete(key); if (ok) warm.set(key, Date.now()); pump(); };
    runClaude(Object.assign({}, job, { started })).then(r => { running--; started(false); job.done(r); pump(); });
  }
}

const CLOUD = path.join(os.homedir(), '.local/share/pure-text-design-oss/cloud');
const CTX = new AsyncLocalStorage();
const PID = () => (CTX.getStore() || {}).pid || '';
const pidOf = req => String(req.headers['x-ptd-project'] || '').replace(/[^\w-]/g, '').slice(0, 40);
const PDIR = (pid = PID()) => pid ? path.join(CLOUD, 'p', pid) : CLOUD;
const SHARE = path.join(os.homedir(), '.local/share/pure-text-design-oss');

const neonPlatform = () => process.env.PTD_NEON_ORG_FREE ? { tier: 'free', org: process.env.PTD_NEON_ORG_FREE } : null;
const neonKeyFor = tier => (tier === 'paid' ? process.env.PTD_NEON_KEY_PAID : tier === 'free' ? process.env.PTD_NEON_KEY_FREE : '') || neonKey();
function neonKey() { return process.env.NEON_API_KEY || ''; }
const backends = new Map();

const N = (pid = PID()) => { if (!backends.has(pid)) backends.set(pid, neonBackend({ pdir: () => PDIR(pid), apiKey: neonKeyFor, platform: neonPlatform, connEnv: envAll, authSettings: () => ((opsRead(pid).abuse || {}).items || {}).auth || {}, log: m => console.log(`[${new Date().toLocaleTimeString()}] ${m}`) })); return backends.get(pid); };
const FNDIR = () => path.join(PDIR(), 'functions'), MIGDIR = () => path.join(PDIR(), 'migrations');

const SECF = path.join(SHARE, 'secrets.json'), MCPF = path.join(SHARE, 'mcp.json');
const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
const writeJ = (f, v) => { fs.mkdirSync(SHARE, { recursive: true }); fs.writeFileSync(f, JSON.stringify(v), { mode: 0o600 }); fs.chmodSync(f, 0o600); };
const secrets = () => readJ(SECF, {});
function envAll() { const out = {}; for (const c of Object.values(secrets())) Object.assign(out, c.env || {}); return out; }
async function pushSecrets(removed = []) {
  if (!N().status().running) return;
  await N().pushEnv(envAll());
}
const ENVNAME = /^[A-Z][A-Z0-9_]{1,60}$/;
async function connectorSet(q) {
  const id = String(q.id || ''), env = {};
  if (!/^[a-z0-9-]{1,40}$/.test(id)) return { ok: false };
  for (const [k, v] of Object.entries(q.env || {})) if (ENVNAME.test(k) && !/^SUPABASE_/.test(k) && typeof v === 'string' && v.trim()) env[k] = v.trim();
  if (!Object.keys(env).length) return { ok: false };
  const all = secrets();
  if (all[id] && !id.startsWith('custom')) Object.assign(env, Object.assign({}, all[id].env, env));
  const pend = readJ(PENDF, {});
  if (KEYGEN[id] && pend[id] && !env[KEYGEN[id]]) { env[KEYGEN[id]] = pend[id]; delete pend[id]; writeJ(PENDF, pend); }
  all[id] = Object.assign({ env }, q.name ? { name: String(q.name).slice(0, 60) } : {}, q.base ? { base: String(q.base).slice(0, 300) } : {});
  writeJ(SECF, all);
  try { await pushSecrets(); } catch (e) { return { ok: false, error: String(e.message).slice(0, 300) }; }
  return { ok: true };
}

const PENDF = path.join(SHARE, 'keys-pending.json'), KEYGEN = { appleads: 'APPLE_ADS_PRIVATE_KEY' };
function keyGen(id) {
  const env = KEYGEN[id];
  if (!env) return { ok: false };
  const pend = readJ(PENDF, {}), have = ((secrets()[id] || {}).env || {})[env] || pend[id];
  const pem = have || crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  if (!have) { pend[id] = pem; writeJ(PENDF, pend); }
  return { ok: true, pub: crypto.createPublicKey(pem.replace(/\\n/g, '\n')).export({ type: 'spki', format: 'pem' }) };
}
async function connectorDrop(id) {
  const all = secrets(), gone = Object.keys((all[id] || {}).env || {});
  delete all[id];
  writeJ(SECF, all);
  try { await pushSecrets(gone); } catch (e) {}
  return { ok: true };
}

const connectorsOut = () => Object.fromEntries(Object.entries(secrets()).map(([id, c]) => [id, { env: Object.keys(c.env || {}), name: c.name || '', base: c.base || '' }]));

const mcpList = withToken => readJ(MCPF, []).map(m => withToken ? m : { id: m.id, name: m.name, url: m.url, auth: !!m.token });
function mcpAdd(q) {
  const url = String(q.url || '').trim();
  if (!/^https?:\/\/\S+$/.test(url)) return { ok: false };
  const name = String(q.name || '').trim().slice(0, 60) || new URL(url).hostname;
  const list = readJ(MCPF, []), id = (name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'mcp').slice(0, 30) + '_' + Math.random().toString(36).slice(2, 6);
  list.push(Object.assign({ id, name, url }, q.token && String(q.token).trim() ? { token: String(q.token).trim() } : {}));
  writeJ(MCPF, list);
  return { ok: true, list: mcpList() };
}
function mcpDrop(id) { writeJ(MCPF, readJ(MCPF, []).filter(m => m.id !== id)); return { ok: true, list: mcpList() }; }

async function mcpRegistry(q) {
  const base = /^https:\/\/\S+$/.test(q.registry || '') ? q.registry.replace(/\/+$/, '') : 'https://registry.modelcontextprotocol.io';
  const u = new URL(base + '/v0/servers');
  u.searchParams.set('limit', '40');
  if (q.search) u.searchParams.set('search', String(q.search).slice(0, 80));
  if (q.cursor) u.searchParams.set('cursor', String(q.cursor));
  const r = await fetch(u, { signal: AbortSignal.timeout(20000) });
  const j = await r.json();
  const items = (j.servers || []).map(x => x.server || x).map(s => ({ name: s.name, title: s.title || '', description: (s.description || '').slice(0, 200), url: ((s.remotes || []).find(m => /http/.test(m.type || m.transport_type || '')) || {}).url || '' }));
  return { items, cursor: (j.metadata || {}).nextCursor || (j.metadata || {}).next_cursor || null };
}

const rows = sql => N().rows(sql);
let cloudBusy = null;
async function cloudStatus() { const st = N().status(); return Object.assign(st, st.running ? N().info('/cloud/auth') : {}); }

function cloudPower(on) {
  if (!on) return cloudStatus();
  if (cloudBusy) return cloudBusy;
  cloudBusy = N().ensure([APP]).then(() => cloudStatus()).catch(e => { console.log(`[${new Date().toLocaleTimeString()}] Backend not built yet: ${String(e.message).slice(0, 300)}`); return Object.assign(cloudStatus(), { error: String(e.message).slice(0, 300) }); }).finally(() => { cloudBusy = null; });
  return cloudBusy;
}
const fnList = () => N().fnList(), migList = () => N().migList();
const cloudSchema = async () => N().status().running ? N().schema() : null;
const cloudLook = q => N().look(q);
const rulesSrc = () => N().rulesSrc();

const proposals = new Map();

async function cloudApply(q) {
  const id = String(q.id || ''), p = proposals.get(id);
  if (!p) return { ok: false, error: 'gone' };
  const r = await N().apply(p, envAll(), { published: !!q.published, confirm: !!q.confirm });
  if (!r.review) proposals.delete(id);
  return r;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = `http://127.0.0.1:${PORT}`, APPDIR = path.join(HERE, '..', 'app');

const HOSTPORT = 47834, SITES = path.join(SHARE, 'sites');

const LANG_DIR = /^[a-zA-Z]{2,3}(?:-[A-Za-z0-9]{2,4})?$/, SITE_FILE = /^(?:[a-zA-Z]{2,3}(?:-[A-Za-z0-9]{2,4})?\/)?[a-zA-Z0-9_.-]{1,80}$/;
const siteFileOk = name => SITE_FILE.test(name) && !name.split('/').some(x => x.startsWith('.'));
const siteUrl = slug => `http://${slug}.localhost:${HOSTPORT}/`;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,40}[a-z0-9])?$/;
const siteMeta = slug => readJ(path.join(SITES, slug, '.site.json'), null);
function siteOwnerOk(slug, project) { const m = siteMeta(slug); return !m || m.project === project; }

async function publish(q) {
  const slug = String(q.slug || ''), project = String(q.project || '');
  if (!SLUG.test(slug) || !project || !q.files || typeof q.files !== 'object') return { ok: false, error: 'input' };
  if (!siteOwnerOk(slug, project)) return { ok: false, error: 'taken' };
  const dir = path.join(SITES, slug), tmp = dir + '.tmp-' + Date.now();
  fs.mkdirSync(tmp, { recursive: true });
  for (const [name, body] of Object.entries(q.files)) {
    if (!siteFileOk(name)) continue;
    const b64 = typeof body === 'object' && body && body.base64;
    fs.mkdirSync(path.dirname(path.join(tmp, name)), { recursive: true });
    fs.writeFileSync(path.join(tmp, name), b64 ? Buffer.from(body.base64, 'base64') : String(body));
  }
  const meta = Object.assign({}, siteMeta(slug) || {}, { project, at: Date.now(), ts: Array.isArray(q.ts) ? q.ts.map(String) : [] });
  fs.writeFileSync(path.join(tmp, '.site.json'), JSON.stringify(meta));
  const old = dir + '.old-' + Date.now();
  if (fs.existsSync(dir)) fs.renameSync(dir, old);
  fs.renameSync(tmp, dir);
  if (fs.existsSync(old)) fs.rmSync(old, { recursive: true, force: true });
  await syncOrigins(project);
  if (!q.files['og.png']) await ogShot(slug);
  console.log(`[${new Date().toLocaleTimeString()}] Published ${siteUrl(slug)}`);
  return { ok: true, url: siteUrl(slug) };
}
function ogShot(slug) {
  return new Promise(resolve => {
    const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'ptd-og-'));
    const p = spawn('google-chrome', ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${prof}`, '--window-size=1200,630', '--virtual-time-budget=4000', `--screenshot=${path.join(SITES, slug, 'og.png')}`, siteUrl(slug)], { stdio: 'ignore' });
    const done = () => { fs.rmSync(prof, { recursive: true, force: true }); resolve(); };
    const t = setTimeout(() => { p.kill('SIGKILL'); }, 40000);
    p.on('exit', () => { clearTimeout(t); done(); });
    p.on('error', () => { clearTimeout(t); done(); });
  });
}
function unpublish(q) {
  const slug = String(q.slug || '');
  if (!SLUG.test(slug) || !siteOwnerOk(slug, String(q.project || ''))) return { ok: false };
  fs.rmSync(path.join(SITES, slug), { recursive: true, force: true });
  return { ok: true };
}

const HOST_IP = process.env.PTD_HOST_IP || '';
const DOMAIN = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
function siteSave(slug, m) { fs.writeFileSync(path.join(SITES, slug, '.site.json'), JSON.stringify(m)); }

function originsOf(project) {
  const out = [APP];
  try { for (const slug of fs.readdirSync(SITES)) { const m = siteMeta(slug); if (!m || m.project !== project || !fs.existsSync(path.join(SITES, slug, 'index.html'))) continue; out.push(siteUrl(slug).replace(/\/$/, '')); for (const d of m.domains || []) if (d.status === 'live') out.push('https://' + d.name); } } catch (e) {}
  return out;
}
async function syncOrigins(project) { try { if (project && fs.existsSync(path.join(PDIR(project), 'neon.json'))) await N(project).setOrigins(originsOf(project)); } catch (e) { console.log(`[${new Date().toLocaleTimeString()}] No update on allowed login: ${String(e.message).slice(0, 200)}`); } }
const domainOut = m => (m.domains || []).map(d => ({ name: d.name, status: d.status, primary: !!d.primary, records: [{ type: 'A', host: d.name.split('.').length > 2 ? d.name.split('.').slice(0, -2).join('.') : '@', value: HOST_IP }, { type: 'TXT', host: '_ptd' + (d.name.split('.').length > 2 ? '.' + d.name.split('.').slice(0, -2).join('.') : ''), value: 'ptd_verify=' + d.token }] }));
function domainOwnerOf(name) {
  try { for (const slug of fs.readdirSync(SITES)) { const m = siteMeta(slug); if (m && (m.domains || []).some(d => d.name === name)) return slug; } } catch (e) {}
  return null;
}
async function domainCheck(d) {
  let txt = false, a = false;
  try { txt = (await dns.promises.resolveTxt('_ptd.' + d.name)).some(r => r.join('') === 'ptd_verify=' + d.token); } catch (e) {}
  try { a = !!HOST_IP && (await dns.promises.resolve4(d.name)).includes(HOST_IP); } catch (e) {}
  d.status = txt && a ? 'live' : txt ? 'setting' : 'verifying';
  d.checked = Date.now();
  return d;
}
async function domainOp(q) {
  const slug = String(q.slug || ''), m = SLUG.test(slug) ? siteMeta(slug) : null;
  if (!m || m.project !== q.project) return { ok: false, error: 'site' };
  m.domains = m.domains || [];
  const name = String(q.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (q.op === 'add') {
    if (!DOMAIN.test(name)) return { ok: false, error: 'domain' };
    const owner = domainOwnerOf(name);
    if (owner && owner !== slug) return { ok: false, error: 'taken' };
    if (!m.domains.find(d => d.name === name)) m.domains.push({ name, token: Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2), status: 'verifying', primary: !m.domains.length });
  } else if (q.op === 'remove') {
    m.domains = m.domains.filter(d => d.name !== name);
    if (m.domains.length && !m.domains.some(d => d.primary)) m.domains[0].primary = true;
  } else if (q.op === 'primary') m.domains.forEach(d => d.primary = d.name === name);
  if (q.op === 'check' || q.op === 'add') for (const d of m.domains) if (!name || d.name === name) await domainCheck(d);
  siteSave(slug, m);
  await syncOrigins(m.project);
  return { ok: true, domains: domainOut(m), hostIp: HOST_IP };
}
setInterval(async () => {
  try { for (const slug of fs.readdirSync(SITES)) { const m = siteMeta(slug); if (!m || !(m.domains || []).some(d => d.status !== 'live')) continue; for (const d of m.domains) if (d.status !== 'live') await domainCheck(d); siteSave(slug, m); await syncOrigins(m.project); } } catch (e) {}
}, 5 * 60 * 1000).unref();

const GITF = path.join(SHARE, 'git.json'), gitDir = pj => path.join(SHARE, 'git', pj);
const gitConf = pj => readJ(GITF, {})[pj];
const GH = (token, method, p, body) => fetch('https://api.github.com' + p, { method, headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'pure-text-design' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
function git(pj, args, token) {
  return new Promise(resolve => {
    const auth = token ? ['-c', `http.extraHeader=Authorization: Basic ${Buffer.from('x-access-token:' + token).toString('base64')}`] : [];
    const p = spawn('git', [...auth, '-c', 'user.name=Pure Text Design', '-c', 'user.email=sync@pure-text-design.local', ...args], { cwd: fs.existsSync(gitDir(pj)) ? gitDir(pj) : SHARE, env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }) });
    let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('close', code => resolve({ code, out: out.trim(), err: err.trim() }));
    p.on('error', e => resolve({ code: -1, out: '', err: String(e) }));
  });
}
async function gitConnect(q) {
  const pj = String(q.project || ''), token = String(q.token || '').trim(), name = String(q.repo || '').trim();
  if (!/^[a-z0-9]{6,20}$/.test(pj) || !token || !/^[A-Za-z0-9._-]{1,100}$/.test(name)) return { ok: false, error: 'input' };
  const me = await GH(token, 'GET', '/user'); if (!me.ok) return { ok: false, error: 'token' };
  const owner = (await me.json()).login;
  let r = await GH(token, 'GET', `/repos/${owner}/${name}`);
  if (r.status === 404) { r = await GH(token, 'POST', '/user/repos', { name, private: true, auto_init: true }); if (!r.ok) return { ok: false, error: 'create' }; }
  else if (!r.ok) return { ok: false, error: 'repo' };
  const repo = await r.json(), branch = repo.default_branch || 'main';
  fs.rmSync(gitDir(pj), { recursive: true, force: true });
  fs.mkdirSync(path.join(SHARE, 'git'), { recursive: true });
  const c = await git(pj, ['clone', `https://github.com/${owner}/${name}.git`, gitDir(pj)], token);
  if (c.code) return { ok: false, error: 'clone' };
  const all = readJ(GITF, {});
  all[pj] = { token, owner, repo: name, branch, last: (await git(pj, ['rev-parse', 'HEAD'])).out };
  writeJ(GITF, all);
  return { ok: true, owner, repo: name, url: `https://github.com/${owner}/${name}` };
}

const MANAGED = ['site', 'screens', 'styles.css', 'design.json', 'capacitor.config.json', 'package.json', 'migrations', 'functions', 'neon.ts'];
async function gitPush(q) {
  const pj = String(q.project || ''), c = gitConf(pj);
  if (!c || !fs.existsSync(gitDir(pj))) return { ok: false, error: 'not connected' };
  const dir = gitDir(pj);
  for (const m of MANAGED) fs.rmSync(path.join(dir, m), { recursive: true, force: true });
  for (const [rel, body] of Object.entries(q.files || {})) {
    if (!/^[a-zA-Z0-9_./-]{1,160}$/.test(rel) || rel.includes('..') || !MANAGED.some(m => rel === m || rel.startsWith(m + '/'))) continue;
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof body === 'object' && body && body.base64 ? Buffer.from(body.base64, 'base64') : String(body));
  }
  fs.mkdirSync(path.join(dir, 'site'), { recursive: true });
  { const from = path.join(PDIR(pj), 'migrations'); if (fs.existsSync(from)) fs.cpSync(from, path.join(dir, 'migrations'), { recursive: true }); }
  try { N(pj).exportTo(dir, Object.keys(envAll())); } catch (e) {}
  await git(pj, ['add', '-A']);
  const st = await git(pj, ['status', '--porcelain']);
  if (!st.out) return { ok: true, sha: c.last, same: true };
  await git(pj, ['commit', '-q', '-m', 'From Pure Text Design Sync']);
  const push = await git(pj, ['push', '-q', 'origin', 'HEAD:' + c.branch], c.token);
  if (push.code) return { ok: false, error: 'push' };
  const all = readJ(GITF, {}); all[pj].last = (await git(pj, ['rev-parse', 'HEAD'])).out; writeJ(GITF, all);
  return { ok: true, sha: all[pj].last };
}

async function gitPull(q) {
  const pj = String(q.project || ''), c = gitConf(pj);
  if (!c || !fs.existsSync(gitDir(pj))) return { ok: false, error: 'not connected' };
  const f = await git(pj, ['fetch', '-q', 'origin', c.branch], c.token);
  if (f.code) return { ok: false, error: 'fetch' };
  const ahead = (await git(pj, ['rev-list', '--count', `HEAD..origin/${c.branch}`])).out;
  if (ahead === '0') return { ok: true, changed: {} };
  await git(pj, ['merge', '-q', '-X', 'theirs', '--no-edit', `origin/${c.branch}`]);
  const head = (await git(pj, ['rev-parse', 'HEAD'])).out;
  const names = (await git(pj, ['diff', '--name-only', c.last, head])).out.split('\n').filter(Boolean);
  const changed = {}, dir = gitDir(pj), out = { ok: true, changed, proposals: [] };
  const newSql = [];
  for (const n of names) {
    const file = path.join(dir, n), exists = fs.existsSync(file);
    if (/^(screens\/[^/]+\.html|styles\.css)$/.test(n)) changed[n] = exists ? fs.readFileSync(file, 'utf8') : null;
    else if (/^migrations\/[^/]+\.sql$/.test(n) && exists && !fs.existsSync(path.join(MIGDIR(), path.basename(n)))) newSql.push(fs.readFileSync(file, 'utf8'));
  }
  if (newSql.length) { const id = Math.random().toString(36).slice(2) + Date.now().toString(36); proposals.set(id, { sql: newSql.join('\n;\n') }); out.proposals.push({ id, sql: newSql.join('\n;\n'), functions: [] }); }
  const all = readJ(GITF, {}); all[pj].last = head; writeJ(GITF, all);
  return out;
}
function gitDrop(q) { const pj = String(q.project || ''), all = readJ(GITF, {}); delete all[pj]; writeJ(GITF, all); fs.rmSync(gitDir(pj), { recursive: true, force: true }); return { ok: true }; }

const MCPSF = path.join(SHARE, 'mcp-server.json'), MIRF = path.join(SHARE, 'mcp-mirror.json');
function mcpToken(rotate) {
  let c = readJ(MCPSF, {});
  if (!c.token || rotate) { c = { token: 'ptd_' + Array.from(crypto.getRandomValues(new Uint8Array(24)), b => b.toString(16).padStart(2, '0')).join('') }; writeJ(MCPSF, c); }
  return c.token;
}
let mirror = readJ(MIRF, null);
let pendingWrite = null, writeResults = new Map();
const WRITE_TOOLS = new Set(['deploy_project', 'execute_sql']);
const MCP_TOOLS = [
  ['get_project', 'Project Overview: App Name, Pages, Canvas (Device, Shape, Interaction) , Is the backend running, Click to view URL, GitHub warehouse, Did you write it down for processing', {}],
  ['list_pages', 'All pages of the original view: id, First line, Previous page, Next page', {}],
  ['read_page', 'Read entire page of text, From which text to which page, AI Organized components and connections', { page_id: { type: 'string' } }, ['page_id']],
  ['get_rules', 'Product description (user input, What is this product in general. Read only, Cannot edit) ', {}],
  ['list_screens', 'Screen already done in Director view (Current canvas) ', {}],
  ['read_screen', 'One screens HTML Code', { page_id: { type: 'string' } }, ['page_id']],
  ['get_styles', 'Public styles (CSS) ', {}],
  ['get_database_schema', 'Backend database structure (Table, Permissions policy, Function) , Bucket, Functions', {}],
  ['query_database', 'Read-only query (A line SELECT) , Back at most 200 Okay', { sql: { type: 'string' } }, ['sql']],
  ['list_connectors', 'Connect the connector', {}],
  ['get_review_status', 'Check my write-up result. none id Just wait to see if its being processed now', { id: { type: 'string' } }],
  ['deploy_project', '[Write, Please agree]Publish or update website, User agrees and returns to URL', {}],
  ['execute_sql', '[Write]Execute will modify the database SQL (Create table, Change permissions, Update data) , Execute by application. Delete stored data (Delete table, Delete column, Less records) execute, Return reason', { sql: { type: 'string' } }, ['sql']],
].map(([name, description, props, required]) => ({ name, description, inputSchema: { type: 'object', properties: props, required: required || [] } }));
async function mcpCall(name, a) {
  const m = mirror || {}, pages = m.pages || {}, text = v => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });
  const fail = msg => ({ content: [{ type: 'text', text: msg }], isError: true });
  if (WRITE_TOOLS.has(name)) {
    if (pendingWrite) return fail(`A modification is being processed (id ${pendingWrite.id}) , Once handled, cannot write again. Its working get_review_status View. `);
    if (name === 'execute_sql' && !String(a.sql || '').trim()) return fail('sql cannot be empty');
    const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
    pendingWrite = { id, kind: name, args: a, at: Date.now() };
    if (name === 'execute_sql') { pendingWrite.proposal = id; proposals.set(id, { sql: String(a.sql) }); }
    return text({ id, status: 'pending', note: name === 'deploy_project' ? 'Sent to user for confirmation. You cant write until you know it, Use it get_review_status View results' : 'Executed by the application. Once handled, cannot write again, Use it get_review_status View results' });
  }
  switch (name) {
    case 'get_project': return text({ name: m.name, pages: Object.keys(pages).length, device: m.device, backend: m.cloud || null, published: m.publish || null, github: m.git || null, pending_write: pendingWrite ? { id: pendingWrite.id, kind: pendingWrite.kind } : null });
    case 'list_pages': return text({ roots: m.roots || [], pages: Object.entries(pages).map(([id, p]) => ({ id, title: (p.text.split('\n').find(l => l.trim()) || '').trim(), parent: Object.keys(pages).find(k => pages[k].children.includes(id)) || null, next: p.children })) });
    case 'read_page': { const p = pages[a.page_id]; if (!p) return fail('No page here'); return text({ id: a.page_id, text: p.text, next: p.children.map(c => ({ id: c, via: p.anchors && p.anchors[c] ? p.text.slice(p.anchors[c].s, p.anchors[c].e) : '' })), ai: p.ai || null }); }
    case 'get_rules': return text(m.rules || '');
    case 'list_screens': return text(Object.keys(m.screens || {}));
    case 'read_screen': { const h = (m.screens || {})[a.page_id]; return h ? text(h) : fail('This page is not yet ready to be displayed'); }
    case 'get_styles': return text(m.styles || '');
    case 'get_database_schema': { if (!(m.cloud && m.cloud.on)) return fail('Backend is disabled'); return text(await cloudSchema()); }
    case 'query_database': {
      if (!(m.cloud && m.cloud.on)) return fail('Backend is disabled');
      const q = String(a.sql || '').trim().replace(/;\s*$/, '');
      if (!/^(select|with)\b/i.test(q) || q.includes(';')) return fail('Read-only query accepts one row SELECT');
      try {
        return text(await rows(`select * from (${q}) s limit 200`));
      } catch (e) { return fail(String(e.message).slice(0, 500)); }
    }
    case 'list_connectors': return text(connectorsOut());
    case 'get_review_status': {
      if (!a.id) return text(pendingWrite ? { pending: { id: pendingWrite.id, kind: pendingWrite.kind } } : { pending: null });
      if (pendingWrite && pendingWrite.id === a.id) return text({ id: a.id, status: 'pending' });
      return writeResults.has(a.id) ? text(Object.assign({ id: a.id }, writeResults.get(a.id))) : fail('No this id');
    }
  }
  return fail('No such tool exists');
}

async function mcpHandle(req, res) {
  const auth = String(req.headers.authorization || '');
  if (req.headers.origin && req.headers.origin !== APP) { res.writeHead(403); res.end(); return; }
  if (auth !== 'Bearer ' + mcpToken()) { res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }); res.end(); return; }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
  let body = '';
  req.on('data', d => { body += d; if (body.length > 5000000) req.destroy(); });
  const store = CTX.getStore();
  req.on('end', () => CTX.run(store, async () => {
    let msg; try { msg = JSON.parse(body); } catch (e) { res.writeHead(400); res.end(); return; }
    const one = async m => {
      if (m.id === undefined) return null;
      const ok = result => ({ jsonrpc: '2.0', id: m.id, result }), err = (code, message) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
      if (m.method === 'initialize') return ok({ protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'pure-text-design', version: '0.1.0' }, instructions: 'Pure Text Design Details: No reading limit. Write (deploy_project, execute_sql) Please review in the application, Once submitted, content cannot be edited during review. Description can only be read. ' });
      if (m.method === 'ping') return ok({});
      if (m.method === 'tools/list') return ok({ tools: MCP_TOOLS });
      if (m.method === 'tools/call') { const t = MCP_TOOLS.find(x => x.name === (m.params || {}).name); if (!t) return err(-32602, 'unknown tool'); try { return ok(await mcpCall(t.name, (m.params || {}).arguments || {})); } catch (e) { return ok({ content: [{ type: 'text', text: String(e.message || e) }], isError: true }); } }
      return err(-32601, 'method not found');
    };
    const out = Array.isArray(msg) ? (await Promise.all(msg.map(one))).filter(Boolean) : await one(msg);
    if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  }));
}

const OPSDIR = path.join(SHARE, 'ops');
const opsFile = pj => path.join(OPSDIR, pj.replace(/[^a-z0-9]/g, '') + '.json');
const opsRead = pj => readJ(opsFile(pj), { feedback: [] });
function opsWrite(pj, v) { fs.mkdirSync(OPSDIR, { recursive: true }); fs.writeFileSync(opsFile(pj), JSON.stringify(v)); }
function opsUpdate(pj, fn) { const v = opsRead(pj); fn(v); opsWrite(pj, v); return v; }

function fbAdd(pj, items) {
  let added = 0;
  opsUpdate(pj, v => {
    v.feedback = v.feedback || [];
    for (const it of items) {
      if (!it || !String(it.text || '').trim()) continue;
      const key = it.src ? it.channel + ':' + it.src : null;
      if (key && v.feedback.some(f => f.key === key)) continue;
      v.feedback.push({ id: Math.random().toString(36).slice(2, 10), key, at: it.at || Date.now(), channel: it.channel || 'import', text: String(it.text).slice(0, 4000), page: it.page || null, who: it.who || null, url: it.url || null, status: 'new' });
      added++;
    }
    if (v.feedback.length > 5000) v.feedback = v.feedback.slice(-5000);
  });
  return added;
}

async function fbPull(pj) {
  const got = {}, env = envAll();
  const c = gitConf(pj);
  if (c) { try {
    const r = await GH(c.token, 'GET', `/repos/${c.owner}/${c.repo}/issues?state=all&per_page=100`);
    if (r.ok) got.github = fbAdd(pj, (await r.json()).filter(i => !i.pull_request).map(i => ({ channel: 'github', src: String(i.id), text: (i.title || '') + (i.body ? '\n' + i.body : ''), who: i.user && i.user.login, url: i.html_url, at: Date.parse(i.created_at) })));
  } catch (e) {} }
  if (env.ZENDESK_DOMAIN && env.ZENDESK_EMAIL && env.ZENDESK_API_TOKEN) { try {
    const r = await fetch(`https://${env.ZENDESK_DOMAIN}/api/v2/tickets.json?sort_by=created_at&sort_order=desc`, { headers: { Authorization: 'Basic ' + Buffer.from(`${env.ZENDESK_EMAIL}/token:${env.ZENDESK_API_TOKEN}`).toString('base64') }, signal: AbortSignal.timeout(20000) });
    if (r.ok) got.zendesk = fbAdd(pj, ((await r.json()).tickets || []).map(t => ({ channel: 'zendesk', src: String(t.id), text: (t.subject || '') + (t.description ? '\n' + t.description : ''), url: `https://${env.ZENDESK_DOMAIN}/agent/tickets/${t.id}`, at: Date.parse(t.created_at) })));
  } catch (e) {} }
  if (env.TELEGRAM_BOT_TOKEN) { try {
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getUpdates?limit=100`, { signal: AbortSignal.timeout(20000) });
    if (r.ok) got.telegram = fbAdd(pj, ((await r.json()).result || []).map(u => u.message || u.channel_post).filter(m => m && m.text && !m.text.startsWith('/')).map(m => ({ channel: 'telegram', src: m.chat.id + ':' + m.message_id, text: m.text, who: (m.from && (m.from.username || m.from.first_name)) || null, at: m.date * 1000 })));
  } catch (e) {} }
  return got;
}

let phCtxCache = null;
async function phCtx() {
  const env = envAll(), key = env.POSTHOG_PERSONAL_KEY;
  if (!key || !env.POSTHOG_KEY) return null;
  if (phCtxCache && phCtxCache.key === key) return phCtxCache;

  const regions = process.env.PTD_POSTHOG_BASE ? [[process.env.PTD_POSTHOG_BASE, process.env.PTD_POSTHOG_BASE]] : [['https://us.posthog.com', 'https://us.i.posthog.com'], ['https://eu.posthog.com', 'https://eu.i.posthog.com']];
  for (const [api, ingest] of regions) {
    try {
      const r = await fetch(api + '/api/projects/@current/', { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(15000) });
      if (r.ok) return (phCtxCache = { key, api, ingest, pid: (await r.json()).id });
    } catch (e) {}
  }
  return null;
}
async function phApi(method, p, body) {
  const c = await phCtx();
  if (!c) return null;
  const r = await fetch(`${c.api}/api/projects/${c.pid}${p}`, { method, headers: { Authorization: 'Bearer ' + c.key, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  return r.ok ? r.json() : null;
}
const hq = v => "'" + String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
async function abStart(q) {
  const c = await phCtx();
  if (!c) return { error: 'posthog' };
  const key = String(q.key || '').replace(/[^a-z0-9-]/g, '').slice(0, 60);
  const exp = await phApi('POST', '/experiments/', { name: String(q.name || key).slice(0, 80), feature_flag_key: key, start_date: new Date().toISOString(), filters: {}, parameters: { feature_flag_variants: [{ key: 'control', rollout_percentage: 50 }, { key: 'test', rollout_percentage: 50 }] } });
  if (!exp) return { error: 'posthog' };
  return { ok: true, exp: exp.id, key, ph: { key: envAll().POSTHOG_KEY, host: c.ingest } };
}
async function abResults(q) {
  const since = new Date(+q.since || 0).toISOString().replace('T', ' ').slice(0, 19);
  const sql = `select v, count() as n, sum(conv) as c from (select person_id, any(properties.$feature_flag_response) as v, if(person_id in (select person_id from events where event = '$pageview' and properties.$pathname = ${hq(q.goal || '/')} and timestamp > toDateTime(${hq(since)})), 1, 0) as conv from events where event = '$feature_flag_called' and properties.$feature_flag = ${hq(q.key)} and timestamp > toDateTime(${hq(since)}) group by person_id) group by v`;
  const r = await phApi('POST', '/query/', { query: { kind: 'HogQLQuery', query: sql } });
  if (!r) return { error: 'posthog' };
  const out = {};
  for (const [v, n, c] of r.results || []) out[v === 'test' ? 'b' : 'a'] = { n: +n || 0, c: +c || 0 };
  return { ok: true, res: out };
}
async function abEnd(q) {
  if (q.exp) await phApi('PATCH', `/experiments/${encodeURIComponent(q.exp)}/`, { end_date: new Date().toISOString() }).catch(() => {});
  const flags = await phApi('GET', `/feature_flags/?search=${encodeURIComponent(q.key || '')}`).catch(() => null);
  const f = flags && (flags.results || []).find(x => x.key === q.key);
  if (f) await phApi('PATCH', `/feature_flags/${f.id}/`, { active: false }).catch(() => {});
  return { ok: true };
}

const dayOf = t => new Date(t).toISOString().slice(0, 10);
function chCount(pj, field, key) {
  const d = dayOf(Date.now());
  opsUpdate(pj, v => {
    const m = v[field] || (v[field] = {}), day = m[d] || (m[d] = {});
    day[key] = (day[key] || 0) + 1;
    for (const k of Object.keys(m)) if (Date.now() - Date.parse(k) > 120 * 864e5) delete m[k];
  });
}

const API_V = { googleAds: 'v26', meta: 'v26.0', tiktok: 'v1.3' };
const last30 = () => { const e = new Date(Date.now() - 864e5), b = new Date(Date.now() - 30 * 864e5); return [dayOf(b), dayOf(e)]; };
async function jget(url, opt = {}) { const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(30000) }, opt)); if (!r.ok) throw new Error(url.split('?')[0] + ' ' + r.status + ' ' + (await r.text()).slice(0, 200)); return r.json(); }
const CH_PULL = {
  async googleads(env) {
    const t = await jget('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: env.GOOGLE_ADS_CLIENT_ID, client_secret: env.GOOGLE_ADS_CLIENT_SECRET, refresh_token: env.GOOGLE_ADS_REFRESH_TOKEN, grant_type: 'refresh_token' }) });
    const cid = String(env.GOOGLE_ADS_CUSTOMER_ID).replace(/\D/g, '');
    const j = await jget(`https://googleads.googleapis.com/${API_V.googleAds}/customers/${cid}/googleAds:search`, { method: 'POST', headers: Object.assign({ Authorization: 'Bearer ' + t.access_token, 'developer-token': env.GOOGLE_ADS_DEVELOPER_TOKEN, 'Content-Type': 'application/json' }, env.GOOGLE_ADS_LOGIN_CUSTOMER_ID ? { 'login-customer-id': String(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID).replace(/\D/g, '') } : {}), body: JSON.stringify({ query: 'SELECT segments.date, metrics.cost_micros, metrics.clicks, metrics.impressions, customer.currency_code FROM customer WHERE segments.date DURING LAST_30_DAYS' }) });
    const days = {}; let currency = '';
    for (const r of j.results || []) { const d = r.segments.date; days[d] = { spend: (+r.metrics.costMicros || 0) / 1e6, clicks: +r.metrics.clicks || 0, impr: +r.metrics.impressions || 0 }; currency = (r.customer && r.customer.currencyCode) || currency; }
    return { days, currency };
  },
  async metaads(env) {
    const acc = String(env.META_AD_ACCOUNT_ID).replace(/^act_/, '');
    const days = {}; let currency = '', url = `https://graph.facebook.com/${API_V.meta}/act_${acc}/insights?` + new URLSearchParams({ fields: 'spend,impressions,clicks,account_currency', time_increment: '1', date_preset: 'last_30d', access_token: env.META_ADS_TOKEN });
    for (let i = 0; url && i < 5; i++) { const j = await jget(url); for (const r of j.data || []) { days[r.date_start] = { spend: +r.spend || 0, clicks: +r.clicks || 0, impr: +r.impressions || 0 }; currency = r.account_currency || currency; } url = j.paging && j.paging.next; }
    return { days, currency };
  },
  async tiktokads(env) {
    const [b, e] = last30();
    const j = await jget(`https://business-api.tiktok.com/open_api/${API_V.tiktok}/report/integrated/get/?` + new URLSearchParams({ advertiser_id: env.TIKTOK_ADVERTISER_ID, report_type: 'BASIC', data_level: 'AUCTION_ADVERTISER', dimensions: '["stat_time_day"]', metrics: '["spend","impressions","clicks"]', start_date: b, end_date: e, page_size: '100' }), { headers: { 'Access-Token': env.TIKTOK_ADS_TOKEN } });
    if (j.code) throw new Error('tiktok ' + j.code + ' ' + j.message);
    const days = {};
    for (const r of (j.data && j.data.list) || []) days[String(r.dimensions.stat_time_day).slice(0, 10)] = { spend: +r.metrics.spend || 0, clicks: +r.metrics.clicks || 0, impr: +r.metrics.impressions || 0 };
    return { days };
  },

  async appstore(env) {
    const b64 = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url'), now = Math.floor(Date.now() / 1000);
    const data = b64({ alg: 'ES256', kid: env.ASC_KEY_ID, typ: 'JWT' }) + '.' + b64({ iss: env.ASC_ISSUER_ID, iat: now, exp: now + 1100, aud: 'appstoreconnect-v1' });
    const jwt = data + '.' + crypto.sign('sha256', Buffer.from(data), { key: env.ASC_PRIVATE_KEY.replace(/\\n/g, '\n'), dsaEncoding: 'ieee-p1363' }).toString('base64url');
    const days = {};
    for (let i = 1; i <= 14; i++) {
      const d = dayOf(Date.now() - i * 864e5);
      const r = await fetch('https://api.appstoreconnect.apple.com/v1/salesReports?' + new URLSearchParams({ 'filter[frequency]': 'DAILY', 'filter[reportType]': 'SALES', 'filter[reportSubType]': 'SUMMARY', 'filter[vendorNumber]': env.ASC_VENDOR_NUMBER, 'filter[reportDate]': d, 'filter[version]': '1_1' }), { headers: { Authorization: 'Bearer ' + jwt }, signal: AbortSignal.timeout(30000) });
      if (r.status === 404) continue;
      if (!r.ok) throw new Error('appstore ' + r.status + ' ' + (await r.text()).slice(0, 200));
      const rows = zlib.gunzipSync(Buffer.from(await r.arrayBuffer())).toString('utf8').trim().split('\n').map(l => l.split('\t'));
      const h = rows[0], ti = h.indexOf('Product Type Identifier'), ui = h.indexOf('Units');
      days[d] = { units: rows.slice(1).filter(x => /^(1|1F|1T|F1|1E|1EP|1EU)$/.test(x[ti])).reduce((a, x) => a + (+x[ui] || 0), 0) };
    }
    return { days };
  },
  async producthunt(env, ch) {
    const slug = (String(ch.url || '').match(/producthunt\.com\/(?:posts|products)\/([a-z0-9-]+)/) || [])[1];
    if (!slug) return null;
    const j = await jget('https://api.producthunt.com/v2/api/graphql', { method: 'POST', headers: { Authorization: 'Bearer ' + env.PRODUCTHUNT_TOKEN, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ query: 'query($slug:String){post(slug:$slug){votesCount commentsCount}}', variables: { slug } }) });
    const p = j.data && j.data.post;
    return p ? { votes: p.votesCount, comments: p.commentsCount } : null;
  },

  async hackernews(env, ch, domain) {
    const id = (String(ch.url || '').match(/item\?id=(\d+)/) || [])[1];
    if (id) { const it = await jget(`https://hacker-news.firebaseio.com/v0/item/${id}.json`); return it ? { points: it.score || 0, comments: it.descendants || 0 } : null; }
    if (!domain) return null;
    const j = await jget('https://hn.algolia.com/api/v1/search?' + new URLSearchParams({ query: domain, restrictSearchableAttributes: 'url', hitsPerPage: '50' }));
    const hits = (j.hits || []).filter(h => String(h.url || '').includes(domain));
    return { points: hits.reduce((a, h) => a + (h.points || 0), 0), comments: hits.reduce((a, h) => a + (h.num_comments || 0), 0), posts: hits.length };
  },
  async reddit(env, ch) {
    const u = String(ch.url || '').match(/^https:\/\/(?:www\.|old\.)?reddit\.com\/r\/[^?#]+/);
    if (!u) return null;
    const j = await jget(u[0].replace(/\/?$/, '') + '.json', { headers: { 'User-Agent': 'pure-text-design/1.0' } });
    const p = j[0] && j[0].data.children[0] && j[0].data.children[0].data;
    return p ? { score: p.score || 0, comments: p.num_comments || 0 } : null;
  },
};

const addDay = (days, d, o) => { const x = days[d] || (days[d] = {}); for (const [k, v] of Object.entries(o)) x[k] = (x[k] || 0) + (+v || 0); };
Object.assign(CH_PULL, {

  async appleads(env) {
    const tok = await tokenOf('appleads:' + env.APPLE_ADS_CLIENT_ID, async () => {
      const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url'), now = Math.floor(Date.now() / 1000);
      const data = b64({ alg: 'ES256', kid: env.APPLE_ADS_KEY_ID }) + '.' + b64({ sub: env.APPLE_ADS_CLIENT_ID, aud: 'https://appleid.apple.com', iat: now, exp: now + 3600, iss: env.APPLE_ADS_TEAM_ID || env.APPLE_ADS_CLIENT_ID });
      const jwt = data + '.' + crypto.sign('sha256', Buffer.from(data), { key: env.APPLE_ADS_PRIVATE_KEY.replace(/\\n/g, '\n'), dsaEncoding: 'ieee-p1363' }).toString('base64url');
      const j = await jget('https://appleid.apple.com/auth/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.APPLE_ADS_CLIENT_ID, client_secret: jwt, scope: 'searchadsorg' }) });
      return { tok: j.access_token, ttl: j.expires_in || 3600 };
    });
    const base = 'https://api.ads.apple.com/v1', H = { Authorization: 'Bearer ' + tok };
    const acls = await jget(base + '/acls', { headers: H }), [b, e] = last30(), days = {};
    let currency = '';
    for (const a of ((acls.result && acls.result.acls) || []).slice(0, 5)) {
      const id = a.adAccount && a.adAccount.id;
      if (!id) continue;
      const AH = Object.assign({ 'X-AP-Context': 'adAccountId=' + id, 'Content-Type': 'application/json' }, H);
      for (let off = 0, total = 1; off < total && off < 5000; off += 1000) {
        const j = await jget(base + '/reports/apps/campaigns/query', { method: 'POST', headers: AH, body: JSON.stringify({ timeRange: { start: b, end: e, timeZone: 'ORTZ', granularity: 'DAILY' }, pagination: { offset: off, pageSize: 1000 }, fields: ['impressions', 'taps', 'localSpend', 'totalInstalls'] }) });
        total = (j.pagination && j.pagination.totalCount) || 0;
        for (const r of (j.result && j.result.rows) || []) for (const g of r.granularMetrics || []) {
          addDay(days, String(g.date).slice(0, 10), { spend: g.localSpend && g.localSpend.amount, impr: g.impressions, clicks: g.taps, units: g.totalInstalls });
          currency = (g.localSpend && g.localSpend.currency) || currency;
        }
      }
    }
    return { days, currency };
  },

  async pinterestads(env) {
    const tok = await tokenOf('pinterest:' + env.PINTEREST_APP_ID, async () => {
      const j = await jget('https://api.pinterest.com/v5/oauth/token', { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(env.PINTEREST_APP_ID + ':' + env.PINTEREST_APP_SECRET).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'ads:read' }) });
      return { tok: j.access_token, ttl: j.expires_in || 86400 };
    });
    const H = { headers: { Authorization: 'Bearer ' + tok } }, [b, e] = last30(), days = {};
    const accs = env.PINTEREST_AD_ACCOUNT_ID ? [{ id: env.PINTEREST_AD_ACCOUNT_ID }] : ((await jget('https://api.pinterest.com/v5/ad_accounts?page_size=25', H)).items || []);
    let currency = '';
    for (const a of accs.slice(0, 5)) {
      if (!a.currency) a.currency = (await jget(`https://api.pinterest.com/v5/ad_accounts/${a.id}`, H)).currency;
      currency = a.currency || currency;
      const rows = await jget(`https://api.pinterest.com/v5/ad_accounts/${a.id}/analytics?` + new URLSearchParams({ start_date: b, end_date: e, granularity: 'DAY', columns: 'SPEND_IN_MICRO_DOLLAR,IMPRESSION_1,CLICKTHROUGH_1' }), H);
      for (const r of Array.isArray(rows) ? rows : []) addDay(days, String(r.DATE).slice(0, 10), { spend: (+r.SPEND_IN_MICRO_DOLLAR || 0) / 1e6, impr: r.IMPRESSION_1, clicks: r.CLICKTHROUGH_1 });
    }
    return { days, currency };
  },

  async redditads(env) {
    const UA = { 'User-Agent': 'node:pure-text-design:v1.0' };
    const tok = await tokenOf('redditads:' + env.REDDIT_ADS_APP_ID, async () => {
      const j = await redditTok(env, { grant_type: 'refresh_token', refresh_token: env.REDDIT_ADS_REFRESH_TOKEN });
      return { tok: j.access_token, ttl: j.expires_in || 3600 };
    });
    const H = Object.assign({ Authorization: 'Bearer ' + tok }, UA), base = 'https://ads-api.reddit.com/api/v3', acc = encodeURIComponent(env.REDDIT_ADS_ACCOUNT_ID);
    const info = await jget(`${base}/ad_accounts/${acc}`, { headers: H }), tz = info.data && info.data.time_zone_id;
    const end = new Date(); end.setUTCHours(0, 0, 0, 0);
    const days = {};
    let url = `${base}/ad_accounts/${acc}/reports?page.size=1000`, body = JSON.stringify({ data: Object.assign({ starts_at: new Date(+end - 30 * 864e5).toISOString().replace('.000', ''), ends_at: end.toISOString().replace('.000', ''), fields: ['SPEND', 'IMPRESSIONS', 'CLICKS'], breakdowns: ['DATE'] }, tz ? { time_zone_id: tz } : {}) });
    for (let i = 0; url && i < 5; i++) {
      const j = await jget(url, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, H), body });
      for (const r of (j.data && j.data.metrics) || []) addDay(days, String(r.date).slice(0, 10), { spend: (+r.spend || 0) / 1e6, impr: r.impressions, clicks: r.clicks });
      url = j.pagination && j.pagination.next_url;
    }
    return { days, currency: (info.data && info.data.currency) || '' };
  },

  async xads(env) {
    const base = 'https://ads-api.x.com/12', acc = encodeURIComponent(env.X_ADS_ACCOUNT_ID), get = (p, q) => xGet(env, base + p, q);
    const tz = (await get(`/accounts/${acc}`)).data.timezone || 'UTC';
    const fi = await get(`/accounts/${acc}/funding_instruments`), currency = ((fi.data || [])[0] || {}).currency || '';

    const off = (() => { const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(new Date()).find(x => x.type === 'timeZoneName').value.match(/([+-])(\d\d):?(\d\d)?/); return p ? (p[1] === '-' ? -1 : 1) * (+p[2] * 60 + +(p[3] || 0)) * 60000 : 0; })();
    const today = new Date(Date.now() + off); today.setUTCHours(0, 0, 0, 0);
    const mid = n => new Date(+today - n * 864e5 - off).toISOString().replace('.000', '');
    const act = await get(`/stats/accounts/${acc}/active_entities`, { entity: 'CAMPAIGN', start_time: mid(30), end_time: mid(0) });
    const ids = [...new Set((act.data || []).map(x => x.entity_id))].slice(0, 100), days = {};
    for (let w = 30; w > 0; w -= 7) {
      const from = w, to = Math.max(0, w - 7);
      for (let i = 0; i < ids.length; i += 20) {
        const j = await get(`/stats/accounts/${acc}`, { entity: 'CAMPAIGN', entity_ids: ids.slice(i, i + 20).join(','), start_time: mid(from), end_time: mid(to), granularity: 'DAY', placement: 'ALL_ON_TWITTER', metric_groups: 'ENGAGEMENT,BILLING' });
        for (const c of j.data || []) {
          const m = ((c.id_data || [])[0] || {}).metrics || {};
          for (let k = 0; k < from - to; k++) addDay(days, dayOf(+today - (from - k) * 864e5), { spend: ((m.billed_charge_local_micro || [])[k] || 0) / 1e6, impr: (m.impressions || [])[k], clicks: (m.clicks || [])[k] });
        }
      }
    }
    return { days, currency };
  },

  async oceanengine(env) {
    const tok = await tokenOf('oceanengine:' + env.OCEANENGINE_APP_ID, async () => {
      const d = await oeTok({ app_id: env.OCEANENGINE_APP_ID, secret: env.OCEANENGINE_SECRET, refresh_token: secrets().oceanengine.env.OCEANENGINE_REFRESH_TOKEN }, 'refresh_token');
      return { tok: d.access_token, ttl: d.expires_in || 86400 };
    });
    let advs = env.OCEANENGINE_ADVERTISER_ID ? [env.OCEANENGINE_ADVERTISER_ID] : null;
    if (!advs) { const j = await jget('https://api.oceanengine.com/open_api/oauth2/advertiser/get/?' + new URLSearchParams({ access_token: tok, app_id: env.OCEANENGINE_APP_ID, secret: env.OCEANENGINE_SECRET })); advs = ((j.data && j.data.list) || []).map(x => String(x.advertiser_id)); }
    const [b, e] = last30(), days = {};
    for (const adv of advs.slice(0, 5)) {
      const j = await jget('https://api.oceanengine.com/open_api/v3.0/report/custom/get/?' + new URLSearchParams({ advertiser_id: adv, data_topic: 'BASIC_DATA', dimensions: '["stat_time_day"]', metrics: '["stat_cost","show_cnt","click_cnt"]', filters: '[]', start_time: b + ' 00:00:00', end_time: e + ' 23:59:59', order_by: '[{"field":"stat_cost","type":"DESC"}]', page: '1', page_size: '100' }), { headers: { 'Access-Token': tok } });
      if (j.code) throw new Error('oceanengine ' + j.code + ' ' + j.message);
      for (const r of (j.data && j.data.rows) || []) addDay(days, String(r.dimensions.stat_time_day).slice(0, 10), { spend: r.metrics.stat_cost, impr: r.metrics.show_cnt, clicks: r.metrics.click_cnt });
    }
    return { days, currency: 'CNY' };
  },

  async baiduads(env) {
    const [b, e] = last30();
    const j = await jget('https://api.baidu.com/json/sms/service/OpenApiReportService/getReportData', { method: 'POST', headers: { 'Content-Type': 'application/json;charset=utf-8' }, body: JSON.stringify({ header: { userName: env.BAIDU_ADS_USERNAME, accessToken: env.BAIDU_ADS_ACCESS_TOKEN }, body: { reportType: 2208157, startDate: b, endDate: e, timeUnit: 'DAY', columns: ['date', 'impression', 'click', 'cost'], sorts: [{ column: 'date', sortRule: 'ASC' }], filters: [], startRow: 0, rowCount: 200, needSum: false } }) });
    const fails = (j.header && j.header.failures) || [];
    if (fails.some(x => /^8940(6[1-4])$/.test(String(x.code)))) throw new Error('keys');
    if (j.header && j.header.status >= 2) throw new Error('baidu ' + JSON.stringify(fails.length ? fails : j.header.desc).slice(0, 200));
    const data = j.body && j.body.data, rows = (Array.isArray(data) ? (data[0] || {}).rows : data && data.rows) || [], days = {};
    for (const r of rows) addDay(days, String(r.date).slice(0, 10), { spend: r.cost, impr: r.impression, clicks: r.click });
    return { days, currency: 'CNY' };
  },

  async googleplay(env, ch) {
    const tok = await tokenOf('googleplay:' + env.GOOGLE_PLAY_CLIENT_EMAIL, async () => {
      const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url'), now = Math.floor(Date.now() / 1000);
      const data = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iss: env.GOOGLE_PLAY_CLIENT_EMAIL, scope: 'https://www.googleapis.com/auth/devstorage.read_only', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
      const jwt = data + '.' + crypto.sign('sha256', Buffer.from(data), env.GOOGLE_PLAY_PRIVATE_KEY.replace(/\\n/g, '\n')).toString('base64url');
      const j = await jget('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }) });
      return { tok: j.access_token, ttl: j.expires_in || 3600 };
    });
    const H = { headers: { Authorization: 'Bearer ' + tok } }, bucket = String(env.GOOGLE_PLAY_BUCKET).replace(/^gs:\/\//, '').split('/')[0];
    const pkg = (String(ch.url || '').match(/[?&]id=([\w.]+)/) || [])[1] || '';
    const months = [...new Set([0, 31].map(n => dayOf(Date.now() - n * 864e5).slice(0, 7).replace('-', '')))];
    const names = [];
    for (let pt = '', i = 0; i < 10; i++) {
      const j = await jget(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o?` + new URLSearchParams(Object.assign({ prefix: 'stats/installs/installs_' + pkg, fields: 'items(name),nextPageToken' }, pt ? { pageToken: pt } : {})), H);
      for (const it of j.items || []) if (months.some(m => it.name.endsWith(`_${m}_overview.csv`))) names.push(it.name);
      if (!(pt = j.nextPageToken)) break;
    }
    const days = {}, since = dayOf(Date.now() - 30 * 864e5);
    for (const n of names.slice(0, 20)) {
      const r = await fetch(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(n)}?alt=media`, Object.assign({ signal: AbortSignal.timeout(30000) }, H));
      if (!r.ok) throw new Error('googleplay ' + r.status + ' ' + (await r.text()).slice(0, 200));
      const buf = Buffer.from(await r.arrayBuffer());
      const text = new TextDecoder(buf[0] === 0xfe && buf[1] === 0xff ? 'utf-16be' : buf[0] === 0xff && buf[1] === 0xfe ? 'utf-16le' : 'utf-8').decode(buf).replace(/^﻿/, '');
      const rows = text.trim().split(/\r?\n/).map(l => l.split(',').map(x => x.replace(/^"|"$/g, '').trim()));
      const h = rows[0].map(x => x.toLowerCase()), di = h.indexOf('date'), ui = h.includes('daily user installs') ? h.indexOf('daily user installs') : h.indexOf('daily device installs');
      if (di < 0 || ui < 0) continue;
      for (const x of rows.slice(1)) if (x[di] >= since) addDay(days, x[di], { units: x[ui] });
    }
    return { days };
  },
});

const tokCache = {}, tokBusy = {};
async function tokenOf(name, make) {
  const c = tokCache[name];
  if (c && c.exp > Date.now() + 60000) return c.tok;
  if (!tokBusy[name]) tokBusy[name] = make().then(r => { tokCache[name] = { tok: r.tok, exp: Date.now() + r.ttl * 1000 }; return r.tok; }).finally(() => { delete tokBusy[name]; });
  return tokBusy[name];
}

function secretPut(id, kv) { const all = secrets(); if (!all[id]) return; Object.assign(all[id].env || (all[id].env = {}), kv); writeJ(SECF, all); }
async function redditTok(env, body) {
  return jget('https://www.reddit.com/api/v1/access_token', { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(env.REDDIT_ADS_APP_ID + ':' + env.REDDIT_ADS_SECRET).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'node:pure-text-design:v1.0' }, body: new URLSearchParams(body) });
}
async function oeTok(body, kind) {
  const j = await jget(`https://api.oceanengine.com/open_api/oauth2/${kind}/`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (j.code || !j.data) throw new Error('oceanengine ' + j.code + ' ' + j.message);
  secretPut('oceanengine', { OCEANENGINE_REFRESH_TOKEN: j.data.refresh_token });
  return j.data;
}

const pct = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
async function xGet(env, url, q = {}) {
  const o = { oauth_consumer_key: env.X_ADS_CONSUMER_KEY, oauth_nonce: crypto.randomBytes(16).toString('hex'), oauth_signature_method: 'HMAC-SHA1', oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_token: env.X_ADS_ACCESS_TOKEN, oauth_version: '1.0' };
  const all = Object.entries(Object.assign({}, q, o)).map(([k, v]) => [pct(k), pct(String(v))]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1);
  const base = 'GET&' + pct(url) + '&' + pct(all.map(([k, v]) => k + '=' + v).join('&'));
  o.oauth_signature = crypto.createHmac('sha1', pct(env.X_ADS_CONSUMER_SECRET) + '&' + pct(env.X_ADS_ACCESS_SECRET)).update(base).digest('base64');
  const qs = Object.entries(q).map(([k, v]) => pct(k) + '=' + pct(String(v))).join('&');
  return jget(url + (qs ? '?' + qs : ''), { headers: { Authorization: 'OAuth ' + Object.entries(o).map(([k, v]) => `${pct(k)}="${pct(v)}"`).join(', ') } });
}

const OAUTH_CB = `http://127.0.0.1:${PORT}/oauth/cb`, oauthState = {};
const OAUTH = {
  redditads: {
    url: (env, st) => 'https://www.reddit.com/api/v1/authorize?' + new URLSearchParams({ client_id: env.REDDIT_ADS_APP_ID, response_type: 'code', state: st, redirect_uri: OAUTH_CB, duration: 'permanent', scope: 'adsread' }),
    async take(env, code) { const j = await redditTok(env, { grant_type: 'authorization_code', code, redirect_uri: OAUTH_CB }); if (!j.refresh_token) throw new Error('reddit ' + JSON.stringify(j).slice(0, 200)); secretPut('redditads', { REDDIT_ADS_REFRESH_TOKEN: j.refresh_token }); },
  },
  oceanengine: {
    url: (env, st) => 'https://ad.oceanengine.com/marketing_api/auth?' + new URLSearchParams({ app_id: env.OCEANENGINE_APP_ID, state: st, redirect_uri: OAUTH_CB }),
    async take(env, code) { await oeTok({ app_id: env.OCEANENGINE_APP_ID, secret: env.OCEANENGINE_SECRET, auth_code: code, grant_type: 'auth_code' }, 'access_token'); },
  },
};
async function oauthTake(id, code) {
  const c = secrets()[id];
  if (!OAUTH[id] || !c) return { ok: false };
  try { await OAUTH[id].take(c.env || {}, String(code).replace(/#_?$/, '')); for (const k of Object.keys(tokCache)) if (k.startsWith(id + ':')) delete tokCache[k]; return { ok: true }; }
  catch (e) { return { ok: false, error: String(e.message || e).slice(0, 300) }; }
}
const CH_NEEDS = { googleads: ['GOOGLE_ADS_DEVELOPER_TOKEN', 'GOOGLE_ADS_CLIENT_ID', 'GOOGLE_ADS_CLIENT_SECRET', 'GOOGLE_ADS_REFRESH_TOKEN', 'GOOGLE_ADS_CUSTOMER_ID'], metaads: ['META_ADS_TOKEN', 'META_AD_ACCOUNT_ID'], tiktokads: ['TIKTOK_ADS_TOKEN', 'TIKTOK_ADVERTISER_ID'], appstore: ['ASC_ISSUER_ID', 'ASC_KEY_ID', 'ASC_PRIVATE_KEY', 'ASC_VENDOR_NUMBER'], producthunt: ['PRODUCTHUNT_TOKEN'], hackernews: [], reddit: [],
  appleads: ['APPLE_ADS_CLIENT_ID', 'APPLE_ADS_KEY_ID', 'APPLE_ADS_PRIVATE_KEY'], pinterestads: ['PINTEREST_APP_ID', 'PINTEREST_APP_SECRET'], redditads: ['REDDIT_ADS_APP_ID', 'REDDIT_ADS_SECRET', 'REDDIT_ADS_ACCOUNT_ID', 'REDDIT_ADS_REFRESH_TOKEN'], xads: ['X_ADS_CONSUMER_KEY', 'X_ADS_CONSUMER_SECRET', 'X_ADS_ACCESS_TOKEN', 'X_ADS_ACCESS_SECRET', 'X_ADS_ACCOUNT_ID'], oceanengine: ['OCEANENGINE_APP_ID', 'OCEANENGINE_SECRET', 'OCEANENGINE_REFRESH_TOKEN'], baiduads: ['BAIDU_ADS_ACCESS_TOKEN', 'BAIDU_ADS_USERNAME'], googleplay: ['GOOGLE_PLAY_CLIENT_EMAIL', 'GOOGLE_PLAY_PRIVATE_KEY', 'GOOGLE_PLAY_BUCKET'] };
async function chPull(pj, channels, domain) {
  const env = envAll(), out = {}, errs = {};
  await Promise.all((channels || []).filter(c => CH_PULL[c.api]).map(async c => {
    if (CH_NEEDS[c.api].some(k => !env[k])) { errs[c.id] = 'keys'; return; }
    try { const r = await CH_PULL[c.api](env, c, domain); if (r) out[c.id] = Object.assign({ at: Date.now() }, r); }
    catch (e) { errs[c.id] = e.message === 'keys' ? 'keys' : String(e.message || e).slice(0, 300); }
  }));
  opsUpdate(pj, v => { v.chExt = Object.assign(v.chExt || {}, out); });
  return { ext: out, errs };
}

const DISPOSABLE = new Set([...(() => { try { return fs.readFileSync(path.join(HERE, 'vendor', 'disposable-domains.txt'), 'utf8').split('\n').map(x => x.trim()).filter(Boolean); } catch (e) { return []; } })(), 'mailinator.com', 'guerrillamail.com', 'guerrillamail.net', 'sharklasers.com', '10minutemail.com', 'temp-mail.org', 'tempmail.com', 'tempmail.net', 'yopmail.com', 'trashmail.com', 'getnada.com', 'dispostable.com', 'maildrop.cc', 'throwawaymail.com', 'fakeinbox.com', 'mintemail.com', 'moakt.com', 'emailondeck.com', 'mohmal.com', 'tempail.com', 'mailnesia.com', 'mytemp.email', 'burnermail.io', 'spamgourmet.com', 'linshiyouxiang.net', 'bccto.me', '027168.com', 'chacuo.net']);
const isDisposable = email => { const d = String(email).split('@')[1] || ''; return d.split('.').some((_, i, a) => DISPOSABLE.has(a.slice(i).join('.'))); };

const clientIp = req => { const r = String(req.socket.remoteAddress || ''), local = /^(::1|127\.|::ffff:127\.)/.test(r); return String((local && (req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim())) || r); };
const refCode = () => crypto.randomBytes(5).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 7).padEnd(6, '0');
function refJoin(pj, q, ip) {
  const email = String(q.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email)) return { error: 'email' };
  let out;
  opsUpdate(pj, v => {
    const R = v.ref || (v.ref = { parts: [], clicks: {}, salt: crypto.randomBytes(12).toString('hex') });
    let me = R.parts.find(x => x.email === email);
    if (!me) {
      const by = R.parts.find(x => x.code === String(q.ref || '')), iph = crypto.createHash('sha256').update(R.salt + ip).digest('hex').slice(0, 16);
      const flag = by && by.ip === iph ? 'self' : isDisposable(email) ? 'disposable' : by && R.parts.filter(x => x.ref === by.code && x.ip === iph).length >= 2 ? 'repeat' : null;
      me = { id: crypto.randomBytes(6).toString('hex'), code: refCode(), email, ref: by ? by.code : null, at: Date.now(), ip: iph, flag, delivered: {} };
      R.parts.push(me);
    }
    out = refMe(R, me);
  });
  return out;
}
function refMe(R, me) {
  const n = R.parts.filter(x => x.ref === me.code && !x.flag).length;
  const rank = R.parts.map(x => ({ x, n: R.parts.filter(y => y.ref === x.code && !y.flag).length })).sort((a, b) => b.n - a.n || a.x.at - b.x.at);
  return { code: me.code, n, pos: rank.findIndex(r => r.x === me) + 1, total: R.parts.length };
}

const outKey = k => envAll()[k] || '';
const lemAuth = () => 'Basic ' + Buffer.from(':' + outKey('LEMLIST_API_KEY')).toString('base64');
async function bufferQ(query, variables) { const j = await jget('https://api.buffer.com', { method: 'POST', headers: { Authorization: 'Bearer ' + outKey('BUFFER_API_KEY'), 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }) }); if (j.errors) throw new Error(j.errors.map(e => e.message).join('; ')); return j.data; }
const OUT = {
  status: () => ({ typefully: !!outKey('TYPEFULLY_API_KEY'), buffer: !!outKey('BUFFER_API_KEY'), apollo: !!outKey('APOLLO_API_KEY'), lemlist: !!outKey('LEMLIST_API_KEY'), instantly: !!outKey('INSTANTLY_API_KEY') }),

  async targets() {
    const st = OUT.status(), out = {}, errs = {};
    await Promise.all([
      st.typefully && jget('https://api.typefully.com/v2/social-sets?limit=50', { headers: { Authorization: 'Bearer ' + outKey('TYPEFULLY_API_KEY') } }).then(j => { out.typefully = (j.results || []).map(x => ({ id: String(x.id), name: x.name || x.username, pic: x.profile_image_url || '' })); }).catch(e => { errs.typefully = String(e.message).slice(0, 200); }),
      st.buffer && bufferQ('query { account { organizations { id } } }').then(async d => { const orgs = (d.account && d.account.organizations) || []; const ch = []; for (const o of orgs) { const c = await bufferQ('query($id: OrganizationId!) { channels(input: { organizationId: $id }) { id name service } }', { id: o.id }).catch(() => bufferQ(`query { channels(input: { organizationId: "${String(o.id).replace(/"/g, '')}" }) { id name service } }`)); ch.push(...(c.channels || [])); } out.buffer = ch.map(x => ({ id: x.id, name: x.name, service: x.service })); }).catch(e => { errs.buffer = String(e.message).slice(0, 200); }),
      st.lemlist && jget('https://api.lemlist.com/api/campaigns?version=v2&limit=100', { headers: { Authorization: lemAuth() } }).then(j => { out.lemlist = (Array.isArray(j) ? j : j.campaigns || []).map(x => ({ id: x._id, name: x.name, status: x.status })); }).catch(e => { errs.lemlist = String(e.message).slice(0, 200); }),
      st.instantly && jget('https://api.instantly.ai/api/v2/campaigns?limit=100', { headers: { Authorization: 'Bearer ' + outKey('INSTANTLY_API_KEY') } }).then(j => { out.instantly = (j.items || []).map(x => ({ id: x.id, name: x.name, status: x.status })); }).catch(e => { errs.instantly = String(e.message).slice(0, 200); }),
    ]);
    return { targets: out, errs };
  },

  async post(q) {
    const text = String(q.text || '').slice(0, 25000);
    if (!text.trim()) return { error: 'text' };
    if (q.to === 'typefully') {
      const H = { Authorization: 'Bearer ' + outKey('TYPEFULLY_API_KEY'), 'Content-Type': 'application/json' }, sid = encodeURIComponent(q.id);
      const ss = await jget(`https://api.typefully.com/v2/social-sets/${sid}/`, { headers: H }).catch(() => ({}));
      const keys = Object.entries(ss.platforms || {}).filter(([, v]) => v && (v.connected !== false)).map(([k]) => k).filter(k => k !== 'x_article' && k !== 'substack');
      const platforms = {}; for (const k of keys.length ? keys : ['x']) platforms[k] = { enabled: true, posts: text.split(/\n{3,}/).map(t => ({ text: t.trim() })).filter(p => p.text) };
      const body = Object.assign({ platforms }, q.when === 'queue' ? { publish_at: 'next-free-slot' } : {});
      const j = await jget(`https://api.typefully.com/v2/social-sets/${sid}/drafts`, { method: 'POST', headers: H, body: JSON.stringify(body) });
      return { ok: true, id: String(j.id), url: j.private_url || j.share_url || '', status: j.status, at: j.scheduled_date || null };
    }
    if (q.to === 'buffer') {
      const d = await bufferQ('mutation($input: CreatePostInput!) { createPost(input: $input) { ... on PostActionSuccess { post { id dueAt } } ... on MutationError { message } } }', { input: { text, channelId: String(q.id), schedulingType: 'automatic', mode: 'addToQueue' } });
      const r = d.createPost || {};
      if (r.message) return { error: r.message };
      return { ok: true, id: r.post && r.post.id, at: r.post && r.post.dueAt };
    }
    return { error: 'to' };
  },

  async apolloSearch(q) {
    const f = q.filters || {}, u = new URLSearchParams();
    for (const k of ['person_titles', 'person_seniorities', 'person_locations', 'organization_locations', 'organization_num_employees_ranges']) for (const v of (Array.isArray(f[k]) ? f[k] : []).slice(0, 20)) u.append(k + '[]', String(v));
    if (f.q_keywords) u.set('q_keywords', String(f.q_keywords));
    u.set('per_page', '50'); u.set('page', String(Math.max(1, +q.page || 1)));
    const j = await jget('https://api.apollo.io/api/v1/mixed_people/api_search?' + u, { method: 'POST', headers: { 'x-api-key': outKey('APOLLO_API_KEY'), 'Content-Type': 'application/json' } });
    return { total: j.total_entries || 0, people: (j.people || []).map(p => ({ id: p.id, first: p.first_name || '', last: p.last_name_obfuscated || '', title: p.title || '', org: (p.organization && p.organization.name) || '', hasEmail: !!p.has_email })) };
  },
  async apolloEnrich(q) {
    const out = [];
    for (const id of (q.ids || []).slice(0, 50)) {
      try { const j = await jget('https://api.apollo.io/api/v1/people/match?' + new URLSearchParams({ id }), { method: 'POST', headers: { 'x-api-key': outKey('APOLLO_API_KEY'), 'Content-Type': 'application/json' } }); const p = j.person || {}; out.push({ id, email: p.email || '', first: p.first_name || '', last: p.last_name || '', title: p.title || '', org: (p.organization && p.organization.name) || '', domain: (p.organization && p.organization.primary_domain) || '' }); }
      catch (e) { out.push({ id, error: String(e.message).slice(0, 120) }); }
    }
    return { people: out };
  },

  async leads(q) {
    const leads = (q.leads || []).filter(l => l && /@/.test(l.email || '')).slice(0, 1000);
    if (q.to === 'lemlist') {
      let added = 0, skipped = 0;
      for (const l of leads) {
        const r = await fetch(`https://api.lemlist.com/api/campaigns/${encodeURIComponent(q.campaign)}/leads/?deduplicate=true`, { method: 'POST', headers: { Authorization: lemAuth(), 'Content-Type': 'application/json' }, body: JSON.stringify({ email: l.email, firstName: l.first || '', lastName: l.last || '', companyName: l.org || '', jobTitle: l.title || '', companyDomain: l.domain || '' }), signal: AbortSignal.timeout(20000) });
        if (r.ok) added++; else skipped++;
        await new Promise(res => setTimeout(res, 120));
      }
      return { ok: true, added, skipped };
    }
    if (q.to === 'instantly') {
      const j = await jget('https://api.instantly.ai/api/v2/leads/add', { method: 'POST', headers: { Authorization: 'Bearer ' + outKey('INSTANTLY_API_KEY'), 'Content-Type': 'application/json' }, body: JSON.stringify({ campaign_id: q.campaign, skip_if_in_campaign: true, leads: leads.map(l => ({ email: l.email, first_name: l.first || '', last_name: l.last || '', company_name: l.org || '', job_title: l.title || '' })) }) });
      return { ok: true, added: j.leads_uploaded || 0, skipped: (j.duplicated_leads || 0) + (j.skipped_count || 0) + (j.invalid_email_count || 0) };
    }
    return { error: 'to' };
  },

  async instantlyCreate(q) {
    const steps = (q.steps || []).filter(x => x && x.subject && x.body).slice(0, 6).map((x, i) => ({ type: 'email', delay: i ? Math.max(1, +x.delay || 3) : 0, delay_unit: 'days', variants: [{ subject: String(x.subject), body: String(x.body).replace(/\n/g, '<br/>') }] }));
    if (!steps.length) return { error: 'steps' };
    const mk = tz => jget('https://api.instantly.ai/api/v2/campaigns', { method: 'POST', headers: { Authorization: 'Bearer ' + outKey('INSTANTLY_API_KEY'), 'Content-Type': 'application/json' }, body: JSON.stringify({ name: String(q.name || 'Campaign').slice(0, 100), campaign_schedule: { schedules: [{ name: 'Weekdays', timing: { from: '09:00', to: '17:00' }, days: { 1: true, 2: true, 3: true, 4: true, 5: true }, timezone: tz }] }, sequences: [{ steps }], stop_on_reply: true }) });
    let j; try { j = await mk(String(q.tz || 'America/Chicago')); } catch (e) { j = await mk('America/Chicago'); }
    return { ok: true, id: j.id, name: j.name };
  },

  async stats() {
    const st = OUT.status(), out = [];
    if (st.lemlist) {
      const cs = await jget('https://api.lemlist.com/api/campaigns?version=v2&limit=20', { headers: { Authorization: lemAuth() } }).catch(() => []);
      for (const c of (Array.isArray(cs) ? cs : []).slice(0, 20)) {
        const s2 = await jget(`https://api.lemlist.com/api/v2/campaigns/${c._id}/stats?` + new URLSearchParams({ startDate: new Date(Date.now() - 90 * 864e5).toISOString(), endDate: new Date().toISOString() }), { headers: { Authorization: lemAuth() } }).catch(() => null);
        out.push({ to: 'lemlist', id: c._id, name: c.name, status: c.status, sent: s2 ? s2.messagesSent || 0 : null, opened: s2 ? s2.opened || 0 : null, replied: s2 ? s2.replied || 0 : null, leads: s2 ? s2.nbLeads || 0 : null });
      }
    }
    if (st.instantly) {
      const a = await jget('https://api.instantly.ai/api/v2/campaigns/analytics', { headers: { Authorization: 'Bearer ' + outKey('INSTANTLY_API_KEY') } }).catch(() => []);
      for (const c of Array.isArray(a) ? a : []) out.push({ to: 'instantly', id: c.campaign_id, name: c.campaign_name, status: c.campaign_status, sent: c.emails_sent_count || 0, opened: c.open_count_unique || 0, replied: c.reply_count_unique || 0, leads: c.leads_count || 0 });
    }
    return { campaigns: out };
  },
};

const privateIp = ip => /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|::$|f[cd]|fe80|::ffff:(10|127|192\.168|169\.254|172\.(1[6-9]|2\d|3[01]))\.)/i.test(ip);
async function safeFetch(url, opt = {}, hops = 0) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('protocol');
  const addrs = await dns.promises.lookup(u.hostname, { all: true });
  if (!addrs.length || addrs.some(a => privateIp(a.address))) throw new Error('private address');
  const r = await fetch(u, Object.assign({ redirect: 'manual', signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'Mozilla/5.0 (compatible; pure-text-design radar)', 'Accept-Language': 'en,zh;q=0.8' } }, opt));
  if (r.status >= 300 && r.status < 400 && r.headers.get('location') && hops < 4) return safeFetch(new URL(r.headers.get('location'), u).href, opt, hops + 1);
  return r;
}
const htmlText = h => String(h).replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr|section|article)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
async function rivalPages(url) {
  const r = await safeFetch(url), html = (await r.text()).slice(0, 2000000), base = new URL(r.url || url);
  const out = [{ kind: 'home', url: base.href, text: htmlText(html).slice(0, 15000) }];
  const links = [...html.matchAll(/href=["']([^"'#]+)["']/gi)].map(m => { try { return new URL(m[1], base); } catch (e) { return null; } }).filter(u => u && u.hostname === base.hostname);
  for (const [kind, re] of [['pricing', /pric|plans|Price|Price/i], ['changelog', /changelog|release|what-?s-?new|updates|Update/i]]) {
    const l = links.find(u => re.test(u.pathname));
    if (l) try { const t = htmlText(await (await safeFetch(l.href)).text()).slice(0, 15000); out.push({ kind, url: l.href, text: t }); } catch (e) {}
  }
  return out;
}

async function appReviews(name, country) {
  const s2 = await jget('https://itunes.apple.com/search?' + new URLSearchParams({ term: name, entity: 'software', limit: '1', country: country || 'us' }));
  const app = (s2.results || [])[0];
  if (!app) return null;
  const j = await jget(`https://itunes.apple.com/${country || 'us'}/rss/customerreviews/id=${app.trackId}/sortBy=mostRecent/json`).catch(() => null);
  const es = (j && j.feed && j.feed.entry) || [];
  return { app: app.trackName, id: app.trackId, rating: app.averageUserRating, count: app.userRatingCount, reviews: (Array.isArray(es) ? es : [es]).filter(e => e['im:rating']).slice(0, 50).map(e => ({ rating: +e['im:rating'].label, title: e.title.label, text: String(e.content.label).slice(0, 800), url: `https://apps.apple.com/app/id${app.trackId}` })) };
}
async function radarScan(pj, q) {
  const prev = opsRead(pj).radar || { snaps: {}, changes: [] }, snaps = Object.assign({}, prev.snaps), changed = [], reviews = [], posts = [], errs = {};
  await Promise.all((q.rivals || []).slice(0, 12).map(async rv => {
    if (rv.url) try {
      for (const pg of await rivalPages(rv.url)) {
        const key = rv.id + ':' + pg.kind, h = crypto.createHash('sha1').update(pg.text).digest('hex'), old = snaps[key];
        if (old && old.hash !== h) changed.push({ rival: rv.id, name: rv.name, kind: pg.kind, url: pg.url, before: old.text.slice(0, 6000), after: pg.text.slice(0, 6000) });
        snaps[key] = { hash: h, text: pg.text, url: pg.url, at: Date.now() };
      }
    } catch (e) { errs[rv.id] = String(e.message || e).slice(0, 200); }
    try { const ar = await appReviews(rv.name, q.country); if (ar && !reviews.some(x => x.id === ar.id)) reviews.push(Object.assign({ rival: rv.id, name: rv.name }, ar)); } catch (e) {}
  }));

  await Promise.all((q.queries || []).slice(0, 8).map(async kw => {
    try { const hn = query => jget('https://hn.algolia.com/api/v1/search?' + new URLSearchParams({ query, tags: '(story,comment)', hitsPerPage: '15', numericFilters: 'created_at_i>' + Math.floor(Date.now() / 1000 - 365 * 86400) })); let j = await hn(kw); if (!(j.hits || []).length) j = await hn(kw.split(/\s+/).filter(w => w.length > 3).slice(0, 3).join(' '));  for (const h of j.hits || []) posts.push({ src: 'hackernews', q: kw, title: h.title || h.story_title || '', text: htmlText(h.comment_text || h.story_text || '').slice(0, 800), url: `https://news.ycombinator.com/item?id=${h.objectID}`, score: h.points || 0, at: h.created_at_i * 1000 }); } catch (e) {}
    try { const j = await jget('https://www.reddit.com/search.json?' + new URLSearchParams({ q: kw, sort: 'relevance', t: 'year', limit: '15' }), { headers: { 'User-Agent': 'pure-text-design/1.0' } }); for (const c of (j.data && j.data.children) || []) { const d = c.data; posts.push({ src: 'reddit', q: kw, title: d.title || '', text: String(d.selftext || '').slice(0, 800), url: 'https://www.reddit.com' + d.permalink, score: d.score || 0, comments: d.num_comments || 0, at: d.created_utc * 1000 }); } } catch (e) {}
  }));
  opsUpdate(pj, v => { v.radar = Object.assign(v.radar || { changes: [] }, { snaps, at: Date.now(), reviews, posts }); });
  return { changed, reviews, posts, errs, first: !Object.keys(prev.snaps || {}).length };
}

const BH = process.env.PTD_BEEHIIV_BASE || 'https://api.beehiiv.com/v2';
const bhH = () => ({ Authorization: 'Bearer ' + outKey('BEEHIIV_API_KEY'), 'Content-Type': 'application/json' });
async function bhGet(p) { return jget(BH + p, { headers: bhH() }); }
const SUBS = {
  async pubs() {
    const j = await bhGet('/publications?limit=100&expand[]=stats').catch(() => bhGet('/publications?limit=100&expand=stats'));
    return { pubs: (j.data || []).map(p => ({ id: p.id, name: p.name, stats: p.stats || null })) };
  },
  async detail(q) {
    const pid = encodeURIComponent(q.pub), subs = [];
    let cursor = null;
    for (let i = 0; i < 10; i++) {
      const j = await bhGet(`/publications/${pid}/subscriptions?limit=100&order_by=created&direction=desc` + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      subs.push(...(j.data || []).map(x => ({ email: x.email, status: x.status, at: (x.created || 0) * 1000, src: x.utm_source || '', channel: x.utm_channel || '' })));
      const pg = j.pagination || j; cursor = pg.has_more ? pg.next_cursor : null;
      if (!cursor) break;
    }
    const posts = await bhGet(`/publications/${pid}/posts?expand[]=stats&limit=20&order_by=publish_date&direction=desc`).catch(() => bhGet(`/publications/${pid}/posts?expand=stats&limit=20&order_by=publish_date&direction=desc`)).catch(() => ({ data: [] }));
    return { subs, posts: (posts.data || []).map(p => ({ id: p.id, title: p.title, status: p.status, at: (p.publish_date || p.created || 0) * 1000, url: p.web_url || '', email: (p.stats && p.stats.email) || null, web: (p.stats && p.stats.web) || null })) };
  },
  async draft(q) {
    const r = await fetch(`${BH}/publications/${encodeURIComponent(q.pub)}/posts`, { method: 'POST', headers: bhH(), body: JSON.stringify({ title: String(q.title || '').slice(0, 200), subtitle: String(q.subtitle || '').slice(0, 300), body_content: String(q.html || ''), status: 'draft' }), signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { error: (j.errors && j.errors[0] && j.errors[0].message) || 'HTTP ' + r.status, plan: r.status === 403 };
    return { ok: true, id: j.data && j.data.id, url: j.data && j.data.preview_url };
  },
};

const subHits = new Map();
async function subscribe(meta, q, ip, host) {
  const now = Date.now(), hs = (subHits.get(ip) || []).filter(t => now - t < 60000);
  if (hs.length >= 5) return { error: 'rate' };
  subHits.set(ip, hs.concat(now));
  const email = String(q.email || '').trim().toLowerCase(), pub = (opsRead(meta.project).subs || {}).pub;
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email) || isDisposable(email)) return { error: 'email' };
  if (!pub || !outKey('BEEHIIV_API_KEY')) return { error: 'off' };
  const r = await fetch(`${BH}/publications/${encodeURIComponent(pub)}/subscriptions`, { method: 'POST', headers: bhH(), body: JSON.stringify({ email, reactivate_existing: false, send_welcome_email: true, utm_source: String(q.src || 'website').slice(0, 60), utm_medium: 'product', utm_campaign: String(q.page || '').slice(0, 60), referring_site: host }), signal: AbortSignal.timeout(20000) });
  return r.ok ? { ok: true } : { error: 'upstream' };
}

const PAYV = { stripe: 'STRIPE_SECRET_KEY', paddle: 'PADDLE_API_KEY', lemonsqueezy: 'LEMONSQUEEZY_API_KEY', polar: 'POLAR_ACCESS_TOKEN' };
const payOn = () => Object.fromEntries(Object.entries(PAYV).map(([k, e]) => [k, !!outKey(e)]));
const form = (o, pre = '') => Object.entries(o).flatMap(([k, v]) => v == null ? [] : typeof v === 'object' ? [form(v, pre ? `${pre}[${k}]` : k)] : [`${encodeURIComponent(pre ? `${pre}[${k}]` : k)}=${encodeURIComponent(v)}`]).join('&');
async function stripe(method, p, body) { const r = await fetch((process.env.PTD_STRIPE_BASE || 'https://api.stripe.com') + '/v1' + p,  { method, headers: { Authorization: 'Bearer ' + outKey('STRIPE_SECRET_KEY'), 'Content-Type': 'application/x-www-form-urlencoded' }, body: body ? form(body) : undefined, signal: AbortSignal.timeout(30000) }); const j = await r.json(); if (!r.ok) throw new Error('Stripe: ' + ((j.error && j.error.message) || r.status)); return j; }
const paddleBase = () => /pdl_sdbx/.test(outKey('PADDLE_API_KEY')) ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com';
async function paddle(method, p, body) { const r = await fetch(paddleBase() + p, { method, headers: { Authorization: 'Bearer ' + outKey('PADDLE_API_KEY'), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) }); const j = await r.json(); if (!r.ok) throw new Error('Paddle: ' + ((j.error && j.error.detail) || r.status)); return j; }
async function lemon(method, p, body) { const r = await fetch('https://api.lemonsqueezy.com/v1' + p, { method, headers: { Authorization: 'Bearer ' + outKey('LEMONSQUEEZY_API_KEY'), Accept: 'application/vnd.api+json', 'Content-Type': 'application/vnd.api+json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) }); const j = await r.json(); if (!r.ok) throw new Error('Lemon Squeezy: ' + ((j.errors && j.errors[0] && j.errors[0].detail) || r.status)); return j; }
let polarBase = null;
async function polar(method, p, body) {
  const go = base => fetch(base + p, { method, headers: { Authorization: 'Bearer ' + outKey('POLAR_ACCESS_TOKEN'), Accept: 'application/json', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  let r = await go(polarBase || 'https://api.polar.sh/v1');
  if (r.status === 401 && !polarBase) { r = await go('https://sandbox-api.polar.sh/v1'); if (r.ok) polarBase = 'https://sandbox-api.polar.sh/v1'; }
  else if (r.ok && !polarBase) polarBase = 'https://api.polar.sh/v1';
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error('Polar: ' + (j.detail ? JSON.stringify(j.detail).slice(0, 200) : r.status)); return j;
}

async function paySync(q) {
  const on = payOn(), out = {}, errs = {}, lemonVariants = [];
  for (const pl of (q.plans || []).filter(x => x && x.id && x.name && +x.price > 0)) {
    const cents = Math.round(+pl.price * 100), cur = String(pl.currency || 'usd').toLowerCase(), iv = pl.interval === 'month' || pl.interval === 'year' ? pl.interval : null, ids = Object.assign({}, pl.ids || {}), sig = `${cents}${cur}${iv}`;
    if (on.stripe && ids.stripeSig !== sig) try {
      const prod = await stripe('POST', '/products', { name: pl.name, metadata: { ptd_plan: pl.id } });
      const price = await stripe('POST', '/prices', Object.assign({ product: prod.id, unit_amount: cents, currency: cur }, iv ? { recurring: { interval: iv } } : {}));
      Object.assign(ids, { stripe: price.id, stripeSig: sig });
    } catch (e) { errs.stripe = e.message; }
    if (on.paddle && ids.paddleSig !== sig) try {
      const prod = await paddle('POST', '/products', { name: pl.name, tax_category: 'standard', custom_data: { ptd_plan: pl.id } });
      const price = await paddle('POST', '/prices', Object.assign({ product_id: prod.data.id, description: pl.name, name: pl.name, unit_price: { amount: String(cents), currency_code: cur.toUpperCase() } }, iv ? { billing_cycle: { interval: iv, frequency: 1 } } : {}));
      Object.assign(ids, { paddle: price.data.id, paddleSig: sig });
    } catch (e) { errs.paddle = e.message; }
    if (on.polar && ids.polarSig !== sig) try {
      const prod = await polar('POST', '/products/', { name: pl.name.length >= 3 ? pl.name : pl.name + ' plan', recurring_interval: iv, prices: [{ amount_type: 'fixed', price_amount: cents, price_currency: cur }], metadata: { ptd_plan: pl.id } });
      Object.assign(ids, { polar: prod.id, polarSig: sig });
    } catch (e) { errs.polar = e.message; }
    out[pl.id] = ids;
  }
  if (on.lemonsqueezy) try { const j = await lemon('GET', '/variants?page[size]=100'); for (const v of j.data || []) lemonVariants.push({ id: v.id, name: v.attributes.name, price: v.attributes.price / 100, interval: v.attributes.is_subscription ? v.attributes.interval : null, product: v.attributes.product_id }); } catch (e) { errs.lemonsqueezy = e.message; }
  return { ids: out, errs, lemonVariants, on };
}

async function payCheckout(meta, q, origin) {
  const cfg = opsRead(meta.project).pay || {}, pl = (cfg.plans || {})[String(q.plan || '')], prov = cfg.primary;
  if (!pl || !prov || !outKey(PAYV[prov])) return { error: 'off' };
  const ok = origin + (cfg.success ? '/' + cfg.success : '/') + '?paid=1', email = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(q.email || '') ? q.email : undefined, md = { ptd_plan: String(q.plan), ptd_src: String(q.src || '').slice(0, 60), ptd_project: meta.project };
  if (prov === 'stripe') { const sub = !!pl.interval; const j = await stripe('POST', '/checkout/sessions', Object.assign({ mode: sub ? 'subscription' : 'payment', line_items: { 0: { price: pl.ids.stripe, quantity: 1 } }, success_url: ok, cancel_url: origin + '/', metadata: md, customer_email: email }, sub ? { subscription_data: { metadata: md } } : { payment_intent_data: { metadata: md } })); return { url: j.url }; }
  if (prov === 'paddle') { const j = await paddle('POST', '/transactions', { items: [{ price_id: pl.ids.paddle, quantity: 1 }], custom_data: md }); return j.data.checkout && j.data.checkout.url ? { url: j.data.checkout.url } : { error: 'paddle-link' }; }
  if (prov === 'lemonsqueezy') { const st = await lemon('GET', '/stores'); const j = await lemon('POST', '/checkouts', { data: { type: 'checkouts', attributes: { checkout_data: Object.assign({ custom: md }, email ? { email } : {}), product_options: { redirect_url: ok } }, relationships: { store: { data: { type: 'stores', id: String(st.data[0].id) } }, variant: { data: { type: 'variants', id: String(pl.ids.lemonsqueezy) } } } } }); return { url: j.data.attributes.url }; }
  if (prov === 'polar') { const j = await polar('POST', '/checkouts/', Object.assign({ products: [pl.ids.polar], success_url: ok, metadata: md }, email ? { customer_email: email } : {})); return { url: j.url }; }
  return { error: 'off' };
}

function payVerify(prov, raw, H) {
  const sec = outKey({ stripe: 'STRIPE_WEBHOOK_SECRET', paddle: 'PADDLE_WEBHOOK_SECRET', lemonsqueezy: 'LEMONSQUEEZY_WEBHOOK_SECRET', polar: 'POLAR_WEBHOOK_SECRET' }[prov]);
  if (!sec) return false;
  const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const hmac = (key, data, enc = 'hex') => crypto.createHmac('sha256', key).update(data).digest(enc);
  if (prov === 'stripe') { const p = Object.fromEntries(String(H['stripe-signature'] || '').split(',').map(x => x.split('='))); return !!p.t && Math.abs(Date.now() / 1000 - +p.t) < 600 && String(H['stripe-signature']).split(',').filter(x => x.startsWith('v1=')).some(x => eq(x.slice(3), hmac(sec, `${p.t}.${raw}`))); }
  if (prov === 'paddle') { const p = Object.fromEntries(String(H['paddle-signature'] || '').split(';').map(x => x.split('='))); return !!p.ts && Math.abs(Date.now() / 1000 - +p.ts) < 600 && eq(p.h1, hmac(sec, `${p.ts}:${raw}`)); }
  if (prov === 'lemonsqueezy') return eq(H['x-signature'] || '', hmac(sec, raw));
  if (prov === 'polar') { const id = H['webhook-id'], ts = H['webhook-timestamp']; if (!id || !ts || Math.abs(Date.now() / 1000 - +ts) > 600) return false; const key = sec.startsWith('whsec_') ? Buffer.from(sec.slice(6), 'base64') : Buffer.from(sec); const want = hmac(key, `${id}.${ts}.${raw}`, 'base64'); return String(H['webhook-signature'] || '').split(' ').some(x => eq(x.split(',')[1] || '', want)); }
  return false;
}
function payEvent(prov, j) {
  const d = (j && (j.data || j)) || {}, o = d.object || d.attributes || d;
  const md = o.metadata || o.custom_data || (j.meta && j.meta.custom_data) || {};
  const amount = prov === 'stripe' ? (o.amount_total ?? o.amount_paid ?? o.amount ?? 0) / 100 : prov === 'paddle' ? +((o.details && o.details.totals && o.details.totals.total) || 0) / 100 : prov === 'lemonsqueezy' ? (o.total || 0) / 100 : (o.total_amount || o.amount || 0) / 100;
  return { at: Date.now(), provider: prov, type: String(j.type || j.event_type || (j.meta && j.meta.event_name) || ''), amount, currency: String(o.currency || o.currency_code || '').toLowerCase(), email: o.customer_email || (o.customer_details && o.customer_details.email) || o.user_email || (o.customer && o.customer.email) || '', plan: md.ptd_plan || '', src: md.ptd_src || '' };
}
const dbExec = sql => N().exec(sql);
const lit = v => "'" + String(v ?? '').replace(/'/g, "''") + "'";
async function payEntitle(list) {
  if (!list.length) return;
  await dbExec(`create table if not exists public.ptd_customers (email text primary key, plan text, status text, provider text, updated_at timestamptz default now()); alter table public.ptd_customers enable row level security; do $$ begin if not exists (select 1 from pg_policies where tablename = 'ptd_customers' and policyname = 'own row') then create policy "own row" on public.ptd_customers for select to authenticated using (lower(email) = lower(auth.jwt() ->> 'email')); end if; end $$;`);
  await dbExec('insert into public.ptd_customers (email, plan, status, provider, updated_at) values ' + list.map(c => `(${lit(c.email.toLowerCase())}, ${lit(c.plan)}, ${lit(c.status)}, ${lit(c.provider)}, now())`).join(', ') + ' on conflict (email) do update set plan = excluded.plan, status = excluded.status, provider = excluded.provider, updated_at = now();');
}

async function payData(q) {
  const on = payOn(), pays = [], subs = [], errs = {}, since = Math.floor(Date.now() / 1000) - 90 * 86400;
  if (on.stripe) try {
    const ss = await stripe('GET', `/checkout/sessions?limit=100&status=complete&created[gte]=${since}`);
    for (const x of ss.data || []) pays.push({ provider: 'stripe', id: x.id, at: x.created * 1000, amount: (x.amount_total || 0) / 100, currency: x.currency, email: (x.customer_details && x.customer_details.email) || '', plan: (x.metadata || {}).ptd_plan || '', src: (x.metadata || {}).ptd_src || '' });
    const rf = await stripe('GET', `/refunds?limit=100&created[gte]=${since}`);
    for (const x of rf.data || []) pays.push({ provider: 'stripe', id: x.id, at: x.created * 1000, amount: -(x.amount || 0) / 100, currency: x.currency, refund: true });
    const sb = await stripe('GET', '/subscriptions?status=all&limit=100&expand[]=data.customer');
    for (const x of sb.data || []) { const it = x.items.data[0] || {}, pr = it.price || {}; subs.push({ provider: 'stripe', id: x.id, status: x.status, amount: (pr.unit_amount || 0) / 100, currency: pr.currency, interval: pr.recurring && pr.recurring.interval, email: (x.customer && x.customer.email) || '', plan: (x.metadata || {}).ptd_plan || '', started: x.start_date * 1000, canceled: x.canceled_at ? x.canceled_at * 1000 : null }); }
  } catch (e) { errs.stripe = e.message; }
  if (on.paddle) try {
    const t = await paddle('GET', '/transactions?status=completed,paid&include=customer&per_page=30');
    for (const x of t.data || []) pays.push({ provider: 'paddle', id: x.id, at: Date.parse(x.created_at), amount: +((x.details && x.details.totals && x.details.totals.total) || 0) / 100, currency: String(x.currency_code || '').toLowerCase(), email: (x.customer && x.customer.email) || '', plan: (x.custom_data || {}).ptd_plan || '', src: (x.custom_data || {}).ptd_src || '' });
    const sb = await paddle('GET', '/subscriptions?per_page=200');
    for (const x of sb.data || []) { const it = (x.items || [])[0] || {}, pr = it.price || {}; subs.push({ provider: 'paddle', id: x.id, status: x.status, amount: +((pr.unit_price && pr.unit_price.amount) || 0) / 100, currency: String(x.currency_code || '').toLowerCase(), interval: x.billing_cycle && x.billing_cycle.interval, email: '', plan: (x.custom_data || {}).ptd_plan || '', started: Date.parse(x.started_at || x.created_at), canceled: x.canceled_at ? Date.parse(x.canceled_at) : null }); }
  } catch (e) { errs.paddle = e.message; }
  if (on.lemonsqueezy) try {
    const o = await lemon('GET', '/orders?page[size]=100');
    for (const x of o.data || []) { const a = x.attributes; pays.push({ provider: 'lemonsqueezy', id: x.id, at: Date.parse(a.created_at), amount: (a.refunded ? 0 : a.total) / 100, currency: String(a.currency || '').toLowerCase(), email: a.user_email || '', plan: '', src: '', refund: !!a.refunded }); }
    const sb = await lemon('GET', '/subscriptions?page[size]=100');
    for (const x of sb.data || []) { const a = x.attributes; subs.push({ provider: 'lemonsqueezy', id: x.id, status: a.status, amount: null, currency: '', interval: null, variant: a.variant_id, email: a.user_email || '', plan: '', started: Date.parse(a.created_at), canceled: a.cancelled ? Date.parse(a.updated_at) : null }); }
  } catch (e) { errs.lemonsqueezy = e.message; }
  if (on.polar) try {
    const o = await polar('GET', '/orders/?limit=100');
    for (const x of o.items || []) pays.push({ provider: 'polar', id: x.id, at: Date.parse(x.created_at), amount: ((x.total_amount || 0) - (x.refunded_amount || 0)) / 100, currency: x.currency, email: (x.customer && x.customer.email) || '', plan: (x.metadata || {}).ptd_plan || '', src: (x.metadata || {}).ptd_src || '' });
    const sb = await polar('GET', '/subscriptions/?limit=100');
    for (const x of sb.items || []) subs.push({ provider: 'polar', id: x.id, status: x.status, amount: (x.amount || 0) / 100, currency: x.currency, interval: x.recurring_interval, email: (x.customer && x.customer.email) || '', plan: (x.metadata || {}).ptd_plan || '', started: Date.parse(x.started_at || x.created_at), canceled: x.canceled_at ? Date.parse(x.canceled_at) : null });
  } catch (e) { errs.polar = e.message; }
  const ev = (opsRead(String(q.project || '')).pay || {}).events || [];

  if (q.cloud) { const m = new Map(); for (const x of subs) if (x.email) m.set(x.email, { email: x.email, plan: x.plan, status: x.status, provider: x.provider }); for (const x of pays) if (x.email && !x.refund && !m.has(x.email)) m.set(x.email, { email: x.email, plan: x.plan, status: 'paid', provider: x.provider }); try { await payEntitle([...m.values()]); } catch (e) { errs.cloud = e.message; } }
  return { on, pays, subs, events: ev.slice(-500), errs };
}

const RLM = new Map();
function slidingLimit(key, limit, windowMs) {
  const now = Date.now(), cur = Math.floor(now / windowMs), e = RLM.get(key) || { w: cur, n: 0, p: 0 };
  if (e.w !== cur) { e.p = e.w === cur - 1 ? e.n : 0; e.n = 0; e.w = cur; }
  e.at = now; RLM.set(key, e);
  if (e.p * (1 - (now % windowMs) / windowMs) + e.n >= limit) return false;
  e.n++; return true;
}
setInterval(() => { const now = Date.now(); for (const [k, e] of RLM) if (now - e.at > 3600e3) RLM.delete(k); }, 600e3).unref();
async function turnstileOk(token, ip) {
  if (!token) return false;
  try { const j = await jget('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ secret: turnstileKeys(envAll()).secret, response: String(token), remoteip: ip }) }); return !!j.success; } catch (e) { return false; }
}

const ipHash = (pj, req) => crypto.createHash('sha256').update(pj + clientIp(req)).digest('hex').slice(0, 12);
const abuseLog = (pj, item, why, iph) => opsUpdate(pj, v => { const a = v.abuse || (v.abuse = {}); a.log = (a.log || []).concat({ at: Date.now(), item, why, ip: iph }).slice(-3000); });

async function guard(pj, item, req, q, email, meta) {
  const A = opsRead(pj).abuse || {}, cfg = (A.items || {})[item] || {}, ip = clientIp(req), iph = ipHash(pj, req);
  let why = null;
  if ((A.block || []).includes(iph)) why = 'blocked';
  else if (cfg.ts === 'on' && ((meta || {}).ts || []).includes(item) && !(await turnstileOk(q && q.cf_turnstile, ip))) why = 'captcha';
  else if (+cfg.rl > 0 && !slidingLimit(`${pj}:${item}:${ip}`, +cfg.rl, 60000)) why = 'rate';
  else if (cfg.disp === 'block' && email && isDisposable(email)) why = 'disposable';
  if (why) abuseLog(pj, item, why, iph);
  return why;
}
const deny = (res, why) => { res.writeHead(why === 'rate' ? 429 : 403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ error: why })); };

const ABUSE_PATHS = { feedback: '/_api/feedback', ref: '/_api/ref/join', subscribe: '/_api/subscribe', checkout: '/_api/checkout', request: '/_api/privacy-request' };
async function cfEdge(domain, items) {
  const tok = outKey('CLOUDFLARE_API_TOKEN'); if (!tok || !domain) return { skipped: true };
  const H = { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, parts = domain.split('.');
  let zone = null;
  for (let i = 0; i < parts.length - 1 && !zone; i++) { const j = await jget('https://api.cloudflare.com/client/v4/zones?name=' + parts.slice(i).join('.'), { headers: H }); zone = (j.result || [])[0]; }
  if (!zone) return { error: 'zone' };
  const base = `https://api.cloudflare.com/client/v4/zones/${zone.id}/rulesets/phases/http_ratelimit/entrypoint`;
  const cur = await jget(base, { headers: H }).catch(() => ({ result: { rules: [] } }));
  const keep = ((cur.result && cur.result.rules) || []).filter(r => !String(r.description || '').startsWith('ptd:')).map(r => { const x = Object.assign({}, r); delete x.id; delete x.version; delete x.last_updated; delete x.ref; return x; });
  const mine = period => Object.entries(items).filter(([k, c]) => ABUSE_PATHS[k] && +c.rl > 0).map(([k, c]) => ({ description: 'ptd:' + k, expression: `(http.host eq "${domain}" and http.request.uri.path eq "${ABUSE_PATHS[k]}")`, action: 'block', ratelimit: { characteristics: ['ip.src', 'cf.colo.id'], period, requests_per_period: Math.max(1, Math.ceil(+c.rl * period / 60)), mitigation_timeout: period } }));
  try { await jget(base, { method: 'PUT', headers: H, body: JSON.stringify({ rules: keep.concat(mine(60)) }) }); return { ok: true, period: 60 }; }
  catch (e) { await jget(base, { method: 'PUT', headers: H, body: JSON.stringify({ rules: keep.concat(mine(10)) }) }); return { ok: true, period: 10 }; }
}

async function abuseApply(q) {
  const pj = String(q.project || ''), items = q.items || {}, out = {};
  opsUpdate(pj, v => { v.abuse = Object.assign(v.abuse || {}, { items, at: Date.now() }); });
  if (q.edge) try { out.edge = await cfEdge(String(q.domain || ''), items); } catch (e) { out.edge = { error: String(e.message).slice(0, 200) }; }
  if ('auth' in items && fs.existsSync(path.join(PDIR(pj), 'neon.json'))) try { await N(pj).pushEnv(envAll()); out.auth = { ok: true }; } catch (e) { out.auth = { error: String(e.message).slice(0, 200) }; }
  return out;
}

const fbChannels = pj => ({ widget: true, github: !!gitConf(pj), zendesk: !!(envAll().ZENDESK_API_TOKEN), telegram: !!(envAll().TELEGRAM_BOT_TOKEN) });

const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', png: 'image/png', svg: 'image/svg+xml', ico: 'image/x-icon', json: 'application/json', webp: 'image/webp', jpg: 'image/jpeg', txt: 'text/plain; charset=utf-8', xml: 'application/xml' };

const host = http.createServer((req, res) => {
  const h = String(req.headers.host || '').toLowerCase(), m = h.match(new RegExp(`^([a-z0-9-]+)\\.localhost:${HOSTPORT}$`));
  let slug = m && m[1];
  if (!slug) {
    const name = h.replace(/:\d+$/, ''), owner = domainOwnerOf(name), meta = owner && siteMeta(owner), d = meta && meta.domains.find(x => x.name === name);
    if (d && d.status === 'live') {
      const main = meta.domains.find(x => x.primary && x.status === 'live');
      if (main && main.name !== name) { res.writeHead(302, { Location: `${req.headers['x-forwarded-proto'] || 'http'}://${main.name}${req.url}` }); res.end(); return; }
      slug = owner;
    }
  }
  if (!slug || !SLUG.test(slug) || !fs.existsSync(path.join(SITES, slug, 'index.html'))) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('404'); return; }
  const dir = path.join(SITES, slug), url = decodeURIComponent(req.url.split('?')[0]);
  if (req.url.startsWith('/_auth/')) {
    const meta = siteMeta(slug) || {};
    if (!meta.project) { res.writeHead(404); res.end(); return; }
    let body = '';
    req.on('data', d => { body += d; if (body.length > 200000) req.destroy(); });
    req.on('end', async () => {
      const A = opsRead(meta.project).abuse || {}, iph = ipHash(meta.project, req);
      if ((A.block || []).includes(iph)) { abuseLog(meta.project, 'auth', 'blocked', iph); return deny(res, 'blocked'); }
      const name = h.replace(/:\d+$/, ''), d = (meta.domains || []).find(x => x.name === name && x.status === 'live');
      N(meta.project).proxyAuth(req, res, req.url.slice('/_auth'.length), d ? 'https://' + d.name : siteUrl(slug).replace(/\/$/, ''), body, true, clientIp(req), (meta.ts || []).includes('auth'));
    });
    return;
  }

  if (req.method === 'GET' && /^\/r\/[a-z0-9]{3,16}$/.test(url)) {
    const meta = siteMeta(slug) || {};
    if (meta.project) chCount(meta.project, 'chHits', url.slice(3));
    res.writeHead(302, { Location: '/?src=' + url.slice(3), 'Cache-Control': 'no-store' }); res.end(); return;
  }
  if (req.method === 'GET' && /^\/i\/[a-z0-9]{6,8}$/.test(url)) {
    const meta = siteMeta(slug) || {};
    if (meta.project) opsUpdate(meta.project, v => { const R = v.ref || (v.ref = { parts: [], clicks: {}, salt: crypto.randomBytes(12).toString('hex') }); R.clicks[url.slice(3)] = (R.clicks[url.slice(3)] || 0) + 1; });
    res.writeHead(302, { Location: '/?ref=' + url.slice(3), 'Cache-Control': 'no-store' }); res.end(); return;
  }
  if ((req.method === 'POST' && url === '/_api/ref/join') || (req.method === 'GET' && url === '/_api/ref/me')) {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 4000) req.destroy(); });
    req.on('end', async () => {
      let q = {}; try { q = JSON.parse(body); } catch (e) {}
      const meta = siteMeta(slug) || {};
      let out = { error: 'off' };
      if (meta.project) {
        if (url === '/_api/ref/join') { const why = await guard(meta.project, 'ref', req, q, q.email, meta); if (why) return deny(res, why); out = refJoin(meta.project, q, clientIp(req)); }
        else { const R = opsRead(meta.project).ref, code = new URLSearchParams(req.url.split('?')[1] || '').get('code'), me = R && R.parts.find(x => x.code === code); out = me ? refMe(R, me) : { error: 'none' }; }
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(out));
    });
    return;
  }
  if (req.method === 'POST' && (url === '/_api/checkout' || /^\/_api\/pay\/hook\/(stripe|paddle|lemonsqueezy|polar)$/.test(url))) {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 1000000) req.destroy(); });
    req.on('end', async () => {
      const meta = siteMeta(slug) || {};
      if (url === '/_api/checkout') {
        let q = {}; try { q = JSON.parse(body); } catch (e) {}
        const why = meta.project && await guard(meta.project, 'checkout', req, q, q.email, meta);
        if (why) return deny(res, why);
        const origin = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`;
        const out = meta.project ? await payCheckout(meta, q, origin).catch(e => ({ error: String(e.message).slice(0, 200) })) : { error: 'off' };
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(out)); return;
      }
      const prov = url.split('/').pop();
      if (!meta.project || !payVerify(prov, body, req.headers)) { res.writeHead(400); res.end(); return; }
      let j = {}; try { j = JSON.parse(body); } catch (e) {}
      const e = payEvent(prov, j);
      opsUpdate(meta.project, v => { v.pay = v.pay || {}; v.pay.events = (v.pay.events || []).concat(e).slice(-3000); });
      if (e.email && /paid|completed|created|active|order_created|subscription/.test(e.type)) payEntitle([{ email: e.email, plan: e.plan, status: /cancel|refund|deleted|expired/.test(e.type) ? 'canceled' : 'active', provider: prov }]).catch(() => {});
      res.writeHead(200); res.end('ok');
    });
    return;
  }
  if (req.method === 'POST' && url === '/_api/subscribe') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 4000) req.destroy(); });
    req.on('end', async () => {
      let q = {}; try { q = JSON.parse(body); } catch (e) {}
      const meta = siteMeta(slug) || {}, why = meta.project && await guard(meta.project, 'subscribe', req, q, q.email, meta);
      if (why) return deny(res, why);
      const out = meta.project ? await subscribe(meta, q, clientIp(req), h).catch(() => ({ error: 'upstream' })) : { error: 'off' };
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(out));
    });
    return;
  }
  if (req.method === 'POST' && url === '/_api/ev') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 4000) req.destroy(); });
    req.on('end', () => {
      let q = {}; try { q = JSON.parse(body); } catch (e) {}
      const meta = siteMeta(slug) || {};
      if (meta.project && /^[a-z0-9]{6,40}$/.test(String(q.vid || ''))) opsUpdate(meta.project, v => { v.chEv = (v.chEv || []).concat({ at: Date.now(), vid: String(q.vid), src: String(q.src || '').slice(0, 80), page: String(q.page || '').slice(0, 40) }).slice(-30000); });
      res.writeHead(204); res.end();
    });
    return;
  }
  if (req.method === 'POST' && (url === '/_api/consent' || url === '/_api/privacy-request')) {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 20000) req.destroy(); });
    req.on('end', async () => {
      let q = {}; try { q = JSON.parse(body); } catch (e) {}
      const meta = siteMeta(slug) || {}, country = String(req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'] || '').slice(0, 2).toUpperCase() || null;
      if (meta.project && url === '/_api/privacy-request') { const why = await guard(meta.project, 'request', req, q, q.email, meta); if (why) return deny(res, why); }
      if (meta.project) opsUpdate(meta.project, v => {
        if (url === '/_api/consent') { v.consent = (v.consent || []).concat({ at: Date.now(), a: q.a ? 1 : 0, m: q.m ? 1 : 0, gpc: q.gpc ? 1 : 0, country }).slice(-5000); }
        else if (String(q.email || '').trim()) v.requests = (v.requests || []).concat({ id: Math.random().toString(36).slice(2, 10), at: Date.now(), type: String(q.type || 'access').slice(0, 20), email: String(q.email).slice(0, 200), detail: String(q.detail || '').slice(0, 3000), lang: String(req.headers['accept-language'] || '').slice(0, 40), country, status: 'new' }).slice(-2000);
      });
      res.writeHead(204); res.end();
    });
    return;
  }
  if (req.method === 'POST' && url === '/_api/feedback') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 20000) req.destroy(); });
    req.on('end', async () => {
      let q = {}; try { q = JSON.parse(body); } catch (e) {}
      const meta = siteMeta(slug) || {};
      if (meta.project && String(q.text || '').trim()) { const why = await guard(meta.project, 'feedback', req, q, meta); if (why) return deny(res, why); }
      if (meta.project && String(q.text || '').trim()) fbAdd(meta.project, [{ channel: 'widget', text: String(q.text).slice(0, 2000), page: String(q.page || '').slice(0, 40) || null, who: q.email ? String(q.email).slice(0, 120) : null }]);
      res.writeHead(204); res.end();
    });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  let name = url === '/' ? 'index.html' : url.slice(1);
  if (LANG_DIR.test(name.replace(/\/$/, ''))) name = name.replace(/\/$/, '') + '/index.html';
  if (!/\.[a-z0-9]+$/.test(name)) name += '.html';
  let file = path.join(dir, name);
  if (!siteFileOk(name) || /\.ab-[a-z0-9-]+\.html$/.test(name) || !fs.existsSync(file)) { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(fs.existsSync(path.join(dir, '404.html')) ? fs.readFileSync(path.join(dir, '404.html')) : '404'); return; }

  if (name.endsWith('.html') && req.method === 'GET') {
    const meta = siteMeta(slug) || {};
    if (meta.project) {
      chCount(meta.project, 'chViews', 'all');
      let ref = ''; try { ref = new URL(String(req.headers.referer || '')).hostname.replace(/^www\./, ''); } catch (e) {}
      if (ref && ref !== h.replace(/:\d+$/, '') && !ref.endsWith('.localhost')) chCount(meta.project, 'chRefs', ref.slice(0, 80));
    }
  }

  const hdr = { 'Content-Type': MIME[name.split('.').pop()] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
  if (name.endsWith('.html')) {
    const base = name.slice(0, -5), alt = fs.readdirSync(dir).map(f => f.match(/^(.+)\.ab-([a-z0-9-]+)\.html$/)).find(m => m && m[1] === base);
    if (alt) {
      const ck = 'ptdab_' + alt[2].replace(/-/g, '_'), m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + ck + '=([ab])'));

      const ok = /(?:^|;\s*)ptd_consent=a1/.test(String(req.headers.cookie || ''));
      const v = !ok ? 'a' : m ? m[1] : Math.random() < .5 ? 'a' : 'b';
      if (ok && !m) hdr['Set-Cookie'] = `${ck}=${v}; Path=/; Max-Age=7776000; SameSite=Lax`;
      if (v === 'b') file = path.join(dir, alt[0]);
      hdr['Cache-Control'] = 'no-store';
    }
  }
  res.writeHead(200, hdr);
  res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(file));
});

const server = http.createServer((req, res) => {
  const origin = req.headers.origin, url = req.url.split('?')[0];
  if (req.headers.host !== `127.0.0.1:${PORT}`) { res.writeHead(403); res.end(); return; }
  const head = { 'Content-Type': 'application/json' };

  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    let html;
    try { html = fs.readFileSync(path.join(APPDIR, 'index.html')); } catch (e) { res.writeHead(500); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }
  if (req.method === 'GET' && url === '/ping') { res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end('{"ok":true}'); return; }
  if (url === '/mcp') return CTX.run({ pid: (mirror && mirror.pid) || '' }, () => mcpHandle(req, res));

  if (req.method !== 'GET' && origin !== APP) { res.writeHead(403); res.end(); return; }

  if (req.method === 'GET' && url.startsWith('/feel/')) {
    const m = url.match(/^\/feel\/(?:([a-z0-9-]{1,60})\.html|thumb\/([a-z0-9-]{1,60})\.jpg)$/);
    const f = m && path.join(HERE, 'feel', m[1] ? m[1] + '.html' : path.join('thumb', m[2] + '.jpg'));
    if (!f || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': m[1] ? 'text/html; charset=utf-8' : 'image/jpeg', 'Cache-Control': 'max-age=3600', 'X-Content-Type-Options': 'nosniff' });
    res.end(fs.readFileSync(f));
    return;
  }
  if (req.method === 'GET' && (url === '/vendor/logos.json' || url === '/vendor/flags.json' || url === '/vendor/lucide.json')) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    res.end(fs.readFileSync(path.join(HERE, 'vendor', url.slice(8))));
    return;
  }
  if (req.method === 'GET' && /^\/vendor\/fonts\/(Geist|GeistMono)-Variable\.woff2$/.test(url)) {
    const f = path.join(HERE, 'vendor', url.slice(8));
    if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'max-age=31536000' });
    res.end(fs.readFileSync(f));
    return;
  }

  if (req.method === 'GET' && (url === '/oauth/start' || url === '/oauth/cb')) {
    const sp = new URL(req.url, APP).searchParams, page = ok => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(`<!doctype html><meta charset="utf-8"><body style="margin:0;height:100vh;display:grid;place-items:center;background:#f6f5f2"><svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="${ok ? '#1f9d55' : '#d64545'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ok ? '<path d="M5 12.5l4.5 4.5L19 7.5"/>' : '<path d="M7 7l10 10M17 7L7 17"/>'}</svg><script>${ok ? 'setTimeout(()=>window.close(),900)' : ''}</script>`); };
    if (url === '/oauth/start') {
      const id = String(sp.get('id') || ''), c = secrets()[id];
      if (!OAUTH[id] || !c) return page(false);
      const st = crypto.randomBytes(16).toString('hex');
      oauthState[st] = { id, at: Date.now() };
      res.writeHead(302, { Location: OAUTH[id].url(c.env || {}, st) }); res.end(); return;
    }
    const st = oauthState[sp.get('state') || ''];
    delete oauthState[sp.get('state') || ''];
    if (!st || Date.now() - st.at > 900000) return page(false);
    oauthTake(st.id, sp.get('code') || sp.get('auth_code') || '').then(r => page(r.ok));
    return;
  }

  if (req.method === 'GET' && url === '/ai-core.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(path.join(HERE, 'ai-core.mjs')));
    return;
  }
  if (req.url.startsWith('/cloud/auth/')) {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 200000) req.destroy(); });
    req.on('end', () => CTX.run({ pid: pidOf(req) }, () => N().proxyAuth(req, res, req.url.slice('/cloud/auth'.length), APP, body, false, clientIp(req))));
    return;
  }
  if (req.method === 'POST' && url.startsWith('/cloud/')) {
    let body = '';
    req.on('data', d => { body += d; if (body.length > (url === '/cloud/publish' || url === '/cloud/git-push' ? 40000000 : 200000)) req.destroy(); });
    const pid = pidOf(req);
    req.on('end', () => CTX.run({ pid }, async () => {
      let q = {};
      try { q = body ? JSON.parse(body) : {}; } catch (e) {}
      const done = o => { res.writeHead(200, head); res.end(JSON.stringify(o)); };
      try {
        if (url === '/cloud/status') return done(await cloudStatus());
        if (url === '/cloud/publish') return done(await publish(q));
        if (url === '/cloud/unpublish') return done(unpublish(q));
        if (url === '/cloud/domain') return done(await domainOp(q));
        if (url === '/cloud/git-connect') return done(await gitConnect(q));

        if (url === '/cloud/fb') { const pj = String(q.project || ''); return done({ feedback: opsRead(pj).feedback || [], channels: fbChannels(pj), insights: opsRead(pj).insights || [] }); }
        if (url === '/cloud/abuse') { const A = opsRead(String(q.project || '')).abuse || {}; return done({ items: A.items || null, log: (A.log || []).slice(-1000), block: A.block || [], at: A.at || 0, keys: { cloudflare: !!outKey('CLOUDFLARE_API_TOKEN') }, sitekey: turnstileKeys(envAll()).site }); }
        if (url === '/cloud/abuse-apply') return done(await abuseApply(q));
        if (url === '/cloud/site-file') {
          const slug = String(q.slug || ''), project = String(q.project || ''), dir = path.join(SITES, slug);
          if (!SLUG.test(slug) || q.name !== 'ptd-db.js' || typeof q.body !== 'string' || !project || !fs.existsSync(path.join(dir, 'index.html'))) return done({ ok: false, error: 'input' });
          if ((siteMeta(slug) || {}).project !== project) return done({ ok: false, error: 'taken' });
          const tmp = path.join(dir, '.ptd-db.js.tmp'); fs.writeFileSync(tmp, q.body); fs.renameSync(tmp, path.join(dir, 'ptd-db.js'));
          return done({ ok: true });
        }
        if (url === '/cloud/auth-switch') {
          const pj = String(q.project || ''), key = String(q.key || ''), val = String(q.value || '');
          if (!pj || !['anon', 'signup', 'hibp'].includes(key) || !['on', 'off', 'design'].includes(val)) return done({ ok: false, error: 'input' });
          opsUpdate(pj, v => { const a = v.abuse || (v.abuse = {}); a.items = a.items || {}; const au = a.items.auth = Object.assign({}, a.items.auth || {}); if (val === 'design') delete au[key]; else au[key] = val; });
          try { if (fs.existsSync(path.join(PDIR(pj), 'neon.json'))) await N(pj).pushEnv(envAll()); return done({ ok: true }); } catch (e) { return done({ ok: false, error: String(e.message).slice(0, 200) }); }
        }
        if (url === '/cloud/abuse-block') { opsUpdate(String(q.project || ''), v => { const a = v.abuse || (v.abuse = {}); a.block = (a.block || []).filter(x => x !== q.ip); if (q.on) a.block.push(String(q.ip).slice(0, 20)); }); return done({ ok: true }); }
        if (url === '/cloud/pay-on') return done({ on: payOn(), hooks: { stripe: !!outKey('STRIPE_WEBHOOK_SECRET'), paddle: !!outKey('PADDLE_WEBHOOK_SECRET'), lemonsqueezy: !!outKey('LEMONSQUEEZY_WEBHOOK_SECRET'), polar: !!outKey('POLAR_WEBHOOK_SECRET') } });
        if (url === '/cloud/pay-sync') { try { return done(await paySync(q)); } catch (e) { return done({ error: String(e.message).slice(0, 300) }); } }
        if (url === '/cloud/pay-config') { opsUpdate(String(q.project || ''), v => { v.pay = Object.assign(v.pay || {}, { primary: q.primary || null, success: q.success || null, plans: q.plans || {} }); }); return done({ ok: true }); }
        if (url === '/cloud/pay-data') { try { return done(await payData(q)); } catch (e) { return done({ error: String(e.message).slice(0, 300) }); } }
        if (url === '/cloud/sub') { const v = opsRead(String(q.project || '')); if (!outKey('BEEHIIV_API_KEY')) return done({ on: false, pub: (v.subs || {}).pub || null }); try { return done(Object.assign({ on: true, pub: (v.subs || {}).pub || null }, await SUBS.pubs())); } catch (e) { return done({ on: true, error: String(e.message).slice(0, 200) }); } }
        if (url === '/cloud/sub-pub') { opsUpdate(String(q.project || ''), v => { v.subs = Object.assign(v.subs || {}, { pub: q.pub || null }); }); return done({ ok: true }); }
        if (url === '/cloud/sub-detail') { try { return done(await SUBS.detail(q)); } catch (e) { return done({ error: String(e.message).slice(0, 200) }); } }
        if (url === '/cloud/sub-draft') { try { return done(await SUBS.draft(q)); } catch (e) { return done({ error: String(e.message).slice(0, 200) }); } }
        if (url === '/cloud/radar') { const R = opsRead(String(q.project || '')).radar || {}; return done({ at: R.at || 0, changes: R.changes || [], reviews: R.reviews || [], posts: R.posts || [], demand: R.demand || [] }); }
        if (url === '/cloud/radar-scan') return done(await radarScan(String(q.project || ''), q));
        if (url === '/cloud/radar-save') { opsUpdate(String(q.project || ''), v => { v.radar = v.radar || {}; if (q.changes) v.radar.changes = (v.radar.changes || []).concat(q.changes).slice(-300); if (q.demand) v.radar.demand = q.demand; if (q.setChanges) v.radar.changes = q.setChanges; }); return done({ ok: true }); }
        if (url === '/cloud/ref') { const R = opsRead(String(q.project || '')).ref || { parts: [], clicks: {} }; return done({ parts: R.parts.map(x => Object.assign({}, x, { ip: undefined })), clicks: R.clicks }); }
        if (url === '/cloud/ref-update') { opsUpdate(String(q.project || ''), v => { const x = v.ref && v.ref.parts.find(y => y.id === q.id); if (x) { x.delivered = x.delivered || {}; if (q.delivered) x.delivered[String(q.key)] = Date.now(); else delete x.delivered[String(q.key)]; if ('flag' in q) x.flag = q.flag || null; } }); return done({ ok: true }); }
        if (url.startsWith('/cloud/out-')) { const fn = { 'out-status': 'status', 'out-targets': 'targets', 'out-post': 'post', 'out-apollo': 'apolloSearch', 'out-enrich': 'apolloEnrich', 'out-leads': 'leads', 'out-icreate': 'instantlyCreate', 'out-stats': 'stats' }[url.slice(7)]; if (!fn) return done({ error: 'none' }); try { return done(await OUT[fn](q)); } catch (e) { return done({ error: String(e.message || e).slice(0, 300) }); } }
        if (url === '/cloud/ch') { const v = opsRead(String(q.project || '')); return done({ hits: v.chHits || {}, views: v.chViews || {}, refs: v.chRefs || {}, ev: v.chEv || [], ext: v.chExt || {} }); }
        if (url === '/cloud/ch-pull') return done(await chPull(String(q.project || ''), q.channels, String(q.domain || '')));
        if (url === '/cloud/legal') { const v = opsRead(String(q.project || '')); return done({ requests: v.requests || [], consent: v.consent || [] }); }
        if (url === '/cloud/legal-update') { opsUpdate(String(q.project || ''), v => { const r = (v.requests || []).find(x => x.id === q.id); if (r && ['new', 'done'].includes(q.status)) r.status = q.status; }); return done({ ok: true }); }
        if (url === '/cloud/ab-start') return done(await abStart(q));
        if (url === '/cloud/ab-results') return done(await abResults(q));
        if (url === '/cloud/ab-end') return done(await abEnd(q));
        if (url === '/cloud/fb-pull') return done({ got: await fbPull(String(q.project || '')) });
        if (url === '/cloud/fb-import') return done({ added: fbAdd(String(q.project || ''), (q.items || []).map(x => ({ channel: 'import', text: x.text, page: x.page || null }))) });
        if (url === '/cloud/fb-update') { const pj = String(q.project || ''); opsUpdate(pj, v => { for (const u of q.updates || []) { const f = (v.feedback || []).find(x => x.id === u.id); if (f) { if (u.cls) f.cls = u.cls; if (u.status) f.status = u.status; } } if (q.insights) v.insights = q.insights; }); return done({ ok: true }); }

        if (url === '/cloud/mcp-mirror') { mirror = q; fs.writeFileSync(MIRF, JSON.stringify(q), { mode: 0o600 }); return done({ ok: true }); }
        if (url === '/cloud/mcp-pending') return done({ pending: pendingWrite });
        if (url === '/cloud/mcp-done') { if (pendingWrite && pendingWrite.id === q.id) { writeResults.set(q.id, { status: q.approved ? 'approved' : 'rejected', result: q.result || null }); pendingWrite = null; } return done({ ok: true }); }
        if (url === '/cloud/mcp-info') return done({ url: `${APP}/mcp`, token: mcpToken(!!q.rotate) });
        if (url === '/cloud/git-status') { const c = gitConf(String(q.project || '')); return done(c ? { connected: true, owner: c.owner, repo: c.repo, url: `https://github.com/${c.owner}/${c.repo}` } : { connected: false }); }
        if (url === '/cloud/git-push') return done(await gitPush(q));
        if (url === '/cloud/git-pull') return done(await gitPull(q));
        if (url === '/cloud/git-drop') return done(gitDrop(q));
        if (url === '/cloud/site') { const slug = String(q.slug || ''); const m = SLUG.test(slug) ? siteMeta(slug) : null; return done({ exists: !!m, mine: !m || m.project === q.project, at: m && m.at, url: siteUrl(slug) }); }
        if (url === '/cloud/connectors') return done({ connected: connectorsOut() });
        if (url === '/cloud/connect') return done(await connectorSet(q));
        if (url === '/cloud/oauth-code') return done(await oauthTake(String(q.id || ''), String(q.code || '')));
        if (url === '/cloud/keygen') return done(keyGen(String(q.id || '')));
        if (url === '/cloud/disconnect') return done(await connectorDrop(String(q.id || '')));
        if (url === '/cloud/mcp') return done({ list: mcpList() });
        if (url === '/cloud/mcp-add') return done(mcpAdd(q));
        if (url === '/cloud/mcp-drop') return done(mcpDrop(String(q.id || '')));
        if (url === '/cloud/registry') return done(await mcpRegistry(q));
        if (url === '/cloud/own') return done(await ownConnect(q));
        if (url === '/cloud/own-forget') { fs.rmSync(OWNF(), { force: true }); setTgt('hosted'); return done(await cloudStatus()); }
        if (url === '/cloud/start') return done(await cloudPower(true));
        if (url === '/cloud/stop') return done(await cloudPower(false));

        if (url === '/cloud/reset') {
          try { await N().reset(!!q.keep, !!q.published); console.log(`[${new Date().toLocaleTimeString()}] ${q.keep ? 'Backend strategy, Function removed, Save table and data (Rewrite) ' : 'Backend emptied'}`); return done({ ok: true }); }
          catch (e) { console.log(`[${new Date().toLocaleTimeString()}] Backend deletion failed: ${String(e.message).slice(0, 200)}`); return done({ ok: false, error: String(e.message).slice(0, 300) }); }
        }
        if (url === '/cloud/look') return done({ rows: await cloudLook(q) });

        if (url === '/cloud/trace') {
          try {
            if (!(await cloudStatus()).running) return done({ off: true });
            const n = N(), cat = Array.isArray(q.catalog) ? q.catalog : await n.catalog();
            return done(await traceMaterial({ screens: q.screens || {}, pageNames: q.pageNames || {}, calls: q.calls || {}, plan: q.plan, ai: q.ai, runtime: String(q.runtime || ''), template: fs.readFileSync(path.join(HERE, 'neon-api.ts'), 'utf8'), authConfig: fs.readFileSync(path.join(HERE, 'auth-config.mjs'), 'utf8'), catalog: cat, explain: sql => n.explain(sql) }));
          } catch (e) { return done({ error: String(e.message || e.code || 'read failed').slice(0, 300) }); }
        }
        if (url === '/cloud/rules') { try { return done((await cloudStatus()).running ? await rulesSrc() : { off: true }); } catch (e) { return done({ error: String(e.message || e.code || 'read failed').slice(0, 300) }); } }
        if (url === '/cloud/schema') return done({ schema: (await cloudStatus()).running ? await cloudSchema() : null, have: Object.fromEntries(Object.entries(secrets()).map(([id, c]) => [id, { name: c.name, base: c.base, env: Object.fromEntries(Object.keys(c.env || {}).map(k => [k, 1])) }])) });
        if (url === '/cloud/propose') {
          const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
          const app = q.app && typeof q.app === 'object' && q.app.plan ? { plan: q.app.plan, ai: q.app.ai || {} } : null;
          proposals.set(id, { sql: String(q.sql || ''), app, triggers: Array.isArray(q.triggers) ? q.triggers.filter(t => t && /^[A-Za-z_$][\w$]{0,39}$/.test(String(t.name || '')) && /^\S+ \S+ \S+ \S+ \S+$/.test(String(t.cron || ''))).map(t => ({ name: t.name, cron: String(t.cron).trim() })) : [] });
          return done({ id });
        }
        if (url === '/cloud/apply') return done(await cloudApply(q));
        if (url === '/cloud/promote') return done(await N().promote(envAll(), !!q.confirm, q.plan || null));
        if (url === '/cloud/unused') return done(await N().relaxUnused(q.plan || {}));
        if (url === '/cloud/redundant') return done(await N().redundant(q.plan || {}));
        if (url === '/cloud/cleanup') return done(await N().cleanup(q.plan || {}, q.pick || {}));
        if (url === '/cloud/rehearse') { try { return done(await N().rehearse(String(q.sql || ''))); } catch (e) { return done({ error: String(e.message).slice(-1500), net: N().isNet(e) }); } }
        if (url === '/cloud/check-shapes') { try { return done(await N().checkShapes(q.app || {}, q.names || [], q.sql || '')); } catch (e) { return done({ error: String(e.message || e).slice(-1500), net: N().isNet(e) }); } }
        if (url === '/cloud/undeclared') return done(await N().undeclared(q.plan || {}));
        if (url === '/cloud/restore') return done(await N().restoreTo(q.version));
        if (url === '/cloud/api-sync') return done(await N().syncApi(q.app || {}, envAll()));
        if (url === '/cloud/claim-link') return done(await N().claimLink(+q.ttl || 86400, q.redirect || ''));
        if (url === '/cloud/usage') return done(await N().usage(String(q.from || ''), String(q.to || '')));
        if (url === '/cloud/discard-work') return done(await N().discardWork());
        if (url === '/cloud/discard') { proposals.delete(String(q.id || '')); return done({ ok: true }); }
        res.writeHead(404, head); res.end('{}');
      } catch (e) { done({ error: String(e.message || e) }); }
    }));
    return;
  }
  if (req.method === 'POST' && req.url === '/ai') {
    let body = '';
    const pid = pidOf(req);
    req.on('data', d => { body += d; if (body.length > 2000000) req.destroy(); });
    req.on('end', () => CTX.run({ pid }, async () => {
      let q;
      try { q = JSON.parse(body); } catch (e) { res.writeHead(400, head); res.end('{}'); return; }
      delete q.cloudSchema; delete q.have;
      if (q.kind === 'schema' || q.kind === 'backend') q.have = Object.fromEntries(Object.entries(secrets()).map(([id, c]) => [id, { name: c.name, base: c.base, env: Object.fromEntries(Object.keys(c.env || {}).map(k => [k, 1])) }]));
      if (q.kind === 'schema' || q.kind === 'backend' || ((q.kind === 'legal' || q.kind === 'legaldoc') && q.cloud) || (q.cloud && (q.kind === 'screen' || q.kind === 'revise'))) q.cloudSchema = await cloudSchema();
      const parts = aiPromptParts(q);
      if (!parts) { res.writeHead(400, head); res.end('{}'); return; }
      const t0 = Date.now();

      const cache = q.kind !== 'revise' || !!q.batch;
      queue.push({ fixed: cache ? parts.slice(0, -1).filter(Boolean).join('\n\n') : '', text: cache ? parts[parts.length - 1] : parts.filter(Boolean).join('\n\n'), mcp: MCP_KINDS.has(q.kind), done: r => {
        let out = null;
        if (r.code === 0) {
          out = aiParse(q, r.out);
          if ((q.kind === 'schema' || (q.kind === 'backend' && (q.step === 'build' || q.step === 'change'))) && out && !out.none) { const id = Math.random().toString(36).slice(2) + Date.now().toString(36); proposals.set(id, out); out = Object.assign({ id }, out); }
        }
        const what = q.kind === 'spec' ? 'Public styles' : q.kind === 'ctrlui' ? 'Adjust panel controls' : q.kind === 'userflow' ? 'User flow' : q.kind === 'journey' ? 'User journey' : q.kind === 'edit' ? 'Update original view' : q.kind === 'schema' ? (q.fix ? 'Security fix' : 'Backend design') : q.kind === 'audit' ? 'Deep security scan' : q.kind === 'fbclassify' ? 'Feedback Categories' : q.kind === 'fbanalyze' ? 'Feedback Analysis' : q.kind === 'legal' ? 'Compliance review' : q.kind === 'chanalyze' ? 'Channel Analysis' : q.kind === 'refcopy' ? 'Recommended Plan Text' : q.kind === 'rivals' ? 'Find competitors' : q.kind === 'newsletter' ? 'Send email newsletter' : q.kind === 'rivaldiff' ? 'Competitor changes' : q.kind === 'demand' ? 'Demand Discovery' : q.kind === 'social' ? 'Post on social media' : q.kind === 'icp' ? 'Target customers to search criteria' : q.kind === 'coldseq' ? 'Send a cold email' : q.kind === 'legaldoc' ? 'Create policy documents' : q.kind === 'l10n' ? `Page ${q.id} Localize to${q.to}` : q.kind === 'backend' ? (q.step === 'change' ? 'Add to backend' : 'Build backend' + ((q.more || []).length ? ' (Ask again later) ' : '')) : `${q.kind === 'revise' ? 'Change' : 'Generate'}Page ${q.id}${q.round > 1 ? ` (Rule ${q.round} Wheel) ` : ''}${q.kind === 'revise' ? (q.batch ? ' (A batch of) ' : ' (alone) ') : ''}`;
        const u = r.usage || {}, tok = r.usage ? `, Enter ${(u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)} token (Cache Read ${u.cache_read_input_tokens || 0}, Cache write ${u.cache_creation_input_tokens || 0}) , Output ${u.output_tokens || 0} token` : '';
        console.log(`[${new Date().toLocaleTimeString()}] ${what} ${out ? 'Done' : 'failure'}, ${Math.round((Date.now() - t0) / 1000)} s${tok}${out ? '' : ': ' + (r.err || r.out).slice(0, 300)}`);
        if (r.usage) try { fs.mkdirSync(path.dirname(USAGE), { recursive: true }); fs.appendFileSync(USAGE, JSON.stringify({ t: new Date().toISOString(), kind: q.kind, id: q.id || '', what, ok: !!out, secs: Math.round((Date.now() - t0) / 1000), usage: r.usage, cost: r.cost, models: r.models }) + '\n'); } catch (e) {}
        res.writeHead(200, head);
        res.end(JSON.stringify(out || { error: true }));
      } });
      pump();
    }));
    return;
  }
  res.writeHead(404, head);
  res.end();
});
host.listen(HOSTPORT, '127.0.0.1', () => console.log("Site previews on port " + HOSTPORT));
server.listen(PORT, '127.0.0.1', () => console.log("Pure Text Design is running at " + APP));
