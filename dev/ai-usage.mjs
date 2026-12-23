// node dev/ai-usage.mjs [minutes | --watch]


import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const F = path.join(os.homedir(), '.local/share/pure-text-design-oss/ai-usage.jsonl');
const read = () => { try { return fs.readFileSync(F, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); } catch (e) { return []; } };
const tin = u => (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
const n = v => Math.round(v).toLocaleString('en-US');
const line = r => `${new Date(r.t).toLocaleTimeString()}  ${r.what}${r.ok ? '' : ' (failure) '}  ${r.secs} s  Enter ${n(tin(r.usage))} (Cache Read ${n(r.usage.cache_read_input_tokens || 0)})   Output ${n(r.usage.output_tokens || 0)}  $${(r.cost || 0).toFixed(4)}`;
const sum = rs => rs.reduce((a, r) => ({ in: a.in + tin(r.usage), read: a.read + (r.usage.cache_read_input_tokens || 0), out: a.out + (r.usage.output_tokens || 0), cost: a.cost + (r.cost || 0) }), { in: 0, read: 0, out: 0, cost: 0 });
const total = (rs, label) => { const s = sum(rs); return `${label}: ${rs.length} Next call, Enter ${n(s.in)} token (Cache Read ${n(s.read)}) , Output ${n(s.out)} token, Total ${n(s.in + s.out)} token, NYO $${s.cost.toFixed(3)}`; };
if (process.argv[2] === '--watch') {
  let seen = read().length;
  const mine = [];
  console.log('Start monitoring, After each completion of a task AI Call one line');
  setInterval(() => {
    const all = read();
    for (const r of all.slice(seen)) { mine.push(r); console.log(line(r)); console.log('  ' + total(mine, 'Total')); }
    seen = all.length;
  }, 1000);
} else {
  const mins = +process.argv[2] || 120, since = Date.now() - mins * 60000;
  const rs = read().filter(r => Date.parse(r.t) >= since);
  rs.forEach(r => console.log(line(r)));
  console.log(total(rs, `Recently ${mins} min`));
}
