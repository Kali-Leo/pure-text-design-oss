// Provision Neon projects, apply migrations and bundle server functions.


import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import pg from 'pg';
import * as esbuild from 'esbuild';
import { getMigrations } from 'better-auth/db/migration';
import { authOptions } from './auth-config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API = 'https://console.neon.tech/api/v2';
const REGION = 'aws-us-east-2';
const DB = 'neondb', BUCKET = 'files', API_FN = 'api';
const FIXED = new Set(['id', 'user_id', 'created_at']);
const SYS_TABLE = /^ptd_/;

export const TURNSTILE_TEST = { site: '1x00000000000000000000AA', secret: '1x0000000000000000000000000000000AA' };
export function turnstileKeys(env = {}) {
  if (process.env.PTD_TURNSTILE_SITEKEY && process.env.PTD_TURNSTILE_SECRET) return { site: process.env.PTD_TURNSTILE_SITEKEY, secret: process.env.PTD_TURNSTILE_SECRET };
  return env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY ? { site: env.TURNSTILE_SITE_KEY, secret: env.TURNSTILE_SECRET_KEY } : TURNSTILE_TEST;
}
const turnstileSecret = env => turnstileKeys(env).secret;
const TIERS = {
  free: { quota: { active_time_seconds: 360000, logical_size_bytes: 1073741824, data_transfer_bytes: 5368709120 }, endpoint: { autoscaling_limit_min_cu: 0.25, autoscaling_limit_max_cu: 2, suspend_timeout_seconds: 300 }, history: 86400 },
  paid: { quota: {}, endpoint: { suspend_timeout_seconds: 300 }, history: 604800 },
};

export function neonBackend(opts) {
  const { pdir, log = () => {} } = opts;

  const apiKey = () => opts.apiKey((state() || {}).tier || (opts.platform && opts.platform() || {}).tier);
  const STATE = () => path.join(pdir(), 'neon.json');
  const state = () => { try { return JSON.parse(fs.readFileSync(STATE(), 'utf8')); } catch (e) { return null; } };
  const saveState = s => { fs.mkdirSync(pdir(), { recursive: true }); fs.writeFileSync(STATE(), JSON.stringify(s, null, 1), { mode: 0o600 }); return s; };
  const MIGDIR = () => path.join(pdir(), 'migrations'), FNDIR = () => path.join(pdir(), 'functions');

  async function api(method, p, body, extra = {}) {
    const key = apiKey();
    if (!key) throw new Error('None Neon The key');
    let r;
    for (let i = 0; ; i++) {
      r = await fetch(API + p, { method, headers: Object.assign({ authorization: 'Bearer ' + key, accept: 'application/json' }, body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}), body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(extra.timeout || 60000) });
      if ((r.status !== 423 && r.status !== 429) || i >= 8) break;
      await new Promise(res => setTimeout(res, Math.min(10000, 1000 * 2 ** i)));
    }
    const t = await r.text();
    let j; try { j = JSON.parse(t); } catch (e) { j = t; }
    if (!r.ok) throw new Error((j && j.message) || (typeof j === 'string' ? j.slice(0, 500) : JSON.stringify(j).slice(0, 500)) || 'http ' + r.status);
    return j;
  }
  const P = () => { const s = state(); if (!s || !s.project) throw new Error('Backend not set up'); return s; };

  async function waitOps(s, ops) {
    for (const op of ops || []) {
      for (let i = 0; i < 120; i++) {
        const o = (await api('GET', `/projects/${s.project}/operations/${op.id}`)).operation || {};
        if (o.status === 'finished' || o.status === 'skipped' || o.status === 'cancelled') break;
        if (o.status === 'failed' || o.status === 'error') throw new Error(`Neon Action ${o.action} failure: ${o.error || ''}`);
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }

  const main = s => ({ branch: s.branch, db: s.db, functions: s.functions || {} });
  const cur = (s = P()) => s.work || main(s);
  const B = (s, br) => `/projects/${s.project}/branches/${br.branch}`;
  const exists = e => /already|exists|duplicate/i.test(e.message || '');

  let building = null;
  function ensure(origins) {
    if (state() && state().ready) return Promise.resolve(state());
    if (building) return building;
    building = (async () => {
      let s = state() || {};
      if (!s.project) {
        const plat = opts.platform && opts.platform(), tier = plat ? (TIERS[plat.tier] ? plat.tier : 'free') : null, T = tier && TIERS[tier];
        const org = plat ? plat.org : ((await api('GET', '/users/me/organizations')).organizations || [])[0]?.id;
        const project = { name: `ptd-${path.basename(pdir())}${tier ? '-' + tier + '-' + Date.now().toString(36) : ''}`, region_id: REGION, org_id: org };
        if (T) Object.assign(project, { settings: { quota: T.quota }, default_endpoint_settings: T.endpoint, history_retention_seconds: T.history });
        const j = await api('POST', '/projects', { project }, { timeout: 120000 });
        s = saveState({ project: j.project.id, branch: j.branch.id, org, tier, functions: {}, domains: [] });
        log(`Neon Project is built: ${j.project.id}`);
      }
      const br = await setupBranch(s, main(s));
      const t = state();
      s = saveState(Object.assign(t, { db: br.db, domains: [...new Set([...(t.domains || []), ...(origins || [])])] }));
      fnEnv({});
      s = saveState(Object.assign(state(), { ready: true }));
      log('Neon Backend ready');
      return s;
    })().finally(() => { building = null; });
    return building;
  }

  async function setupBranch(s, br) {
    await waitBranch(s, br);
    if (!br.db) { const u = await api('GET', `/projects/${s.project}/connection_uri?database_name=${DB}&role_name=neondb_owner&pooled=false&branch_id=${br.branch}`); br.db = u.uri; }
    try { await api('POST', `${B(s, br)}/buckets`, { name: BUCKET, access_level: 'private' }); } catch (e) { if (!exists(e)) throw e; }
    return br;
  }
  async function waitBranch(s, br) {
    for (let i = 0; i < 80; i++) { const b = await api('GET', B(s, br)); if (b.branch && b.branch.current_state === 'ready') return; await new Promise(r => setTimeout(r, 1500)); }
    throw new Error('Branch is not ready');
  }

  async function setOrigins(list) {
    const s = state(), want = [...new Set((list || []).filter(Boolean))].sort();
    if (!s || !s.ready || JSON.stringify([...(s.domains || [])].sort()) === JSON.stringify(want)) return { ok: true, same: true };
    saveState(Object.assign(s, { domains: want }));
    await redeployAll();
    log('Permissible login source updated: ' + want.join(', '));
    return { ok: true };
  }

  const pools = new Map();
  function poolOf(br) {
    if (!pools.has(br.db)) { const pool = new pg.Pool({ connectionString: br.db, max: 3, idleTimeoutMillis: 30000, connectionTimeoutMillis: 15000, keepAlive: true }); pool.on('error', e => log('Database connection lost: ' + String(e.message).slice(0, 120))); pools.set(br.db, pool); }
    return pools.get(br.db);
  }
  async function dropPool(br) { const pool = pools.get(br.db); if (pool) { pools.delete(br.db); try { await pool.end(); } catch (e) {} } }

  const RETRY = new Set(['ETIMEDOUT', 'ENETUNREACH', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN']);
  const isNet = e => !!e && (RETRY.has(e.code) || (e.errors || []).some(x => RETRY.has(x.code)) || /timeout exceeded when trying to connect|fetch failed|UND_ERR_CONNECT_TIMEOUT|socket hang up/i.test(e.message || '') || (e.cause && e.cause !== e && isNet(e.cause)));
  async function connect(br = cur()) {
    for (let i = 0; ; i++) { try { return await poolOf(br).connect(); } catch (e) { if (!isNet(e) || i >= 7) throw e; await new Promise(r => setTimeout(r, 1000 * (i + 1))); } }
  }
  const rowsOn = async (br, sql) => { const c = await connect(br); try { return (await c.query(sql)).rows; } finally { c.release(); } };
  const rows = sql => rowsOn(cur(), sql);

  async function execOn(br, sql) {
    const c = await connect(br);
    try { await c.query('begin'); await c.query('set local client_min_messages = warning'); await c.query(sql); await c.query('commit'); }
    catch (e) { try { await c.query('rollback'); } catch (e2) {} throw e; }
    finally { c.release(); }
  }
  const exec = sql => execOn(cur(), sql);

  const qt = t => '"' + String(t).replace(/"/g, '""') + '"';
  async function snapshot(c) {
    const q = async sql => (await c.query(sql)).rows;
    const tables = (await q(`select c.relname tb from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = 'public' and c.relkind = 'r' order by 1`)).map(r => r.tb);
    const columns = await q(`select table_name tb, column_name col, data_type typ from information_schema.columns where table_schema = 'public' order by 1, 2`);
    const policies = await q(`select tablename tb, policyname n, cmd || '|' || roles::text || '|' || coalesce(qual, '') || '|' || coalesce(with_check, '') def from pg_policies where schemaname = 'public' order by 1, 2`);
    const functions = await q(`select p.proname n, pg_get_functiondef(p.oid) def from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace where ns.nspname = 'public' and p.prokind = 'f' order by 1`);
    const triggers = await q(`select c.relname tb, t.tgname n from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace ns on ns.oid = c.relnamespace where not t.tgisinternal and ns.nspname = 'public' order by 1, 2`);
    const counts = {};
    for (const t of tables) counts[t] = (await q(`select count(*)::int n from public.${qt(t)}`))[0].n;
    return { tables, columns, policies, functions, triggers, counts };
  }
  async function tryBranch(s, br) {
    const j = await api('POST', `/projects/${s.project}/branches`, { branch: { name: 'try-' + Date.now().toString(36), parent_id: br.branch }, endpoints: [{ type: 'read_write' }] }, { timeout: 120000 });
    await waitOps(s, j.operations);
    const u = await api('GET', `/projects/${s.project}/connection_uri?database_name=${DB}&role_name=neondb_owner&pooled=false&branch_id=${j.branch.id}`);
    return { branch: j.branch.id, db: u.uri };
  }
  async function dropBranch(s, b) { await dropPool(b); try { await api('DELETE', `/projects/${s.project}/branches/${b.branch}`); } catch (e) { log('Delete temporary branch: ' + String(e.message).slice(0, 200)); } }
  async function rehearseOn(br, sql, isolated) {
    const s = P(), t = isolated ? await tryBranch(s, br) : br;
    try {
      const c = await connect(t);
      let a, b, touched = {}, catalog;
      try {
        a = await snapshot(c);
        await c.query('begin'); await c.query('set local client_min_messages = warning');
        await c.query(MIG_DDL); await c.query(sql);

        const xid = (await c.query('select pg_current_xact_id_if_assigned() x')).rows[0].x;
        const mid = await snapshot(c);
        if (!xid && JSON.stringify(a) !== JSON.stringify(mid)) throw new Error('SQL Theres a closing statement in it (begin / commit / rollback) , System manages transactions itself, Remove them');
        for (const tb of mid.tables) touched[tb] = (await c.query(`select count(*)::int n from public.${qt(tb)} where xmin::text = txid_current()::text`)).rows[0].n;
        b = mid;
        catalog = await catalogOn(async q => (await c.query(q)).rows);
        await c.query(isolated ? 'commit' : 'rollback');
      } catch (e) { try { await c.query('rollback'); } catch (e2) {} throw e; }
      finally { c.release(); }
      let diff = ''; if (isolated) { try { diff = (await api('GET', `/projects/${s.project}/branches/${t.branch}/compare_schema?base_branch_id=${br.branch}&db_name=${DB}`)).diff || ''; } catch (e) {} }
      const removed = {
        tables: a.tables.filter(x => !b.tables.includes(x)),
        columns: a.columns.filter(x => b.tables.includes(x.tb) && !b.columns.some(y => y.tb === x.tb && y.col === x.col)).map(x => ({ table: x.tb, col: x.col })),
        policies: a.policies.filter(x => b.tables.includes(x.tb) && !b.policies.some(y => y.tb === x.tb && y.n === x.n)).map(x => ({ table: x.tb, name: x.n })),
        functions: a.functions.filter(x => !b.functions.some(y => y.n === x.n)).map(x => x.n),
        triggers: a.triggers.filter(x => b.tables.includes(x.tb) && !b.triggers.some(y => y.tb === x.tb && y.n === x.n)).map(x => ({ table: x.tb, name: x.n })),
      };
      const changed = {
        policies: a.policies.filter(x => b.policies.some(y => y.tb === x.tb && y.n === x.n && y.def !== x.def)).map(x => ({ table: x.tb, name: x.n, before: x.def, after: b.policies.find(y => y.tb === x.tb && y.n === x.n).def })),
        functions: a.functions.filter(x => b.functions.some(y => y.n === x.n && y.def !== x.def)).map(x => x.n),
      };
      const rowsR = {};
      for (const tb of a.tables) { const before = a.counts[tb], after = b.tables.includes(tb) ? b.counts[tb] : 0, tch = touched[tb] || 0, net = after - before; rowsR[tb] = { before, after, touched: tch, lost: Math.max(0, before - after), rewritten: Math.max(0, tch - Math.max(0, net)) }; }
      const loss = removed.tables.length + removed.columns.length + removed.policies.length + removed.functions.length + removed.triggers.length > 0 || Object.values(rowsR).some(r => r.lost || r.rewritten);
      return { removed, changed, rows: rowsR, loss, policyChanged: changed.policies.length > 0, catalog, diff };
    } finally { if (isolated) await dropBranch(s, t); }
  }

  async function rehearse(sql) {
    const br = cur();
    if (!String(sql || '').trim()) return { removed: { tables: [], columns: [], policies: [], functions: [], triggers: [] }, rows: {}, loss: false, catalog: await catalogOn(q => rowsOn(br, q)) };
    return rehearseOn(br, sql, false);
  }

  const MIG_DDL = `create schema if not exists ptd; create table if not exists ptd.schema_migrations (version text primary key, name text not null, applied_at timestamptz not null default now(), lsn_before pg_lsn);`;
  const migFiles = () => { try { return fs.readdirSync(MIGDIR()).filter(f => /^\d{14,}_[\w-]+\.sql$/.test(f)).sort(); } catch (e) { return []; } };
  const verOf = f => f.split('_')[0], nameOf = f => f.replace(/^\d+_/, '').replace(/\.sql$/, '');
  let lastVer = '';
  const newVer = () => { let v = new Date().toISOString().replace(/\D/g, '').slice(0, 17); if (v <= lastVer) v = String(BigInt(lastVer) + 1n); lastVer = v; return v; };
  async function migrateOn(br, sql, name, o = {}) {
    const version = newVer(), file = `${version}_${String(name || 'change').replace(/[^\w-]/g, '').slice(0, 40) || 'change'}.sql`;
    const c = await connect(br);
    try {
      await c.query(MIG_DDL);
      const lsn = (await c.query('select pg_current_wal_lsn()::text l')).rows[0].l;
      await c.query('begin'); await c.query('set local client_min_messages = warning');
      await c.query(sql);
      await c.query('insert into ptd.schema_migrations (version, name, lsn_before) values ($1, $2, $3)', [version, nameOf(file), lsn]);
      await c.query('commit');
    } catch (e) { try { await c.query('rollback'); } catch (e2) {} throw e; }
    finally { c.release(); }
    if (o.file === false) return { version };
    fs.mkdirSync(MIGDIR(), { recursive: true });
    fs.writeFileSync(path.join(MIGDIR(), file), sql.trim() + '\n');
    return { version, file };
  }

  async function pendingOn(br) {
    const c = await connect(br);
    try { await c.query(MIG_DDL); const done = new Set((await c.query('select version from ptd.schema_migrations')).rows.map(r => r.version)); return migFiles().filter(f => !done.has(verOf(f))); }
    finally { c.release(); }
  }

  async function migrations(br = cur()) {
    const rowsM = await rowsOn(br, `select version, name, applied_at, lsn_before::text lsn from ptd.schema_migrations order by version desc limit 200`).catch(() => []);
    return rowsM;
  }

  async function restoreTo(version) {
    const s = P();
    if (s.work) return { ok: false, error: 'The copy of the job cannot be restored to one moment, Can only go back to the full version' };
    const m = main(s), row = (await rowsOn(m, `select version, lsn_before::text lsn from ptd.schema_migrations where version = '${String(version).replace(/\D/g, '')}'`))[0];
    if (!row || !row.lsn) return { ok: false, error: 'No restore point for this migration exists' };
    if (s.restoreBackup) { try { await api('DELETE', `/projects/${s.project}/branches/${s.restoreBackup}`); } catch (e) {} }
    const keep = 'before-restore-' + Date.now().toString(36);
    await dropPool(m);
    const j = await api('POST', `${B(s, m)}/restore`, { source_branch_id: m.branch, source_lsn: row.lsn, preserve_under_name: keep }, { timeout: 120000 });
    await waitOps(s, j.operations);
    const undone = migFiles().filter(f => verOf(f) >= row.version);
    for (const f of undone) { fs.rmSync(path.join(MIGDIR(), f), { force: true }); fs.rmSync(path.join(MIGDIR(), f.replace(/\.sql$/, '.diff')), { force: true }); }
    const backup = ((await api('GET', `/projects/${s.project}/branches`)).branches || []).find(b => b.name === keep);
    saveState(Object.assign(state(), { restoreBackup: backup ? backup.id : null }));
    await authMigrate(main(state()));
    log(`Reverted to Migration ${row.version} Before (Undo ${undone.length} items) `);
    return { ok: true, undone: undone.map(verOf) };
  }

  async function discardWork() {
    const s = P(); if (!s.work) return { ok: true, none: true };
    await dropPool(s.work);
    const j = await api('POST', `${B(s, s.work)}/restore`, { source_branch_id: s.branch }, { timeout: 120000 });
    await waitOps(s, j.operations);
    const done = new Set((await rowsOn(main(s), 'select version from ptd.schema_migrations')).map(r => r.version));
    for (const f of migFiles()) if (!done.has(verOf(f))) { fs.rmSync(path.join(MIGDIR(), f), { force: true }); fs.rmSync(path.join(MIGDIR(), f.replace(/\.sql$/, '.diff')), { force: true }); }
    await authMigrate(state().work);
    return { ok: true };
  }

  function apiEntry(app) {
    const ai = (app && app.ai) || {}, plan = (app && app.plan) || { tables: {}, ops: {} };
    const lines = ["import { makeApp, query, env, _ } from 'ptd-api';", `const PLAN = ${JSON.stringify({ tables: plan.tables || {}, ops: plan.ops || {}, aliases: plan.aliases || {} })};`];
    if (String(ai.helpers || '').trim()) lines.push('// helpers (AI The function is shared, Hang on _ Up) ', '(() => {', ai.helpers, '})();');
    lines.push('const ops = {};');
    for (const [n, o] of Object.entries(ai.ops || {})) if (o && o.code) lines.push(`// Action ${n}`, `ops[${JSON.stringify(n)}] = (${o.code});`);
    lines.push('const jobs = {};');
    for (const [n, j] of Object.entries(ai.jobs || {})) if (j && j.code) lines.push(`// Set reminder ${n} (${j.cron}) `, `jobs[${JSON.stringify(n)}] = (${j.code});`);
    lines.push('export default makeApp(PLAN, ops, jobs);');
    return lines.join('\n');
  }
  const apiCode = () => { try { return fs.readFileSync(path.join(FNDIR(), API_FN + '.ts'), 'utf8'); } catch (e) { return apiEntry(null); } };

  function fnEnv(env) {
    let s = state() || {};
    if (s.project && (!s.authSecret || !s.proxySecret)) {
      const key = () => crypto.randomBytes(32).toString('base64url');
      for (const o of [s, s.work].filter(Boolean)) for (const k of ['auth', 'jwks', 'domains', 'blockDisposable', 'jobSecret']) if (o !== s || k !== 'domains') delete o[k];
      s = saveState(Object.assign(s, { authSecret: s.authSecret || key(), proxySecret: s.proxySecret || key() }));
    }
    const a = (opts.authSettings && opts.authSettings()) || {};
    const out = Object.assign({}, env || {}, { PTD_BUCKET: BUCKET, BETTER_AUTH_SECRET: s.authSecret || '', PTD_PROXY_SECRET: s.proxySecret || '', PTD_TRUSTED_ORIGINS: (s.domains || []).join(','), PTD_PROJECT: s.project || '' });

    const eff = k => a[k] || (a.design || {})[k];
    out.TURNSTILE_SECRET_KEY = turnstileSecret(out);
    out.PTD_CAPTCHA = a.ts === 'on' ? '1' : '';
    out.PTD_AUTH_RL = +a.rl > 0 ? String(Math.floor(+a.rl)) : '';
    out.PTD_BLOCK_DISPOSABLE = a.disp === 'block' ? '1' : '';
    out.PTD_ANON = eff('anon') === 'on' ? '1' : '';
    out.PTD_NO_SIGNUP = eff('signup') === 'off' ? '1' : '';
    out.PTD_HIBP = a.hibp === 'on' ? '1' : '';
    return out;
  }

  async function authMigrate(br) {
    const pool = poolOf(br);
    let mg;
    for (let i = 0; ; i++) { try { mg = await getMigrations(authOptions({ pool, env: Object.assign(fnEnv({}), { PTD_ANON: '1' }) })); break; } catch (e) { if (!isNet(e) || i >= 7) throw e; await new Promise(r => setTimeout(r, 1000 * (i + 1))); } }
    const { toBeCreated, toBeAdded, compileMigrations } = mg;
    if (!toBeCreated.length && !toBeAdded.length) return null;
    const sql = String(await compileMigrations() || '').trim();
    const m = await migrateOn(br, sql, 'auth', { file: false });
    log(`Login form is complete (Move ${m.version}) `);
    return m;
  }

  async function probe(br) {
    const fn = (br.functions || {})[API_FN], s = state(); if (!fn || !fn.url) return { ok: false, error: 'No deployment' };
    const H = { 'x-ptd-proxy': s.proxySecret, origin: (s.domains || [])[0] || '', 'x-forwarded-host': (() => { try { return new URL((s.domains || [])[0]).host; } catch (e) { return ''; } })(), 'x-forwarded-proto': 'http' };
    const get = async (p, h) => { try { const r = await fetch(fn.url + p, { headers: h || {}, signal: AbortSignal.timeout(30000) }); return [r.status, await r.text()]; } catch (e) { return [0, String(e.message)]; } };
    const retiring = x => x[0] === 503 && /"retry":true/.test(x[1]);

    let health = [0, ''], seen = '';
    for (let i = 0; i < 60; i++) {
      health = await get('/health');
      if (health[0] === 200) { try { seen = JSON.parse(health[1]).build; } catch (e) { seen = ''; } if (!fn.build || seen === fn.build) break; }
      else if (!retiring(health)) return { ok: false, error: 'No response from Explore: ' + health.join(' ').slice(0, 200) };
      await new Promise(r => setTimeout(r, 2000));
    }
    if (health[0] !== 200 || (fn.build && seen !== fn.build)) return { ok: false, error: 'The version being deployed in two minutes is not the latest one' };
    const check = async p => { let x; for (let i = 0; i < 10; i++) { x = await get(p, H); if (!retiring(x)) break; await new Promise(r => setTimeout(r, 1000)); } return x; };
    const ok = await check('/auth/ok'); if (ok[0] !== 200) return { ok: false, error: 'Login issue: ' + ok.join(' ').slice(0, 200) };
    const sess = await check('/auth/get-session'); if (sess[0] !== 200) return { ok: false, error: 'Cannot access session (Login form or database is problematic) : ' + sess.join(' ').slice(0, 200) };
    return { ok: true };
  }

  async function rollback(br, env) {
    const s = P(), prev = f => path.join(FNDIR(), `deployed-${br.branch}.prev${f}`);
    if (!fs.existsSync(prev('.zip'))) throw new Error('No previous edition of the package');
    const code = fs.readFileSync(prev('.ts'), 'utf8');
    for (const f of ['.zip', '.ts']) fs.copyFileSync(prev(f), path.join(FNDIR(), `deployed-${br.branch}${f}`));
    const fn = await deployOn(s, br, { zip: prev('.zip'), code, rollback: true }, env || (opts.connEnv ? opts.connEnv() : {}));
    saveFns({ [API_FN]: fn }, br.branch !== s.branch);
    return fn;
  }

  async function upgradeAll(env) {
    const s = P(), out = [];
    if (s.hold) { const t = state(); delete t.hold; saveState(t); }
    for (const br0 of [main(s), s.work].filter(Boolean)) {
      if (!(br0.functions || {})[API_FN]) continue;
      const code = codeOn(br0); if (!code) { out.push({ branch: br0.branch, ok: false, error: 'We cant find the entrance to the deployment' }); continue; }
      let r;
      try { saveFns({ [API_FN]: await deployOn(s, br0, await bundle(code), env) }, br0.branch !== s.branch); const br = br0.branch === s.branch ? main(state()) : state().work; r = Object.assign({ branch: br0.branch }, await probe(br)); }
      catch (e) { r = { branch: br0.branch, ok: false, error: String(e.message).slice(0, 300) }; }
      if (!r.ok) {
        try { await rollback(br0.branch === s.branch ? main(state()) : state().work, env); const br = br0.branch === s.branch ? main(state()) : state().work; r.rolledBack = true; r.after = await probe(br); saveState(Object.assign(state(), { hold: { sig: sigOf(code), at: new Date().toISOString(), error: r.error } })); }
        catch (e) { r.rolledBack = false; r.rollbackError = String(e.message).slice(0, 300); }
      }
      out.push(r);
    }
    return out;
  }

  const codeOn = br => {
    try { return fs.readFileSync(path.join(FNDIR(), `deployed-${br.branch}.ts`), 'utf8'); } catch (e) {}
    const s = state() || {}, c = cur(s), mine = ((br.functions || {})[API_FN] || {}).sig;
    return br.branch === c.branch || (mine && mine === ((c.functions || {})[API_FN] || {}).sig) ? apiCode() : null;
  };

  async function redeployAll(env) {
    const s = P(), e = env || (opts.connEnv ? opts.connEnv() : null);
    if (!e) throw new Error('No key connector');
    for (const br of [main(s), s.work].filter(Boolean)) {
      if (!(br.functions || {})[API_FN]) continue;
      const code = codeOn(br); if (!code) { log(`Branch ${br.branch} We cant find the entrance to our deployment, No redeployment needed`); continue; }
      saveFns({ [API_FN]: await deployOn(s, br, await bundle(code), e) }, br.branch !== s.branch);
    }
  }

  async function bundle(code) {
    const out = path.join(pdir(), 'build', 'api-' + Date.now().toString(36)); fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'entry.ts'), code);
    try {
      await esbuild.build({ entryPoints: [path.join(out, 'entry.ts')], bundle: true, platform: 'node', target: 'node24', format: 'esm', outfile: path.join(out, 'index.mjs'), absWorkingDir: HERE, nodePaths: [path.join(HERE, 'node_modules')], alias: { 'ptd-api': path.join(HERE, 'neon-api.ts') }, loader: { '.txt': 'text' }, logLevel: 'silent',
        banner: { js: "import{createRequire as ___cr}from'module';import{fileURLToPath as ___f}from'url';import{dirname as ___d}from'path';const require=___cr(import.meta.url);const __filename=___f(import.meta.url);const __dirname=___d(__filename);" } });
    } catch (e) { fs.rmSync(out, { recursive: true, force: true }); throw new Error('Processors code packaging failed: ' + ((e.errors || []).map(x => x.text + (x.location ? ` (Rule ${x.location.line} Okay: ${x.location.lineText.trim().slice(0, 120)}) ` : '')).join('. ') || e.message)); }
    const zip = path.join(out, 'function.zip');
    await new Promise((res, rej) => { const p = spawn('zip', ['-j', '-q', zip, path.join(out, 'index.mjs')]); p.on('close', c => c ? rej(new Error('zip failure')) : res()); p.on('error', rej); });
    return { code, zip, dir: out };
  }

  const SAMPLE = { id: () => crypto.randomUUID(), text: () => 'Example', number: () => 1, boolean: () => true, date: () => new Date().toISOString().slice(0, 10), datetime: () => new Date().toISOString(), json: () => ({}), image: () => null };
  const TYPE_JS = { number: 'number', text: 'string', id: 'string', date: 'string', datetime: 'string', image: 'string', boolean: 'boolean', json: 'any' };
  function shapeDiff(want, got, at, out) {
    if (want === null || want === undefined || got === null || got === undefined) return out;
    if (Array.isArray(want)) { if (!Array.isArray(got)) out.push(`${at || 'Return value'}It should be an array`); else if (want.length && got.length) shapeDiff(want[0], got[0], at + '[0]', out); return out; }
    if (typeof want === 'object') {
      if (typeof got !== 'object' || Array.isArray(got)) { out.push(`${at || 'Return value'}It should be an object`); return out; }
      for (const k of Object.keys(want)) { if (!(k in got)) out.push(`Missing fields ${at ? at + '.' : ''}${k}`); else shapeDiff(want[k], got[k], (at ? at + '.' : '') + k, out); }
      return out;
    }

    const ty = typeof want === 'string' && want in TYPE_JS ? TYPE_JS[want] : typeof want;
    if (ty !== 'any' && ty !== typeof got) out.push(`${at || 'Return value'}It should be${ty === 'number' ? 'Numbers' : ty === 'string' ? 'Text' : ty === 'boolean' ? 'Yes or No' : ty}`);
    return out;
  }
  async function checkShapes(app, names, sql) {
    const plan = (app && app.plan) || {}, todo = (names || []).filter(n => plan.ops && plan.ops[n] && plan.ops[n].kind === 'compute' && plan.ops[n].returns !== undefined && ((app.ai || {}).ops || {})[n]);
    if (!todo.length) return { bad: [] };
    const s = P(), t = await tryBranch(s, cur(s));
    let b = null;
    try {
      { const c = await connect(t); try { if (String(sql || '').trim()) await c.query(sql); else await c.query('select 1'); } finally { c.release(); } }
      b = await bundle(apiEntry(app));
      const list = todo.map(n => ({ name: n, params: Object.fromEntries(Object.entries(plan.ops[n].params || {}).map(([k, ty]) => [k, (SAMPLE[ty] || SAMPLE.text)()])) }));
      const runner = path.join(b.dir, 'check.mjs');
      fs.writeFileSync(runner, `globalThis.fetch = async () => { throw new Error('Check without external services'); };
const m = await import(${JSON.stringify(pathToFileURL(path.join(b.dir, 'index.mjs')).href)}); const out = [], uid = crypto.randomUUID();
for (const x of ${JSON.stringify(list)}) { try { const v = await m.default.tryOp(x.name, x.params, uid); out.push({ name: x.name, ok: true, value: JSON.parse(JSON.stringify(v === undefined ? null : v)) }); } catch (e) { const codes = ['ETIMEDOUT', 'ENETUNREACH', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN'], net = !!e && (codes.includes(e.code) || (e.errors || []).some(y => codes.includes(y.code)) || /timeout exceeded when trying to connect/i.test(e.message || '')); out.push({ name: x.name, ok: false, net, error: String(e && e.message || e).slice(0, 300) }); } }
console.log('__SHAPES__' + JSON.stringify(out)); process.exit(0);`);
      const r = spawnSync(process.execPath, [runner], { encoding: 'utf8', timeout: 90000, env: { PATH: process.env.PATH, DATABASE_URL: t.db, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY || '', HTTPS_PROXY: process.env.HTTPS_PROXY || '' } });
      const line = String(r.stdout || '').split('\n').find(l => l.startsWith('__SHAPES__'));
      const res = line ? JSON.parse(line.slice(10)) : [];
      const bad = [];
      for (const x of res) if (x.ok) for (const d of shapeDiff(plan.ops[x.name].returns, x.value, '', [])) bad.push(`${x.name}: ${d}`);
      return { bad, ran: res.filter(x => x.ok).map(x => x.name), threw: res.filter(x => !x.ok).map(x => ({ name: x.name, error: x.error || '', net: !!x.net })) };
    } finally { if (b) fs.rmSync(b.dir, { recursive: true, force: true }); await dropBranch(s, t); }
  }
  const TEMPLATE = ['neon-api.ts', 'neon-api-base.ts', 'auth-config.mjs', 'package-lock.json'];
  const sigOf = code => crypto.createHash('sha256').update(code + '\n' + TEMPLATE.map(f => fs.readFileSync(path.join(HERE, f), 'utf8')).join('\n')).digest('hex').slice(0, 16);

  async function deployOn(s, br, built, env) {
    await authMigrate(br);
    const form = new FormData();
    form.append('zip', new Blob([fs.readFileSync(built.zip)], { type: 'application/zip' }), 'function.zip');
    form.append('runtime', 'nodejs24');
    const build = crypto.randomBytes(6).toString('hex'), seq = Date.now();
    const vars = Object.assign(fnEnv(env), { PTD_BUILD: build, PTD_BUILD_SEQ: String(seq) });
    for (const k of (((br.functions || {})[API_FN] || {}).envKeys || [])) if (!(k in vars)) vars[k] = '';
    form.append('environment', JSON.stringify(vars));
    let err = null;
    for (let i = 0; i < 3; i++) { try { await api('POST', `${B(s, br)}/functions/${API_FN}/deployments`, form, { timeout: 120000 }); err = null; break; } catch (e) { err = e; await new Promise(r => setTimeout(r, 2000 * (i + 1))); } }
    if (err) throw err;
    for (let i = 0; i < 80; i++) {
      await new Promise(r => setTimeout(r, 1500));
      const f = (await api('GET', `${B(s, br)}/functions/${API_FN}`)).function || {};
      const d = f.current_deployment || f.active_deployment;
      if (d && d.status === 'completed') {

        await execOn(br, `create schema if not exists ptd; create table if not exists ptd.deploy (id int primary key, build text not null, at timestamptz not null default now()); alter table ptd.deploy add column if not exists seq bigint not null default 0; insert into ptd.deploy (id, build, seq) values (1, '${build}', ${seq}) on conflict (id) do update set build = excluded.build, seq = greatest(ptd.deploy.seq, excluded.seq), at = now();`);
        const markedAt = Date.now();
        const url = String(f.invocation_url || '').replace(/\/+$/, '');
        let live = false;
        for (let k = 0; k < 100 && !live; k++) { try { const h = await (await fetch(url + '/health', { signal: AbortSignal.timeout(15000) })).json(); live = h && h.build === build; } catch (e) {} if (!live) await new Promise(r => setTimeout(r, 3000)); }
        if (!live) throw new Error('api New version deployed, But 5 Minutes have always been on version 1');
        await new Promise(r => setTimeout(r, Math.max(0, markedAt + 3500 - Date.now())));
        fs.mkdirSync(FNDIR(), { recursive: true });
        const kept = f => path.join(FNDIR(), `deployed-${br.branch}${f}`);
        if (!built.rollback) {
          for (const f of ['.zip', '.ts']) if (fs.existsSync(kept(f))) fs.renameSync(kept(f), kept('.prev' + f));
          fs.copyFileSync(built.zip, kept('.zip')); fs.writeFileSync(kept('.ts'), built.code);
        }
        if (br.branch === cur(state()).branch) fs.writeFileSync(path.join(FNDIR(), API_FN + '.ts'), fs.readFileSync(kept('.ts'), 'utf8'));
        if (built.dir) fs.rmSync(built.dir, { recursive: true, force: true });
        log(`api New version deployed (${d.id}) `);
        const was = (br.functions || {})[API_FN] || {};
        return { slug: API_FN, deployment: d.id, build, url, envKeys: Object.keys(vars).filter(k => vars[k] !== ''), sig: built.rollback ? was.prevSig || '' : sigOf(built.code), prevSig: built.rollback ? '' : was.sig || '', at: new Date().toISOString() };
      }
      if (d && d.status === 'failed') throw new Error('api Deployment failed' + (d.error ? ': ' + d.error : ''));
    }
    throw new Error('api Deployment timeout');
  }

  async function syncApi(app, env) {
    const s = P(), br = cur(s), code = apiEntry(app);
    if (((br.functions || {})[API_FN] || {}).sig === sigOf(code)) return { ok: true, same: true };
    if (s.hold && s.hold.sig === sigOf(code)) return { ok: true, held: s.hold };
    saveFns({ [API_FN]: await deployOn(s, br, await bundle(code), env || {}) }, !!s.work);
    return { ok: true };
  }

  function saveFns(entries, work) {
    const t = state();
    if (work) t.work.functions = Object.assign({}, t.work.functions || {}, entries); else t.functions = Object.assign({}, t.functions || {}, entries);
    saveState(t);
  }
  const fnList = () => [];
  const migList = () => migFiles().map(f => ({ name: f, sql: fs.readFileSync(path.join(MIGDIR(), f), 'utf8') }));

  const pub = (br, authBase) => ((br.functions || {})[API_FN] || {}).url ? { api: br.functions[API_FN].url, auth: authBase, apiSig: br.functions[API_FN].sig || '' } : null;

  function info(authBase) {
    const s = state(); if (!s || !s.ready) return null;
    return Object.assign({}, pub(cur(s), authBase) || { api: '', auth: authBase, apiSig: '' }, { live: pub(main(s), authBase), work: !!s.work });
  }
  function status() {
    const s = state();
    return { target: 'neon', running: !!(s && s.ready), busy: !!building, project: s && s.project, region: REGION, work: !!(s && s.work) };
  }
  async function schema() {
    const lines = [];
    const cols = await rows(`select table_name tb, column_name c, data_type d, is_nullable n, column_default f from information_schema.columns where table_schema = 'public' order by table_name, ordinal_position`);
    const rls = await rows(`select c.relname tb, c.relrowsecurity r from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = 'public' and c.relkind = 'r' order by 1`);
    for (const t of rls) lines.push(`table public.${t.tb}: ` + cols.filter(c => c.tb === t.tb).map(c => `${c.c} ${c.d}${c.n === 'NO' ? ' not null' : ''}${c.f ? ' default ' + c.f : ''}`).join(', '));
    for (const f of await rows(`select pg_get_functiondef(p.oid) d from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prokind = 'f'`)) lines.push(f.d);
    return { sql: lines.join('\n'), buckets: [{ id: BUCKET, public: false }], functions: [], api: fs.existsSync(path.join(FNDIR(), API_FN + '.ts')) ? apiCode() : '' };
  }
  async function look(q) {
    const s = P(), br = cur(s);
    if (q.what === 'tables') return rows(`select c.relname as name, c.relrowsecurity as rls, (select json_agg(a.attname order by a.attnum) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as cols from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' order by c.relname`);
    if (q.what === 'rows') {
      const names = (await rows(`select c.relname as n from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = 'public' and c.relkind = 'r'`)).map(r => r.n);
      if (!names.includes(q.table)) throw new Error('no table');
      return rows(`select * from public.${qt(q.table)} limit 200`);
    }
    if (q.what === 'users') return rows(`select id, email, name, "emailVerified" as email_verified, "isAnonymous" as is_anonymous, "createdAt" as created_at from public.ptd_auth_user order by "createdAt" desc limit 200`);
    if (q.what === 'storage') { const o = await api('GET', `${B(s, br)}/buckets/${BUCKET}/objects`); return (o.objects || []).map(x => ({ bucket: BUCKET, public: false, name: x.key, size: x.size, created_at: x.last_modified })); }
    if (q.what === 'migrations') return migrations(br);
    throw new Error('unknown');
  }

  async function apply(p, env, o = {}) {
    if (o.published && !P().work) await fork(env);
    const s = P(), br = cur(s), sql = String(p.sql || '').trim();
    let built = null, report = null, mig = null;
    if (p.app) { try { built = await bundle(apiEntry(p.app)); } catch (e) { return { ok: false, error: String(e.message).slice(-1500), net: isNet(e) }; } }
    if (sql) {
      try { report = await rehearseOn(br, sql); }
      catch (e) { if (built) fs.rmSync(built.dir, { recursive: true, force: true }); log(`Backend changes pre-staging failed: ${String(e.message).slice(0, 300)}`); return { ok: false, error: String(e.message).slice(-1500), net: isNet(e) }; }
      if ((report.loss || report.policyChanged) && !o.confirm) { if (built) fs.rmSync(built.dir, { recursive: true, force: true }); return { ok: false, review: report }; }
      try { mig = await migrateOn(br, sql, p.name || 'change'); }
      catch (e) { if (built) fs.rmSync(built.dir, { recursive: true, force: true }); log(`Backend modification failed (Withdrawn) : ${String(e.message).slice(0, 300)}`); return { ok: false, error: String(e.message).slice(-1500), net: isNet(e) }; }
      if (report.diff) fs.writeFileSync(path.join(MIGDIR(), mig.file.replace(/\.sql$/, '.diff')), report.diff);
    }
    if (built) {
      try { saveFns({ [API_FN]: await deployOn(s, br, built, env || {}) }, !!s.work); }
      catch (e) { log('api Not deployed yet: ' + String(e.message).slice(0, 300)); return { ok: false, error: 'api Not deployed yet (The library changes have been dropped) : ' + String(e.message).slice(-800), sqlDone: !!mig, net: isNet(e) }; }
    }
    if ((p.triggers || []).length) saveTriggers(Object.fromEntries(p.triggers.map(t => [t.name, { cron: t.cron, path: '/job/' + t.name }])), !!s.work);
    log(`Backend changes implemented${s.work ? ' (Work branch) ' : ''}${mig ? ', Move ' + mig.version : ''}${built ? ', api New version deployed' : ''}${(p.triggers || []).length ? ', Set reminder: ' + p.triggers.map(t => t.name + ' ' + t.cron).join('. ') : ''}`);
    return { ok: true, report, version: mig && mig.version, apiSig: built ? sigOf(built.code) : undefined };
  }
  function saveTriggers(entries, work) {
    const t = state();
    if (work) t.work.triggers = Object.assign({}, t.work.triggers || {}, entries); else t.triggers = Object.assign({}, t.triggers || {}, entries);
    saveState(t);
  }

  async function syncTriggers(s, m) {
    const want = s.triggers || {}; if (!Object.keys(want).length) return;
    const have = ((await api('GET', `${B(s, m)}/triggers`)).triggers || []);
    for (const [name, t] of Object.entries(want)) {
      if (!(state().functions || {})[API_FN]) { log(`Set reminder ${name}: api Not deployed yet, Skip`); continue; }
      const cur = have.find(x => x.name === name);
      const body = { type: 'schedule', function_slug: API_FN, schedule: { cron: t.cron }, function_path: t.path || '/job/' + name, enabled: true };
      try {
        if (cur) await api('PATCH', `${B(s, m)}/triggers/${cur.trigger_id}`, body); else await api('POST', `${B(s, m)}/triggers`, Object.assign({ name }, body));
        log(`Timed to the official library: ${name} ${t.cron} → api /job/${name}`);
      } catch (e) { log(`Set reminder ${name} Not yet completed: ${String(e.message).slice(0, 200)}`); }
    }
  }

  const pushEnv = env => redeployAll(env);

  async function reset(keep, published) {
    if (published && !P().work) await fork();
    const s = P(), br = cur(s);
    const sql = keep ? `do $$ declare r record; begin
      for r in select tablename t, policyname p from pg_policies where schemaname = 'public' loop execute format('drop policy if exists %I on public.%I', r.p, r.t); end loop;
      for r in select c.relname t from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity loop execute format('alter table public.%I disable row level security', r.t); end loop;
      for r in select c.relname t, tg.tgname n from pg_trigger tg join pg_class c on c.oid = tg.tgrelid join pg_namespace ns on ns.oid = c.relnamespace where not tg.tgisinternal and ns.nspname = 'public' loop execute format('drop trigger if exists %I on public.%I', r.n, r.t); end loop;
      for r in select p.oid::regprocedure f from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' loop execute format('drop function if exists %s cascade', r.f); end loop;
    end $$;` : `do $$ declare r record; begin
      for r in select tablename t from pg_tables where schemaname = 'public' loop execute format('drop table if exists public.%I cascade', r.t); end loop;
      for r in select p.oid::regprocedure f from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' loop execute format('drop function if exists %s cascade', r.f); end loop;
    end $$;`;
    await migrateOn(br, sql, keep ? 'rewrite' : 'reset');
    if (!keep) { try { await api('DELETE', `${B(s, br)}/buckets/${BUCKET}/objects-by-prefix?prefix=`); } catch (e) {} }
    return { ok: true };
  }

  async function undeclared(plan, br = cur()) {
    const rows = sql => rowsOn(br, sql);
    const want = {}; for (const t of Object.values((plan && plan.tables) || {})) want[t.table] = new Set([...FIXED, ...Object.values(t.columns || {}).map(c => c.col)]);
    const tables = (await rows(`select c.relname tb from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = 'public' and c.relkind = 'r' order by 1`)).map(r => r.tb).filter(t => !SYS_TABLE.test(t));
    const cols = await rows(`select table_name tb, column_name col from information_schema.columns where table_schema = 'public' order by 1, 2`);
    const extraTables = tables.filter(t => !want[t]);
    const extraCols = cols.filter(c => want[c.tb] && !want[c.tb].has(c.col)).map(c => ({ table: c.tb, col: c.col }));
    const sql = [...extraTables.map(t => `drop table if exists public.${qt(t)} cascade;`), ...extraCols.map(c => `alter table public.${qt(c.table)} drop column if exists ${qt(c.col)};`)].join('\n');
    return { tables: extraTables, columns: extraCols, sql };
  }

  async function relaxUnused(plan, br = cur()) {
    const u = await undeclared(plan, br); if (!u.columns.length) return { ok: true, none: true };
    const strict = await rowsOn(br, `select table_name tb, column_name col from information_schema.columns where table_schema = 'public' and is_nullable = 'NO' and column_default is null`);
    const todo = u.columns.filter(c => strict.some(x => x.tb === c.table && x.col === c.col));
    if (!todo.length) return { ok: true, none: true };
    const mig = await migrateOn(br, todo.map(c => `alter table public.${qt(c.table)} alter column ${qt(c.col)} drop not null;`).join('\n'), 'unused');
    log(`No longer use, Remove“There must be value”: ${todo.map(c => c.table + '.' + c.col).join(', ')}`);
    return { ok: true, columns: todo, version: mig.version };
  }

  async function redundant(plan) {
    const s = P(), br = cur(s), u = await undeclared(plan, br), live = s.work ? main(s) : null;
    const liveHas = live ? await rowsOn(live, `select table_name tb, column_name col from information_schema.columns where table_schema = 'public'`) : [];
    const on = (tb, col) => live && liveHas.some(x => x.tb === tb && (!col || x.col === col)) ? live : br;
    const tables = [], columns = [];
    for (const t of u.tables) tables.push({ table: t, rows: (await rowsOn(on(t), `select count(*)::int n from public.${qt(t)}`))[0].n, live: on(t) === live });
    for (const c of u.columns) {
      const b = on(c.table, c.col), n = (await rowsOn(b, `select count(*)::int n from public.${qt(c.table)} where ${qt(c.col)} is not null`))[0].n;
      const samples = n ? (await rowsOn(b, `select distinct left(${qt(c.col)}::text, 40) v from public.${qt(c.table)} where ${qt(c.col)} is not null limit 3`)).map(r => r.v) : [];
      columns.push({ table: c.table, col: c.col, filled: n, samples, live: b === live });
    }
    return { tables, columns, published: !!live };
  }

  async function cleanup(plan, pick, br = cur()) {
    const u = await undeclared(plan, br), want = pick || {};
    const tables = u.tables.filter(t => (want.tables || []).includes(t));
    const columns = u.columns.filter(c => (want.columns || []).some(x => x.table === c.table && x.col === c.col) && !tables.includes(c.table));
    const sql = [...tables.map(t => `drop table if exists public.${qt(t)} cascade;`), ...columns.map(c => `alter table public.${qt(c.table)} drop column if exists ${qt(c.col)};`)].join('\n');
    if (!sql) return { ok: true, none: true };
    const mig = await migrateOn(br, sql, 'cleanup');
    log(`After review, unused data has been cleared: ${[...tables.map(t => 'Table ' + t), ...columns.map(c => c.table + '.' + c.col)].join(', ')}`);
    return { ok: true, tables, columns, version: mig.version };
  }

  async function fork(env) {
    const s = P();
    if (s.work) return s.work;
    const j = await api('POST', `/projects/${s.project}/branches`, { branch: { name: 'work-' + Date.now().toString(36), parent_id: s.branch, init_source: 'parent-data' }, endpoints: [{ type: 'read_write' }] }, { timeout: 120000 });
    let br = { branch: j.branch.id, functions: {}, since: new Date().toISOString() };
    br = await setupBranch(s, br);
    saveState(Object.assign(state(), { work: br }));
    if (fs.existsSync(path.join(FNDIR(), API_FN + '.ts'))) saveFns({ [API_FN]: await deployOn(s, br, await bundle(apiCode()), env || {}) }, true);
    log(`Work branch has been split off: ${br.branch}`);
    return state().work;
  }

  async function promote(env, confirm, plan) {
    const s = P(), m = main(s);
    const files = await pendingOn(m), sql = files.map(f => fs.readFileSync(path.join(MIGDIR(), f), 'utf8')).join('\n;\n');
    let report = null, built = null;
    if (sql.trim()) {
      try { report = await rehearseOn(m, sql, true); } catch (e) { return { ok: false, error: 'Pre-staging on the formal library failed: ' + String(e.message).slice(-800) }; }
      if ((report.loss || report.policyChanged) && !confirm) return { ok: false, review: report };
    }
    if (fs.existsSync(path.join(FNDIR(), API_FN + '.ts')) && ((m.functions || {})[API_FN] || {}).sig !== sigOf(apiCode())) { try { built = await bundle(apiCode()); } catch (e) { return { ok: false, error: String(e.message).slice(-800) }; } }
    if (files.length) {
      const c = await connect(m);
      try {
        await c.query(MIG_DDL);
        const lsn = (await c.query('select pg_current_wal_lsn()::text l')).rows[0].l;
        await c.query('begin'); await c.query('set local client_min_messages = warning');
        for (const f of files) { await c.query(fs.readFileSync(path.join(MIGDIR(), f), 'utf8')); await c.query('insert into ptd.schema_migrations (version, name, lsn_before) values ($1, $2, $3)', [verOf(f), nameOf(f), lsn]); }
        await c.query('commit');
      } catch (e) { try { await c.query('rollback'); } catch (e2) {} if (built) fs.rmSync(built.dir, { recursive: true, force: true }); return { ok: false, error: 'Failed on the official library (Withdrawn) : ' + String(e.message).slice(-800) }; }
      finally { c.release(); }
    }
    if (report && report.diff && files.length) fs.writeFileSync(path.join(MIGDIR(), verOf(files[files.length - 1]) + '_publish.diff'), report.diff);
    if (built) { try { saveFns({ [API_FN]: await deployOn(s, m, built, env || {}) }, false); } catch (e) { return { ok: false, error: 'api Not deployed to production library: ' + String(e.message).slice(-800) }; } }
    if (s.work && s.work.triggers) saveTriggers(s.work.triggers, false);
    await syncTriggers(state(), m);
    if (s.work) {
      await dropPool(s.work);
      try { await api('DELETE', `${B(s, s.work)}`); } catch (e) { log('Delete your working branch first: ' + String(e.message).slice(0, 200)); }
      for (const f of ['.ts', '.zip', '.prev.ts', '.prev.zip']) fs.rmSync(path.join(FNDIR(), `deployed-${s.work.branch}${f}`), { force: true });
      const t = state(); delete t.work; saveState(t);
    }
    log(`Already got it ${files.length} Move application to production library${s.work ? ', Work branch deleted' : ''}`);
    return { ok: true, report, migs: files.length };
  }

  async function catalogOn(run) {
    const A = [], put = (text, kind, group, extra) => A.push(Object.assign({ text: String(text).trim(), kind, group }, extra || {}));
    const q = sql => run(sql);
    const tables = await q(`select c.relname tb, c.relrowsecurity r from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = 'public' and c.relkind = 'r' order by 1`);
    const cols = await q(`select table_name tb, column_name c, data_type d, is_nullable n, column_default f from information_schema.columns where table_schema = 'public' order by table_name, ordinal_position`);
    const cons = await q(`select c.relname tb, k.conname n, pg_get_constraintdef(k.oid) d from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace s on s.oid = c.relnamespace where s.nspname = 'public' order by 1, 2`);
    const pols = await q(`select tablename tb, policyname n, cmd, permissive p, roles::text r, qual q, with_check w from pg_policies where schemaname = 'public' order by 1, 2`);
    const fns = await q(`select p.proname n, pg_get_functiondef(p.oid) d, p.prosecdef s from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace where ns.nspname = 'public' and p.prokind = 'f' order by 1`);
    const trgs = await q(`select t.tgname n, c.relname tb, pg_get_triggerdef(t.oid) d, p.proname f, p.prosecdef s from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace ns on ns.oid = c.relnamespace join pg_proc p on p.oid = t.tgfoid where not t.tgisinternal and ns.nspname = 'public' order by 2, 1`);
    const polLine = p => `policy "${p.n}" on ${p.tb} for ${p.cmd} to ${p.r}${p.p === 'RESTRICTIVE' ? ' as restrictive' : ''}${p.q ? ' using (' + p.q + ')' : ''}${p.w ? ' with check (' + p.w + ')' : ''}`;
    const STRUCT_LINE = /^(begin|end|declare|exception|else|then|loop|end loop|end if|\$\w*\$)[;:]?$/i;
    for (const t of tables) {
      put(`table ${t.tb}${t.r ? ' (Open level security) ' : ''}`, 'table', t.tb);
      for (const c of cols.filter(c => c.tb === t.tb)) put(`${c.c} ${c.d}${c.n === 'NO' ? ' not null' : ''}${c.f ? ' default ' + c.f : ''}`, 'column', t.tb, { col: c.c });
      for (const k of cons.filter(k => k.tb === t.tb)) put(`constraint ${k.n} ${k.d}`, 'constraint', t.tb);
      const mine = pols.filter(p => p.tb === t.tb);
      for (const p of mine) put(polLine(p), 'policy', t.tb, { policy: p.n, cmd: p.cmd, roles: p.r });
      if (t.r) for (const cmd of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) if (!mine.some(p => p.cmd === cmd || p.cmd === 'ALL')) put(` (${t.tb} Open row-level security, Not allowed ${cmd} Strategies: Default deny) `, 'no-policy', t.tb, { cmd });
      for (const g of trgs.filter(g => g.tb === t.tb)) put(g.d, 'trigger', g.f, { table: t.tb, secdef: !!g.s });
    }
    for (const f of fns) {
      const lines = String(f.d).split('\n'), head = lines.findIndex(l => /^AS \$\w*\$\s*$/.test(l));
      if (head < 0) { put(f.d, 'function', f.n, { secdef: !!f.s }); continue; }
      put(lines.slice(0, head + 1).join('\n'), 'function', f.n, { secdef: !!f.s });
      for (const l of lines.slice(head + 1)) { const s = l.trim(); if (!s) continue; put(s, STRUCT_LINE.test(s) ? 'struct' : 'fn-line', f.n); }
    }
    put(`bucket ${BUCKET} (Private. Upload, Your retrieved addresses are api Function sign, Itll only be on, Access your own folder) `, 'bucket', BUCKET);
    const st = state(); for (const [name, t] of Object.entries(Object.assign({}, st.triggers || {}, (st.work || {}).triggers || {}))) put(`Set reminder "${name}" ${t.cron} (UTC) → POST api Its /job/${name}`, 'cron', name);
    return A;
  }

  async function claimLink(ttlSeconds, redirect) {
    const s = P();
    const r = await api('POST', `/projects/${s.project}/transfer_requests`, { ttl_seconds: Math.max(3600, Math.min(604800, ttlSeconds || 86400)) });
    const url = `https://console.neon.tech/app/claim?p=${encodeURIComponent(s.project)}&tr=${encodeURIComponent(r.id)}${redirect ? '&ru=' + encodeURIComponent(redirect) : ''}`;
    saveState(Object.assign(state(), { claim: { id: r.id, expires: r.expires_at } }));
    return { ok: true, url, expires: r.expires_at };
  }

  const USAGE = ['compute_unit_seconds', 'root_branch_bytes_month', 'child_branch_bytes_month', 'instant_restore_bytes_month', 'snapshot_storage_bytes_month', 'public_network_transfer_bytes', 'extra_branches_month'];
  async function usage(fromIso, toIso) {
    const s = P();
    const q = new URLSearchParams({ from: fromIso, to: toIso, granularity: 'daily', org_id: s.org, metrics: USAGE.join(','), project_ids: s.project });
    return api('GET', `/consumption_history/v2/projects?${q}`);
  }

  function exportTo(dir, envNames) {
    const code = fs.existsSync(path.join(FNDIR(), API_FN + '.ts')) ? apiCode() : null;
    if (!code) return false;
    const fdir = path.join(dir, 'functions'); fs.mkdirSync(fdir, { recursive: true });
    fs.writeFileSync(path.join(fdir, 'api.ts'), code.replace(/from 'ptd-api'/g, "from './ptd-api'"));
    fs.copyFileSync(path.join(HERE, 'neon-api.ts'), path.join(fdir, 'ptd-api.ts')); fs.copyFileSync(path.join(HERE, 'neon-api-base.ts'), path.join(fdir, 'neon-api-base.ts')); fs.copyFileSync(path.join(HERE, 'auth-config.mjs'), path.join(fdir, 'auth-config.mjs'));
    fs.mkdirSync(path.join(fdir, 'vendor'), { recursive: true }); for (const f of ['disposable-domains.txt', 'disposable-domains-LICENSE.md']) fs.copyFileSync(path.join(HERE, 'vendor', f), path.join(fdir, 'vendor', f));

    const meta = esbuild.buildSync({ entryPoints: [path.join(fdir, 'api.ts')], bundle: true, platform: 'node', format: 'esm', write: false, metafile: true, logLevel: 'silent', loader: { '.txt': 'text' }, absWorkingDir: HERE, nodePaths: [path.join(HERE, 'node_modules')] }).metafile;
    const pkgOf = f => (f.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/) || [])[1];
    const direct = [...new Set(Object.entries(meta.inputs).filter(([f]) => !pkgOf(f)).flatMap(([, v]) => v.imports.map(i => pkgOf(i.path))).filter(Boolean))];
    const dep = n => JSON.parse(fs.readFileSync(path.join(HERE, 'node_modules', n, 'package.json'), 'utf8')).version;
    fs.writeFileSync(path.join(fdir, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies: Object.fromEntries(direct.sort().map(n => [n, dep(n)])) }, null, 2) + '\n');
    const st = state() || {}, trig = Object.assign({}, st.triggers || {}, (st.work || {}).triggers || {});
    const AUTH_ENV = ['BETTER_AUTH_SECRET', 'PTD_PROXY_SECRET', 'PTD_TRUSTED_ORIGINS', 'PTD_PROJECT'];
    const names = [...new Set([...(envNames || []), ...AUTH_ENV, ...Object.entries(fnEnv({})).filter(([k, v]) => v && /^PTD_(CAPTCHA|AUTH_RL|BLOCK_DISPOSABLE|ANON|NO_SIGNUP|HIBP)$/.test(k)).map(([k]) => k)])];
    const lines = [
      '// This project Neon Backend declaration (Pure Text Design Generate) . functions/ The files below were also generated: Change interfaces and protocols, Do not directly modify them. ',
      '// Deploy yourself: npm i -D @neon/config. cd functions && npm i. Back here neon link --project-id ' + (st.project || '<Project>') + '. neon deploy --env .env',
      ...(names.length ? ['// .env There should be: ' + names.join(', ')] : []),
      'import { defineConfig } from "@neon/config/v1";',
      '',
      'export default defineConfig({',
      `  buckets: { ${BUCKET}: {} },`,
      '  functions: {',
      `    ${API_FN}: { name: "${API_FN}", source: "./functions/api.ts", env: { PTD_BUCKET: "${BUCKET}"${names.map(n => `, ${n}: process.env.${n} as string`).join('')} } },`,
      '  },',
      ...(Object.keys(trig).length ? ['  triggers: {', ...Object.entries(trig).map(([n, t]) => `    ${JSON.stringify(n)}: { type: "schedule", function: "${API_FN}", cron: ${JSON.stringify(t.cron)}, functionPath: ${JSON.stringify(t.path || '/job/' + n)} },`), '  },'] : []),
      '});',
    ];
    fs.writeFileSync(path.join(dir, 'neon.ts'), lines.join('\n') + '\n');
    return true;
  }

  async function explain(sql, br = cur()) {
    try {
      const plan = (await rowsOn(br, 'EXPLAIN (GENERIC_PLAN, FORMAT JSON) ' + sql))[0]['QUERY PLAN'];
      const tables = new Set(), writes = new Set();
      const visit = o => { if (!o || typeof o !== 'object') return; if (o['Relation Name']) { tables.add(o['Relation Name']); if (o['Node Type'] === 'ModifyTable') writes.add(o['Relation Name']); } for (const v of Object.values(o)) if (typeof v === 'object') visit(v); };
      visit(plan);
      return { tables: [...tables], writes: [...writes] };
    } catch (e) { return { error: String(e.message).slice(0, 300) }; }
  }
  const catalog = () => catalogOn(rows);

  async function rulesSrc() {
    return { catalog: await catalogOn(rows), functions: [], findings: [], runtime: fs.readFileSync(path.join(HERE, 'neon-api.ts'), 'utf8') };
  }

  const PASS = ['content-type', 'accept', 'cookie', 'user-agent', 'x-captcha-response'];

  async function proxyAuth(req, res, sub, origin, body, live, ip, captcha = live) {
    const s = state(), br = s && s.ready ? (live ? main(s) : cur(s)) : null, fn = br && (br.functions || {})[API_FN];
    if (!fn || !fn.url || !s.proxySecret) { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":"Backend not set up"}'); return; }
    const pub = new URL(origin), headers = { origin: req.headers.origin || origin, 'x-ptd-proxy': s.proxySecret, 'x-forwarded-host': pub.host, 'x-forwarded-proto': pub.protocol.replace(':', ''), 'x-ptd-client-ip': String(ip || '') };
    for (const h of PASS) if (req.headers[h]) headers[h] = String(req.headers[h]);
    if (live && captcha) headers['x-ptd-site'] = '1';
    let r;
    try {
      for (let i = 0; ; i++) {
        r = await fetch(fn.url + '/auth' + sub, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body, redirect: 'manual', signal: AbortSignal.timeout(30000) });
        if (r.status !== 503 || i >= 4 || !(await r.clone().json().catch(() => ({}))).retry) break;
        await new Promise(ok => setTimeout(ok, 500 * (i + 1)));
      }
    } catch (e) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'Login service is not responding' })); return; }
    const out = { 'content-type': r.headers.get('content-type') || 'application/json', 'cache-control': 'no-store' };
    for (const h of ['set-auth-jwt', 'set-auth-token', 'location', 'x-retry-after']) if (r.headers.get(h)) out[h] = r.headers.get(h);
    const cookies = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
    if (cookies.length) out['set-cookie'] = cookies.map(c => c.split(';').map(x => x.trim()).filter(x => !/^(domain|samesite|secure)(=|$)/i.test(x)).concat(['SameSite=Lax'], pub.protocol === 'https:' ? ['Secure'] : []).join('; '));
    res.writeHead(r.status, out);
    res.end(Buffer.from(await r.arrayBuffer()));
  }

  return { isNet, ensure, setOrigins, probe, rollback, upgradeAll, status, info, rows, exec, schema, look, apply, pushEnv, redeployAll, authMigrate, reset, undeclared, relaxUnused, redundant, cleanup, checkShapes, rehearse, fork, promote, restoreTo, discardWork, migrations, syncApi, exportTo, claimLink, usage, explain, catalog, rulesSrc, fnList, migList, proxyAuth, state, apiEntry };
}
