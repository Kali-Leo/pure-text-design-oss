// Compile shadcn/ui (new-york-v4, ba1503c, MIT) styles into app/index.html.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(DIR, '../../app/index.html');
const src = n => fs.readFileSync(path.join(DIR, 'shadcn', n + '.tsx'), 'utf8');

const lits = t => [...t.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)].map(m => m[1]).filter(x => /\s/.test(x));
const starting = (n, head) => { const s = lits(src(n)).find(x => x.startsWith(head)); if (!s) throw new Error(`${n}: Cant find it“${head}”Start Class Name`); return s; };

function cvaKey(n, section, key) {
  const t = src(n), i = t.indexOf(section + ': {');
  if (i < 0) throw new Error(`${n}: None ${section}`);
  const body = t.slice(i, t.indexOf('\n      },', i));
  const m = body.match(new RegExp(`(?:^|\\n)\\s*"?${key.replace(/[-]/g, '\\-')}"?:\\s*\\n?\\s*"([^"]*)"`));
  if (!m) throw new Error(`${n}: ${section}.${key} I cant find it`);
  return m[1];
}
const S = {
  btn: starting('button', 'inline-flex shrink-0'),
  btnV: k => cvaKey('button', 'variant', k),
  btnS: k => cvaKey('button', 'size', k),
  toggle: starting('toggle', 'inline-flex items-center justify-center gap-2'),
  toggleV: k => cvaKey('toggle', 'variant', k),
  toggleS: k => cvaKey('toggle', 'size', k),
  badge: starting('badge', 'inline-flex w-fit'),
  badgeV: k => cvaKey('badge', 'variant', k),
  input: starting('input', 'h-9 w-full') + ' ' + starting('input', 'focus-visible:') + ' ' + starting('input', 'aria-invalid:'),
  textarea: starting('textarea', 'flex field-sizing-content'),
  card: starting('card', 'flex flex-col gap-6'),
  cardTitle: starting('card', 'leading-none font-semibold'),
  cardDesc: lits(src('card')).find(x => x === 'text-sm text-muted-foreground'),
  popover: starting('popover', 'z-50 w-72'),
  dialogOverlay: starting('dialog', 'fixed inset-0 z-50'),
  dialog: starting('dialog', 'fixed top-[50%]'),
  sheet: starting('sheet', 'fixed z-50 flex flex-col'),
  tooltip: starting('tooltip', 'z-50 w-fit'),
  tooltipArrow: starting('tooltip', 'z-50 size-2.5'),
  tabsList: starting('tabs', 'group/tabs-list'),
  tabsListV: k => cvaKey('tabs', 'variant', k),
  tabsTrigger: starting('tabs', 'relative inline-flex h-[calc(100%-1px)]') + ' ' + starting('tabs', 'data-[state=active]:bg-background'),
  sidebarBtn: starting('sidebar', 'peer/menu-button'),
  label: starting('label', 'flex items-center gap-2 text-sm'),
  table: starting('table', 'w-full caption-bottom'), tableWrap: starting('table', 'relative w-full overflow-x-auto'),
  tableRow: starting('table', 'border-b transition-colors'), tableHead: starting('table', 'h-10 px-2'), tableCell: starting('table', 'p-2 align-middle'),
  alert: starting('alert', 'relative grid w-full'), alertV: k => cvaKey('alert', 'variant', k), alertDesc: starting('alert', 'col-start-2 grid'),
};

function split(classes) {
  const base = [], on = [];
  for (let c of classes.split(/\s+/).filter(Boolean)) {
    const dark = c.startsWith('dark:') ? 'dark:' : '';
    if (dark) c = c.slice(5);
    if (/^group-data-\[variant=default\]\/tabs-list:data-\[state=active\]:/.test(c)) { on.push(dark + c.replace(/^.*data-\[state=active\]:/, '')); continue; }
    if (/^(group|peer)(\/|$)/.test(c)) continue;
    if (/^(group-|data-\[side|data-\[state=closed\]|data-\[orientation|data-\[variant|data-\[spacing|origin-\(|peer\/|has-data-|\[\.border|@container|data-\[size|data-\[placeholder|after:|ring-sidebar|group-has)/.test(c)) continue;
    const m = c.match(/^data-\[(?:state=(?:on|active)|active=true)\]:(.+)$/);
    if (m) { on.push(dark + m[1]); continue; }
    const o = c.match(/^data-\[state=open\]:(.+)$/);
    if (o) { base.push(dark + o[1]); continue; }
    base.push(dark + c);
  }
  return { base, on };
}

const LOOK = c => !/^(dark:)?(fixed|absolute|relative|inset|top-|left-|right-|bottom-|translate|z-|w-|h-|max-w|min-w|grid|flex|gap-|p-|px-|py-|duration-|sm:|outline-none|outline-hidden|col-|row-|self-|justify-|items-|auto-rows|ease-|transition)/.test(c);
const look = cls => cls.split(/\s+/).filter(Boolean).filter(LOOK).join(' ');

const FG = '[--muted:var(--foreground)] border-border';
const G = [
  { name: 'Button · outline · icon', sel: ['.roundbtn', '.obtn', '.chead button', '.fbtop button', '.lghead button', '.chhead button', '#cloudv .sbar button', '.lgq button'],
    cls: [S.btn, S.btnV('outline'), S.btnS('icon'), FG], lit: true },
  { name: 'Button · outline · icon-sm', sel: ['.fscreen .fgen', '#logv .lback', '#logv .lelclose', '.card .next'], cls: [S.btn, S.btnV('outline'), S.btnS('"icon-sm"'), FG], lit: true },
  { name: 'Button · ghost · icon-sm', sel: ['#spanbar button', '.boxopts button', '#chat .cbtn:not(.csend)', '#chat .crev button', '#filesv button:not(.ux-btn)', '#pubpanel button:not(.ux-btn)', ':is(#cloudv, #odlg) .kback', ':is(#cloudv, #odlg) .kdetail button:not(.ux-btn)', ':is(#cloudv, #odlg) .kdetail a.kout', '#cloudv .creq a', '#cloudv .cown button:not(.ux-btn)', '#cloudv .mrow button', '#cloudv .sf button', '#dbrev .dbhead button', '.freview .rbar button', '.srow button', '.fbin .fbact button', '.fbitem button', '.lgr button', '.cfeat .cx'],
    cls: [S.btn, S.btnV('ghost'), S.btnS('"icon-sm"'), FG], lit: true },
  { name: 'Button · ghost · icon-xs', sel: ['.chr .x', '.rvchip button', '.rvq span button', '.chrefs span button', '.fnote .nx', '.card .boxbtn'], cls: [S.btn, S.btnV('ghost'), S.btnS('"icon-xs"'), FG], lit: true },
  { name: 'Button · default · icon-sm', sel: ['#chat .csend'], cls: [S.btn, S.btnV('default'), S.btnS('"icon-sm"')] },
  { name: 'Button · default · icon', sel: ['.fbimp button', '.obtn.go'], cls: [S.btn, S.btnV('default'), S.btnS('icon')] },
  { name: 'Button · default', sel: ['.ux-btn:not(.outline):not(.ghost)'], cls: [S.btn, S.btnV('default'), S.btnS('default')] },
  { name: 'Button · outline', sel: ['.ux-btn.outline'], cls: [S.btn, S.btnV('outline'), S.btnS('default'), FG], lit: true },
  { name: 'Button · ghost', sel: ['.ux-btn.ghost'], cls: [S.btn, S.btnV('ghost'), S.btnS('default'), FG], lit: true },
  { name: 'Button · size sm (listed below the first three groups, over size default) ', sel: ['.ux-btn.sm'], cls: [S.btnS('sm')] },
  { name: 'Button · Press (The one on the toolbar is there) ', sel: ['.roundbtn.on'], cls: ['bg-accent text-accent-foreground'] },
  { name: 'Button · ghost · Delete category (Hover is red) ', sel: ['#filesv .fdel', '#pubpanel .pdrop', ':is(#cloudv, #odlg) .kdrop', '#cloudv .cforget', '#cloudv .mdel', '.cfeat .cx', '.chr .x', '#vpanel .vdel', '#chat .crev .rback', '.freview .rback', '#dbrev .rback', '.fbin .fbno'], cls: ['hover:bg-destructive/10 hover:text-destructive dark:hover:bg-destructive/20'] },
  { name: 'Button · ghost · Click on the class (Hover is green) ', sel: ['#chat .crev .rok', '.freview .rok', '#dbrev .rok', '.fbin .fbok'], cls: ['hover:bg-[var(--success-soft)] hover:text-[var(--success)]'] },
  { name: 'Button · outline · xs', sel: ['.pchip', '.wch', '.chr .lk', '.need'], cls: [S.btn, S.btnV('outline'), S.btnS('xs'), FG], lit: true },
  { name: 'Toggle · sm', sel: ['#devpick button', '#vpanel button', '#cloudv .kbar button'], cls: [S.toggle, S.toggleV('default'), S.toggleS('sm'), FG], lit: true },
  { name: 'Toggle · outline · sm', sel: ['.ochip', '.chgoal span:not(.ux-sub)', '.abgoal span:not(.ux-sub)'], cls: [S.toggle, S.toggleV('outline'), S.toggleS('sm'), FG], lit: true },
  { name: 'Toggle · outline (Square, Keep the size as is) ', sel: ['.lgf', '.lga', '.chhead .chcat', '.scat', '#stylepick .sp-item'], cls: [S.toggle, S.toggleV('outline'), FG], lit: true },
  { name: 'SAFE BLOCKS: Enter your name, Status below', sel: ['.scat'], cls: ['flex-col gap-1 h-16 px-1'] },
  { name: 'Safe Blocks status', sel: ['.scat > span'], cls: ['text-xs font-normal text-muted-foreground'] },
  { name: 'Sidebar · menu button (icon + Text, size default: h-8 text-sm) ', sel: ['#opsv .oside button', '#cloudv .ctabs button'], cls: [S.sidebarBtn, 'h-8 text-sm text-sidebar-foreground'], lit: true },
  { name: 'Tabs · list', sel: ['.ux-tabs'], cls: [S.tabsList, S.tabsListV('default'), 'h-9'] },
  { name: 'Tabs · trigger', sel: ['.ux-tabs button'], cls: [S.tabsTrigger], lit: true },
  { name: 'Badge · outline', sel: ['.ux-badge', '.freview .rc', '.rvchip', '.rvq span', '.chrefs span', '.rvapps span'], cls: [S.badge, S.badgeV('outline')] },
  { name: 'Badge · secondary', sel: ['.chr .ext span:not(.need)', '.ab .who span'], cls: [S.badge, S.badgeV('secondary')] },
  { name: 'Input', sel: ['#opsv .ofield > input', '#opsv td > input:not([type=checkbox])', '#opsv .obar > input', '#pubpanel input[type=text]', '#pubpanel input[type=password]', ':is(#cloudv, #odlg) .kin input', '#cloudv .ksearch', '.orow input', '.opost input', '.oseq input', '.rvhead input', '.rvq input', '.chpick input', '.chr input', '#devpick .dsize input', '#vpanel input[type=number]', '.chead input', '.boxopts input', '.sbissue input', '.opost select'], cls: [S.input], lit: true },
  { name: 'Input · Line up with something else (Dont fill up) ', sel: ['.rvhead input', '.rvq input'], cls: ['w-auto flex-1 basis-48'] },
  { name: 'Textarea', sel: ['#opsv .ofield > textarea', '#pubpanel textarea', ':is(#cloudv, #odlg) .kpaste', '#cloudv .cpaste', '#cloudv .smemt', '.orow textarea', '.opost textarea', '.oseq textarea', '.fbimp textarea', '.sbissue .body'], cls: [S.textarea], lit: true },
  { name: 'Card (Sampling Sons Only) ', sel: ['.card', '.abflow', '.srow', '.shole', '#chat .cbar', '#rules', '.jact', '.uf.screen'], cls: [look(S.card) + ' border-border'], weak: true },

  { name: 'Card (Dashboard sections) ', sel: ['.osec', '.fbchart', '.lgbox', '.scard', '.cfeat', '.abcard', '.fbins > .fbin'], cls: [look(S.card), 'border-border p-6 mb-4'] },
  { name: 'Card · Title Bar (CardHeader To content gap-6) ', sel: ['.osec > .oh', '.cfeat .cname'], cls: ['mb-6'] },
  { name: 'Card · Title (CardTitle) ', sel: ['.osec > .oh .ux-title', '.cfeat .cname', '.fbin h4', '.abcard h4'], cls: [S.cardTitle, 'text-base'] },
  { name: 'Card · Chart title (CardTitle, Xiao No. 1) ', sel: ['.fbchart > .ux-title.h', '.lgbox > .ux-title.h'], cls: [S.cardTitle, 'text-sm'] },
  { name: 'Card · Description (CardDescription) ', sel: ['.ux-sub', '.fbnum i'], cls: [S.cardDesc, 'font-normal'] },
  { name: 'Card · Statistics (shadcn Dashboard section-cards: Its on the top, Numbers text-2xl font-semibold tabular-nums) ', sel: ['.fbnum'], cls: [look(S.card), 'border-border p-6 gap-y-2'] },
  { name: 'Card · Count the numbers', sel: ['.fbnum b'], cls: ['text-2xl font-semibold tabular-nums'] },
  { name: 'Card · List (Tablet placed inside a card, No margin) ', sel: ['.lgreqs', '.rvlog', '.chrows', '.fblist', '.opeople'], cls: [look(S.card), 'border-border overflow-hidden'] },
  { name: 'Table (Place in card) ', sel: ['.ux-tablewrap'], cls: [S.tableWrap, look(S.card), 'border-border'] },
  { name: 'Table', sel: ['.ux-table'], cls: [S.table] },
  { name: 'Table · row', sel: ['.ux-table tr'], cls: [S.tableRow, 'last:border-0'] },
  { name: 'Table · header row (Stay colorless) ', sel: ['.ux-table thead tr'], cls: ['hover:bg-transparent border-b'] },
  { name: 'Table · head', sel: ['.ux-table th'], cls: [S.tableHead, 'first:pl-4 last:pr-4 text-muted-foreground'] },
  { name: 'Table · cell', sel: ['.ux-table td'], cls: [S.tableCell, 'first:pl-4 last:pr-4 py-3'] },
  { name: 'Alert', sel: ['.ux-alert'], cls: [S.alert, S.alertV('default')] },
  { name: 'Alert · destructive', sel: ['.ux-alert.destructive'], cls: [S.alertV('destructive')] },
  { name: 'Alert · description', sel: ['.ux-alert-d'], cls: [S.alertDesc] },
  { name: 'Select (Original frame down, Appearance like Input) ', sel: ['#opsv select.ux-select'], cls: [S.input, 'w-auto min-w-28 pr-8'] },
  { name: 'Sidebar (Width 16rem, shadcn/ui default width) ', sel: ['#opsv .oside'], cls: ['w-64 p-2 gap-1 items-stretch bg-sidebar text-sidebar-foreground border-r border-sidebar-border'] },
  { name: 'Sidebar (Backend panel section, Width 12rem) ', sel: ['#cloudv .ctabs'], cls: ['w-48 p-2 gap-1 items-stretch bg-sidebar text-sidebar-foreground border-r border-sidebar-border'] },
  { name: 'Sidebar · separator', sel: ['#cloudv .ctabs hr'], cls: ['bg-sidebar-border border-0 h-px mx-2 w-auto'] },
  { name: 'Page (Operation View Main Area p-6) ', sel: ['#opsv .omain'], cls: ['p-6'] },

  { name: 'Label', sel: ['.ux-label', '#opsv .ofield > label'], cls: [S.label, 'basis-full'] },
  { name: 'Field (Labels are on top, Box Down. Groups of groups my-4) ', sel: ['.orow:has(> .ux-label)', '#pubpanel .pr:has(> .ux-label)', '.rvhead:has(> .ux-label)', '.rvq:has(> .ux-label)'], cls: ['flex-wrap gap-y-3'] },
  { name: 'Field · Gap', sel: ['.orow:has(> .ux-label)'], cls: ['my-4'] },
  { name: 'Field · Gap (Competitor Page) ', sel: ['.rvhead:has(> .ux-label)', '.rvq:has(> .ux-label)'], cls: ['mb-6'] },
  { name: 'Link (Button Its link Appearance) ', sel: ['.ocollab a', '.fbin q a', '#pubpanel a.purl:not(:has(svg))'], cls: [S.btnV('link'), 'font-medium'] },
  { name: 'Popover (Sampling Sons Only) ', sel: ['#spanbar', '.boxopts', '#devpick', '#vpanel', '#fdesc', '#fbpop', '#pubpanel', '#toast', '#chat .crev', '.freview .rbar', '#mapv .mwait .ux-empty'], cls: [look(S.popover) + ' border-border'], weak: true },
  { name: 'Dialog (Sampling Sons Only) ', sel: ['#filesv .fbox', '#stylepick .sp-box', '#odlg .obox'], cls: [look(S.dialog) + ' border-border'], weak: true },
  { name: 'Dialog · overlay', sel: ['#filesv', '#stylepick', '#odlg'], cls: ['bg-black/50'] },
  { name: 'Sheet (Sampling Sons Only) ', sel: ['#cloudv', '#fcodev', '#clog', '#logv .lelem', '#dbrev'], cls: [look(S.sheet), 'border' + ' border-border'], weak: true },
  { name: 'Tooltip', sel: ['#tip'], cls: [look(S.tooltip), 'px-3 py-1.5'] },
  { name: 'Tooltip · arrow', sel: ['#tip::after'], cls: [look(S.tooltipArrow), 'size-2.5'], pseudo: true },
];

const sel = g => g.weak ? `:where(${g.sel.join(', ')})` : `:is(${g.sel.join(', ')}, #ui#ui)`;

let css = `@import "tailwindcss/theme.css" layer(theme);
@import "tailwindcss/preflight.css" layer(base);
@import "tw-animate-css";
@layer base {
  * { @apply border-border outline-ring/50; }
  body { @apply bg-background text-foreground; }
}
@theme inline {
  --color-background: var(--background); --color-foreground: var(--foreground);
  --color-card: var(--card); --color-card-foreground: var(--card-foreground);
  --color-popover: var(--popover); --color-popover-foreground: var(--popover-foreground);
  --color-primary: var(--primary); --color-primary-foreground: var(--primary-foreground);
  --color-secondary: var(--secondary); --color-secondary-foreground: var(--secondary-foreground);
  --color-muted: var(--muted-bg); --color-muted-foreground: var(--muted-foreground);
  --color-accent: var(--accent-bg); --color-accent-foreground: var(--accent-foreground);
  --color-destructive: var(--destructive);
  --color-border: var(--border); --color-input: var(--input); --color-ring: var(--ring);
  --color-sidebar: var(--sidebar); --color-sidebar-foreground: var(--sidebar-foreground);
  --color-sidebar-accent: var(--sidebar-accent); --color-sidebar-accent-foreground: var(--sidebar-accent-foreground);
  --color-sidebar-border: var(--sidebar-border); --color-sidebar-ring: var(--sidebar-ring);
  --radius-sm: calc(var(--radius) * 0.6); --radius-md: calc(var(--radius) * 0.8); --radius-lg: var(--radius); --radius-xl: calc(var(--radius) * 1.4);
}
`;
const lit = [];
css += '@layer shadcn {\n';
for (const g of G) {
  const { base, on } = split(g.cls.join(' '));
  css += `/* ${g.name} */\n${g.pseudo ? g.sel[0] : sel(g)} { @apply ${base.join(' ')}; }\n`;
  if (on.length && !g.pseudo) css += `${sel(g)}.on { @apply ${on.join(' ')}; }\n`;
  if (g.lit) lit.push(...g.sel);
}

css += `\n:is(${lit.join(', ')}, #ui#ui)[data-lit] { @apply text-primary; }\n`;
css += '}\n';

const tmp = path.join(DIR, '.shadcn.in.css');
fs.writeFileSync(tmp, css);
let out = execFileSync(path.join(DIR, 'node_modules/.bin/tailwindcss'), ['-i', tmp], { cwd: DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
fs.unlinkSync(tmp);
out = out.replace(/^\/\*! tailwindcss[^\n]*\n/, '');

const A = '  /* ---------- shadcn/ui start (generated by dev/ui/build.mjs) ---------- */\n', B = '  /* ---------- shadcn/ui end ---------- */\n';
let html = fs.readFileSync(APP, 'utf8');
const block = A + out.split('\n').map(l => l ? '  ' + l : l).join('\n').replace(/\n*$/, '\n') + B;
if (html.includes(A)) html = html.slice(0, html.indexOf(A)) + block + html.slice(html.indexOf(B) + B.length);
else html = html.replace('\n</style>\n</head>', '\n' + block.replace(/\n$/, '') + '\n</style>\n</head>');
fs.writeFileSync(APP, html);
console.log(`Write in app/index.html: ${G.length} Control Panel, ${out.length.toLocaleString('en-US')} Bytes`);
