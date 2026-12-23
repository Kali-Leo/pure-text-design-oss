import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
for (const name of process.argv.slice(2)) {
  const t = fs.readFileSync(fileURLToPath(new URL(`./node_modules/lucide-static/icons/${name}.svg`, import.meta.url)), 'utf8');
  console.log(t.slice(t.indexOf('>', t.indexOf('<svg')) + 1, t.lastIndexOf('</svg>')).split('\n').map(l => l.trim()).join('').replace(/ \/>/g, '/>'));
}
