// Trace screen actions through API handlers and SQL for the rulebook.


import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const acorn = require('acorn'), esbuild = require('esbuild');

const parse = code => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
const walk = (node, fn) => { if (!node || typeof node.type !== 'string') return; if (fn(node) === false) return; for (const k of Object.keys(node)) { const v = node[k]; if (Array.isArray(v)) v.forEach(c => c && typeof c.type === 'string' && walk(c, fn)); else if (v && typeof v.type === 'string') walk(v, fn); } };
const isFn = n => n && /^(ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/.test(n.type);
const COMMENT = /^(\/\/|\/\*|\*)/, PUNCT = /^[\s{}()\[\];,]*$/;
const linesOf = (src, a, b) => src.slice(a, b).split('\n').map(s => s.trim()).filter(s => s && !COMMENT.test(s) && !PUNCT.test(s));
const memberName = n => n.type === 'MemberExpression' && !n.computed && n.object.type === 'Identifier' ? n.object.name + '.' + (n.property.name || n.property.value) : null;

const walkA = (node, fn, anc = []) => { if (!node || typeof node.type !== 'string') return; fn(node, anc); anc.push(node); for (const k of Object.keys(node)) { const v = node[k]; if (Array.isArray(v)) v.forEach(c => c && typeof c.type === 'string' && walkA(c, fn, anc)); else if (v && typeof v.type === 'string') walkA(v, fn, anc); } anc.pop(); };
const isKeyCall = n => n.type === 'CallExpression' && ((n.callee.type === 'MemberExpression' && n.callee.object.type === 'Identifier' && n.callee.object.name === 'db') || (n.callee.type === 'Identifier' && (n.callee.name === 'go' || n.callee.name === 'back')));
const STMT = /^(ExpressionStatement|VariableDeclaration|ReturnStatement)$/;
export function scriptLines(html) {
  const picked = [];
  for (const m of String(html).matchAll(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/g)) {
    const src = m[1]; let ast; try { ast = parse(src); } catch (e) { continue; }
    const fns = new Set(), add = (a, b, pre = '') => picked.push({ at: a, text: (pre + src.slice(a, b)).replace(/\s+/g, ' ').trim() });
    walkA(ast, (n, anc) => {
      if (!isKeyCall(n)) return;
      const fi = anc.map(isFn).lastIndexOf(true); fns.add(fi >= 0 ? anc[fi] : ast);
      const st = [...anc].reverse().find(a => STMT.test(a.type)), cond = [...anc].reverse().find(a => a.type === 'IfStatement' && a.test.start <= n.start && n.end <= a.test.end);
      if (cond) return;
      if (st && (fi < 0 || anc.indexOf(st) > fi)) add(st.start, st.end); else add(n.start, n.end);
    });
    for (const f of fns) walkA(f === ast ? ast : f.body, (n, anc) => { if (n.type === 'IfStatement' && !anc.some((a, i) => isFn(a) && a !== f)) add(n.test.start, n.test.end, 'if '); });
  }
  const seen = new Set();
  return picked.sort((a, b) => a.at - b.at).map(x => x.text.length > 200 ? x.text.slice(0, 199) + '…' : x.text).filter(t => t && !seen.has(t) && seen.add(t));
}

function defsOf(src, ast) {
  const fns = {}, objs = {};
  const add = (name, node, whole) => { if (isFn(node)) fns[name] = { node, start: whole.start, end: whole.end }; else if (node && node.type === 'ObjectExpression') { objs[name] = {}; for (const p of node.properties) if (p.type === 'Property' && isFn(p.value)) objs[name][p.key.name || p.key.value] = { node: p.value, start: p.start, end: p.end }; } };
  for (const st of ast.body) {
    const d = st.type === 'ExportNamedDeclaration' ? st.declaration : st;
    if (!d) continue;
    if (d.type === 'FunctionDeclaration' && d.id) add(d.id.name, d, d);
    else if (d.type === 'VariableDeclaration') { for (const v of d.declarations) if (v.id.type === 'Identifier') add(v.id.name, v.init, d.declarations.length === 1 ? d : v); }
    else if (d.type === 'ExpressionStatement' && d.expression.type === 'AssignmentExpression') { const n = memberName(d.expression.left); if (n) add(n, d.expression.right, d); }
  }
  return { fns, objs };
}

function refsOf(node) {
  const out = { calls: new Set(), indexed: new Set(), routes: new Set(), run: new Set(), helpers: new Set(), sqls: [] };
  walk(node, n => {
    if (n.type === 'CallExpression') {
      const c = n.callee;
      if (c.type === 'Identifier') { out.calls.add(c.name); if (c.name === 'query' && n.arguments[0]) { const a = n.arguments[0]; out.sqls.push(a.type === 'Literal' && typeof a.value === 'string' ? a.value : a.type === 'TemplateLiteral' && !a.expressions.length ? a.quasis.map(q => q.value.cooked).join('') : null); } if (c.name === 'call' && n.arguments[0] && n.arguments[0].type === 'Literal') out.routes.add(n.arguments[0].value); }
      const m = memberName(c); if (m) out.calls.add(m);
      if (c.type === 'MemberExpression' && c.computed && c.object.type === 'Identifier') out.indexed.add(c.object.name);
    }
    if (n.type === 'MemberExpression' && !n.computed && n.object.type === 'Identifier') { if (n.object.name === 'run') out.run.add(n.property.name); if (n.object.name === '_') out.helpers.add(n.property.name); }
  });
  return out;
}

export async function traceMaterial({ screens, pageNames, calls, plan, ai, runtime, template, authConfig, catalog, explain }) {
  ai = ai || {}; plan = plan || { tables: {}, ops: {} };
  const segs = new Map(), findings = [];
  const seg = (id, source, title, lines, extra) => { if (!segs.has(id)) segs.set(id, Object.assign({ id, source, title, lines }, extra || {})); return id; };

  const tplJs = esbuild.transformSync(template, { loader: 'ts' }).code, tplAst = parse(tplJs), T = defsOf(tplJs, tplAst);
  let rtAst; try { rtAst = parse(runtime); } catch (e) { throw new Error('Browser runtime cannot parse: ' + e.message); }
  const R = defsOf(runtime, rtAst);
  const A = authConfig ? defsOf(authConfig, parse(authConfig)) : { fns: {}, objs: {} };

  const handedToAuth = new Set(); walk(tplAst, n => { if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'authOptions') for (const a of n.arguments) for (const c of refsOf(a).calls) if (T.fns[c]) handedToAuth.add(c); });

  const routeBranch = {};
  walk(tplAst, n => { if (n.type !== 'IfStatement') return; const lit = []; walk(n.test, t => { if (t.type === 'Literal' && typeof t.value === 'string' && t.value.startsWith('/')) lit.push(t.value); }); let usesRoute = false; walk(n.test, t => { if (t.type === 'Identifier' && t.name === 'route') usesRoute = true; }); if (usesRoute) for (const l of lit) routeBranch[l] = routeBranch[l] || n; });

  const followServer = (name, kind, out, seen = new Set()) => {
    if (seen.has(name)) return; seen.add(name);
    const d = T.fns[name]; if (!d) return;
    out.add(seg('Server/' + name, 'system', 'System: ' + name, linesOf(tplJs, d.start, d.end)));
    const r = refsOf(d.node);
    for (const c of r.calls) if (T.fns[c]) followServer(c, kind, out, seen);
    if (kind && [...r.indexed].some(o => kindObjs.includes(o))) followKind(kind, out);
  };

  const kindObjs = T.fns.handleOp ? [...refsOf(T.fns.handleOp.node).indexed].filter(o => T.objs[o]) : [];
  const followKind = (kind, out) => { for (const o of kindObjs) { const props = T.objs[o]; if (!props[kind]) continue; const p = props[kind]; out.add(seg(`Server/${o}.${kind}`, 'system', `System: ${o} Home ${kind}`, linesOf(tplJs, p.start, p.end))); for (const c of refsOf(p.node).calls) if (T.fns[c]) followServer(c, kind, out); } };
  const followRoute = (route, out) => { const b = routeBranch[route]; if (!b) return; out.add(seg('Server/Route ' + route, 'system', 'System: Route ' + route, linesOf(tplJs, b.start, b.end))); for (const c of refsOf(b).calls) if (T.fns[c]) followServer(c, null, out); };
  const followAuth = out => {
    const d = A.fns.authOptions; if (!d) return;
    out.add(seg('Sign in/authOptions', 'system', 'System: Login settings (authOptions) ', linesOf(authConfig, d.start, d.end)));
    for (const c of handedToAuth) followServer(c, null, out);
  };
  const followBrowser = (name, out, seen = new Set()) => {
    if (seen.has(name)) return; seen.add(name);
    const d = R.fns[name]; if (!d) return;
    out.add(seg('Browser/' + name, 'system', 'System (Browser) : ' + name, linesOf(runtime, d.start, d.end)));
    if (name === 'auth') followAuth(out);
    const r = refsOf(d.node);
    for (const c of r.calls) if (R.fns[c]) followBrowser(c, out, seen);
    for (const rt of r.routes) followRoute(rt, out);
  };

  const helpers = String(ai.helpers || ''), H = helpers.trim() ? defsOf(helpers, parse(helpers)).fns : {};

  const byTable = {}, byFn = {};
  for (const a of catalog || []) { if (a.kind === 'function' || a.kind === 'fn-line') (byFn[a.group] = byFn[a.group] || []).push(a); else { const t = a.kind === 'trigger' ? a.table : a.group; if (t) (byTable[t] = byTable[t] || []).push(a); } }
  const tableSeg = t => { if (!byTable[t]) return null; const lines = []; for (const a of byTable[t]) { lines.push(a.text); if (a.kind === 'trigger') for (const f of byFn[a.group] || []) lines.push(f.text); } return seg('Table/' + t, 'table', 'Tables ' + t, lines, { table: t }); };
  const writes = {};
  const sqlRefs = async (sqls, where, out, w) => {
    for (const s of sqls) {
      if (s === null) { findings.push({ seg: where, text: 'The query statements are not fixed texts, Parameters may be directly concatenated SQL. ' }); continue; }
      const r = await explain(s); if (!r || r.error) continue;
      for (const t of r.tables) { const id = tableSeg(t); if (id) out.add(id); }
      for (const t of r.writes) w.add(t);
    }
  };
  const tableOfEntity = e => { const k = String(e || '').toLowerCase(), al = plan.aliases || {}; for (const [n, t] of Object.entries(plan.tables || {})) if (n.toLowerCase() === k) return t; return al[k] ? tableOfEntity(al[k]) : null; };

  const memo = new Map();
  const traceCode = async (code, id, title, source, out, w, stack) => {
    out.add(seg(id, source, title, String(code).split('\n').map(s => s.trim()).filter(s => s && !COMMENT.test(s) && !PUNCT.test(s))));
    let ast; try { ast = parse('(' + code + ')'); } catch (e) { try { ast = parse(code); } catch (e2) { return; } }
    const r = refsOf(ast);
    await sqlRefs(r.sqls, id, out, w);
    const doHelper = async (h, seen = new Set()) => { if (seen.has(h) || !H['_.' + h]) return; seen.add(h); const d = H['_.' + h]; const hid = seg('Shared/' + h, 'helper', 'Shared code across several calculations', linesOf(helpers, d.start, d.end)); out.add(hid); const rr = refsOf(d.node); await sqlRefs(rr.sqls, hid, out, w); for (const x of rr.helpers) await doHelper(x, seen); };
    for (const h of r.helpers) await doHelper(h);
    for (const x of r.run) { const sub = await traceOp(x, stack, false); for (const k of sub.ids) out.add(k); for (const t of sub.writes) w.add(t); }
  };

  const traceOp = async (name, stack = [], root = true) => {
    const mk = name + (root ? '' : ' (Internal)');
    if (memo.has(mk)) return memo.get(mk);
    const out = new Set(), w = new Set(), res = { ids: out, writes: w };
    if (stack.includes(name)) return res;
    const o = (plan.ops || {})[name];
    if (root) { followBrowser('opCall', out); followServer('handleOp', o && o.kind, out); } else if (o && o.kind !== 'compute') followKind(o.kind, out);
    if (o) {
      out.add(seg('Action/' + name, 'op', 'The setting of this matter', [`${name} ${JSON.stringify(o)}`]));
      if (o.kind !== 'compute') { const t = tableOfEntity(o.entity); if (t) { const id = tableSeg(t.table); if (id) out.add(id); if (/^(create|update|delete)$/.test(o.kind)) w.add(t.table); } }
      else if ((ai.ops || {})[name]) await traceCode(ai.ops[name].code, 'Calculate/' + name, 'Calculate code', 'handler', out, w, [...stack, name]);
    }
    memo.set(mk, res); return res;
  };

  const actions = {}, paths = {}, pageSeg = {};
  for (const [pid, html] of Object.entries(screens || {})) {
    const body = String(html).replace(/<script type="application\/json" class="protocol">[\s\S]*?<\/script>/, '');
    const found = new Set([...body.matchAll(/(?<![\w$])db\.([\w$]+)\s*\(/g)].map(m => m[1]));
    for (const m of body.matchAll(/data-db="([^"]+)"/g)) for (const op of m[1].split(/\s+/)) if (op) found.add(op);
    for (const op of found) { const a = actions[op] || (actions[op] = { pages: [], sels: {} }); if (!a.pages.includes(pid)) a.pages.push(pid); const sel = ((calls || {})[pid] || {})[op]; if (sel) a.sels[pid] = sel; }
    const sl = found.size ? scriptLines(body) : [];
    if (sl.length) pageSeg[pid] = seg('App script/' + pid, 'script', 'This part of the script determines the outcome', sl);
  }
  for (const op of Object.keys(actions)) {
    if (R.fns['db.' + op]) { const out = new Set(); followBrowser('db.' + op, out); paths[op] = [...out]; writes[op] = []; continue; }
    const r = await traceOp(op); paths[op] = [...r.ids]; writes[op] = [...r.writes];
  }
  for (const [op, a] of Object.entries(actions)) for (const p of a.pages) if (pageSeg[p] && paths[op] && !paths[op].includes(pageSeg[p])) paths[op].unshift(pageSeg[p]);
  for (const [name, j] of Object.entries(ai.jobs || {})) {
    const key = 'Set reminder:' + name, out = new Set(), w = new Set();
    followRoute('/job/', out);
    await traceCode(`// Press cron Expression ${j.cron} (UTC) Go to the point\n` + j.code, 'Set reminder/' + name, 'Scheduled code execution', 'job', out, w, []);
    actions[key] = { pages: [], sels: {}, job: true }; paths[key] = [...out]; writes[key] = [...w];
  }
  const reach = {}; for (const ids of Object.values(paths)) for (const id of ids) reach[id] = (reach[id] || 0) + 1;
  const used = new Set(Object.values(paths).flat());
  const tables = Object.fromEntries([...segs.values()].filter(s => s.table && used.has(s.id)).map(s => [s.table, s.id]));
  return { segs: [...segs.values()].filter(s => used.has(s.id)), actions, paths, reach, writes, findings, tables, pageNames: pageNames || {} };
}
