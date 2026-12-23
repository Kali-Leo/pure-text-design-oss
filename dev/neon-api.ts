import { betterAuth } from 'better-auth';
import { env, _, query, userOf, json, serve, uploadUrl, downloadUrl, copyFile, authPool, isDisposable, retired } from './neon-api-base';
import { authOptions, AUTH_BASE } from './auth-config.mjs';
export { env, _, query };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const qt = (s: string) => '"' + String(s).replace(/"/g, '""') + '"';
type Col = { col: string; type: string };
type Table = { table: string; columns: Record<string, Col> };
type Plan = { tables: Record<string, Table>; ops: Record<string, any>; aliases?: Record<string, string> };
export type Ctx = { params: any; uid: string | null; query: (text: string, values?: any[]) => Promise<any[]>; run: Record<string, (p?: any) => Promise<any>>; env: typeof env; _: typeof _; files: { downloadUrl: typeof downloadUrl } };
type Handler = (ctx: Ctx) => Promise<any>;

const fromRow = async (t: Table, row: any) => {
  if (!row) return row;
  const o: any = { id: row.id };
  for (const f in t.columns) { const c = t.columns[f]; let v = row[c.col]; if (v === undefined) continue; if (c.type === 'number' && v !== null) v = Number(v); if (c.type === 'image' && v) v = await downloadUrl(v); o[f] = v; }
  if (o.createdAt === undefined && row.created_at !== undefined) o.createdAt = row.created_at;
  return o;
};
const toRow = (t: Table, obj: any) => { const row: Record<string, any> = {}; for (const f in t.columns) { const c = t.columns[f]; if (obj[f] === undefined) continue; row[c.col] = c.type === 'json' && obj[f] !== null ? JSON.stringify(obj[f]) : obj[f]; } return row; };
const notFound = () => new Error('I cant find this record');
const idOf = (a: any) => { const id = String(a.id || ''); if (!UUID.test(id)) throw notFound(); return id; };
const tableName = (t: Table) => 'public.' + qt(t.table);
const colOf = (t: Table, f: string) => f === 'id' ? 'id' : (t.columns[f] ? t.columns[f].col : f);

export const STANDARD: Record<string, (t: Table, o: any, a: any, uid: string) => Promise<any>> = {
  list: async (t, o, a, uid) => {
    const vals: any[] = [uid]; let sql = `select * from ${tableName(t)} where user_id = $1`;
    for (const f of o.filter || []) if (a[f] !== undefined && a[f] !== null && a[f] !== '') { vals.push(a[f]); sql += ` and ${qt(colOf(t, f))} = $${vals.length}`; }
    if (o.order) { const d = String(o.order).charAt(0) === '-', k = String(o.order).replace(/^-/, ''); sql += ` order by ${qt(colOf(t, k))} ${d ? 'desc' : 'asc'}`; } else sql += ' order by created_at desc';
    const lim = a.limit != null ? Number(a.limit) : o.limit; if (lim) sql += ` limit ${Math.max(1, Math.min(1000, lim | 0))}`;
    const out = []; for (const r of await query(sql, vals)) out.push(await fromRow(t, r)); return out;
  },
  get: async (t, o, a, uid) => { const r = await query(`select * from ${tableName(t)} where id = $1 and user_id = $2`, [idOf(a), uid]); if (!r.length) throw notFound(); return fromRow(t, r[0]); },
  create: async (t, o, a, uid) => {
    const row = toRow(t, a), cols = Object.keys(row), vals = [uid, ...cols.map(c => row[c])];
    const r = await query(`insert into ${tableName(t)} (user_id${cols.map(c => ', ' + qt(c)).join('')}) values ($1${cols.map((c, i) => ', $' + (i + 2)).join('')}) returning *`, vals);
    return fromRow(t, r[0]);
  },
  update: async (t, o, a, uid) => {
    const id = idOf(a), rest = Object.assign({}, a); delete rest.id;
    const row = toRow(t, rest), sets: string[] = [], vals: any[] = [id, uid];
    for (const c in row) { vals.push(row[c]); sets.push(`${qt(c)} = $${vals.length}`); }
    if (o.toggle) sets.push(`${qt(colOf(t, o.toggle))} = not coalesce(${qt(colOf(t, o.toggle))}, false)`);
    const r = sets.length ? await query(`update ${tableName(t)} set ${sets.join(', ')} where id = $1 and user_id = $2 returning *`, vals) : await query(`select * from ${tableName(t)} where id = $1 and user_id = $2`, [id, uid]);
    if (!r.length) throw notFound(); return fromRow(t, r[0]);
  },
  delete: async (t, o, a, uid) => { await query(`delete from ${tableName(t)} where id = $1 and user_id = $2`, [idOf(a), uid]); return true; },
};

async function moveData(PLAN: Plan, from: string, to: string) {
  for (const t of Object.values(PLAN.tables)) {
    const T = tableName(t);
    for (const c of Object.values(t.columns).filter(c => c.type === 'image')) {
      for (const r of await query(`select id, ${qt(c.col)} k from ${T} where user_id = $1 and ${qt(c.col)} like $2`, [from, from + '/%'])) {
        const dest = to + String(r.k).slice(from.length); await copyFile(r.k, dest);
        await query(`update ${T} set ${qt(c.col)} = $1 where id = $2`, [dest, r.id]);
      }
    }
    await query(`update ${T} set user_id = $1 where user_id = $2`, [to, from]);
  }
}

type App = { PLAN: Plan; ops: Record<string, Handler>; tableOf: (e: string) => Table | null; ctxFor: (uid: string | null, params: any) => Ctx };

async function handleOp(app: App, name: string, body: any, request: Request) {
  const uid = await userOf(request);
  if (!uid) return json({ error: 'Please log in first' }, 401);
  const o = app.PLAN.ops[name];
  if (o && o.kind !== 'compute') { const t = app.tableOf(o.entity); if (!t) throw new Error('No table here: ' + o.entity); return json({ value: await STANDARD[o.kind](t, o, body, uid) }); }
  if (app.ops[name]) return json({ value: await app.ops[name](app.ctxFor(uid, body)) });
  return json({ error: 'No such operation exists: ' + name }, 404);
}

export function makeApp(PLAN: Plan, ops: Record<string, Handler>, jobs: Record<string, Handler>) {
  const canon = (n: string) => { let k = String(n || '').toLowerCase(); const seen = new Set<string>(); while (PLAN.aliases && PLAN.aliases[k] && !seen.has(k)) { seen.add(k); k = PLAN.aliases[k]; } return k; };
  const tableOf = (ename: string): Table | null => { const k = canon(ename); for (const n in PLAN.tables) if (canon(n) === k) return PLAN.tables[n]; return null; };

  const runFor = (uid: string | null) => Object.fromEntries(Object.entries(PLAN.ops).filter(([, o]) => o.kind !== 'compute').map(([n, o]) => [n, async (p?: any) => { const t = tableOf(o.entity); if (!t) throw new Error('No table here: ' + o.entity); return STANDARD[o.kind](t, o, p || {}, uid as string); }]));
  const ctxFor = (uid: string | null, params: any): Ctx => ({ params: params || {}, uid, query, run: runFor(uid), env, _, files: { downloadUrl } });
  const app: App = { PLAN, ops, tableOf, ctxFor };

  const auths: Record<string, any> = {};
  const getAuth = (site: boolean) => auths[site ? 'site' : 'app'] || (auths[site ? 'site' : 'app'] = betterAuth(authOptions({ pool: authPool, env, isDisposable, site, onLinkAccount: async ({ anonymousUser, newUser }: any) => moveData(PLAN, anonymousUser.user.id, newUser.user.id) }) as any));
  const sameText = (a: string, b: string) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
  const proxied = (request: Request) => String(env.PTD_PROXY_SECRET || '').length >= 32 && sameText(String(request.headers.get('x-ptd-proxy') || ''), String(env.PTD_PROXY_SECRET));
  const authRoute = (request: Request) => !proxied(request) ? json({ error: 'Please log in first' }, 403) : getAuth(request.headers.get('x-ptd-site') === '1').handler(request);

  const api = serve(async (route: string, body: any, request: Request) => {
    if (route.startsWith('/op/')) return handleOp(app, route.slice(4), body, request);
    if (route.startsWith('/job/')) {
      const name = route.slice(5), job = jobs[name];
      if (!job) return json({ error: 'route' }, 404);
      if (!request.headers.get('x-neon-trigger-invocation-id')) return json({ error: 'Please log in first' }, 401);
      return json({ value: await job(ctxFor(null, body)) });
    }
    const uid = await userOf(request);
    if (!uid) return json({ error: 'Please log in first' }, 401);
    if (route === '/files/upload') { const table = String(body.table || 'file').replace(/[^a-z0-9_]/gi, '').slice(0, 60) || 'file'; const key = `${uid}/${table}/${crypto.randomUUID()}`; return json({ value: { key, url: await uploadUrl(key) } }); }
    if (route === '/files/download') { const key = String(body.key || ''); if (!key.startsWith(uid + '/')) return json({ error: 'Not your files' }, 403); return json({ value: { url: await downloadUrl(key) } }); }
    return json({ error: 'route' }, 404);
  });

  return { tryOp: (name: string, params: any, uid: string | null) => ops[name](ctxFor(uid, params)), fetch: async (request: Request) => { const old = await retired(); if (old) return old; const p = new URL(request.url).pathname; return p === AUTH_BASE || p.startsWith(AUTH_BASE + '/') ? authRoute(request) : api.fetch(request); } };
}
