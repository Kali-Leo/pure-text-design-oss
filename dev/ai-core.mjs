// Model requests and response parsing shared by the browser and local server.


const styleLines = q => {
  if (Array.isArray(q.feel)) return [`Desired look and feel: ${q.feel.join(', ')}`];
  const t = q.tokens || {};
  return [
    `Style keywords: ${(q.words || []).join(', ')}`,
    `Style tokens: Background ${t.bg}, Card/Surface ${t.surface}, Primary text ${t.ink}, Secondary text ${t.sub}, Primary color ${t.accent}, Secondary color ${t.accent2}, Border ${t.line}, Round corner approximation ${t.r}px. `,
  ];
};

const ruleLines = q => (q.rules || '').trim() ? ['Product description (user input) : ', q.rules.trim(), ''] : [];

const nameLines = q => (q.appName || '').trim() ? [`Product name: ${q.appName.trim()}`, ''] : ['The product has no name yet. Leave it unnamed.'];

const subLines = q => [
  ...(q.plans ? ['Use <button data-checkout="plan ID"> for checkout. For authenticated customers, check the signed-in email in public.ptd_customers (email, plan, status) through the backend.'] : []),
  'Subscriptions use <form data-subscribe> with <input type="email" name="email">, a submit button and a hidden success message in <div data-subscribed hidden>. The system handles submission.',

  '',
];

const DEV = {
  phone: { who: 'mobile', what: 'phone app', bars: '.navbar' },
  tablet: { who: 'tablet', what: 'tablet app', bars: '.navbar, .sidebar' },
  desktop: { who: 'desktop', what: 'desktop or web app', bars: '.topbar, .sidebar, .menu' },
  watch: { who: 'wearable', what: 'watch app', bars: '.statusbar' },

};
const devOf = q => { const d = q.device || {}; return Object.assign({ kind: 'phone', w: 360, h: 740, shape: 'rounded', round: false, input: 'touch' }, d, DEV[d.kind] ? {} : { kind: 'phone' }); };
const devLines = q => {
  const d = devOf(q);
  return [
    `Canvas: ${DEV[d.kind].what}, ${d.w}×${d.h}, ${d.shape === 'circle' || d.round ? 'circular' : d.shape === 'rounded' ? 'rounded corners' : 'square corners'}.`,
    ...(/^(phone|tablet)$/.test(d.kind) ? ['The system displays time, signal and battery above the canvas. Omit them.'] : []),
    d.input === 'touch' ? 'Use pointer events for touch gestures.' : 'Support mouse and keyboard.',

    ...(d.note ? [d.note] : []),
    ...(q.lang ? [`UI language: ${q.lang}. `] : []),
  ];
};
const pageLines = q => (q.pages || []).flatMap(p => [`[Page id=${p.id}]`, p.text, '']);

function specPrompt(q) {
  if (Array.isArray(q.feel)) return feelSpecPrompt(q);
  return [
    'Design a shared stylesheet for the following app.',
    ...devLines(q),
    'Each screen will use this stylesheet.',
    '',
    ...styleLines(q),
    '',
    ...ruleLines(q),
    ...pageLines(q),
    'Requirements:',
    "Return only JSON: {\"css\":\"shared stylesheet\"}",
    `- Screen Size ${devOf(q).w}×${devOf(q).h}. Include font and reset rules plus these classes: `,
    `  .screen (Full screen container, ${devOf(q).w}×${devOf(q).h}, Scroll when content exceeds itself) , ${DEV[devOf(q).kind].bars}, .title, .subtitle, .muted, `,
    '  .btn, .btn-primary, .btn-secondary, .btn-text, .btn:active Press Effects, .input, .field, .label, .error-text, ',
    '  .card, .list, .list-item, .tabbar, .tab, .tab.active, .tag, .badge, .toast, .spinner (Round animation) , .empty (Empty state) , .divider, .avatar, .icon',
  ].join('\n');
}

function feelSpecPrompt(q) {
  const d = devOf(q), D = DEV[d.kind];
  return [
    `Design a ${D.what} using the following product brief and page descriptions.`,
    ...devLines(q),
    '',
    ...styleLines(q),
    '',
    ...ruleLines(q),
    ...pageLines(q),
    'Create a cohesive visual system for this audience and use case. Return shared CSS and live controls that capture the defining qualities of the design.',
    'Coordinate typography, density, contrast and borders. Map sliders to perceptual changes in corner radius and shadow. Keep the underlying layout stable as values change.',
    'Select representative page IDs for a preview before the user confirms the design.',
    'Implement apply as a repeatable JavaScript function. It receives all control values keyed by ID on load and after each change. Each HTML control runs in an iframe. Read ptdValue and call ptdSet(nextValue).',
    'Return only JSON of this shape, replacing the examples with real values: {"css":"shared CSS","apply":"function (values) { ... }","controls":[{"id":"density","name":"Density","value":50,"ui":"HTML with inline script"}],"reps":["page ID"]}',

  ].join('\n');
}

const PANEL = `The panel provides light and dark theme variables. Use --ink for text, --muted for secondary text, --bg for recessed surfaces, --paper for raised surfaces, --line for borders, --foreground for accents, --background for the base, --input for fields and switches, --radius-md and --radius-sm for corners and --shadow-xs for raised elements. Body text is 13px.
Match these built-in controls:

input[type=range] { width: 100%; height: 18px; margin: 0; accent-color: var(--foreground); cursor: pointer; }
.seg { display: flex; flex-wrap: wrap; gap: 4px; padding: 3px; border-radius: var(--radius-md); background: var(--bg); }
.seg button { flex: 1 0 auto; height: 28px; padding: 0 10px; border: 0; border-radius: calc(var(--radius-md) - 2px); background: transparent; color: var(--muted); font: inherit; font-size: 13px; cursor: pointer; }
.seg button.on { background: var(--paper); color: var(--ink); box-shadow: var(--shadow-xs); }
.toggle { position: relative; width: 34px; height: 20px; padding: 0; border: 0; border-radius: 999px; background: var(--input); cursor: pointer; transition: background .15s; }
.toggle::after { content: ''; position: absolute; left: 2px; top: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--background); box-shadow: var(--shadow-xs); transition: transform .15s; }
.toggle.on { background: var(--foreground); }
.toggle.on::after { transform: translateX(14px); }
.swatch { width: 26px; height: 26px; border-radius: 50%; box-shadow: inset 0 0 0 1px rgb(0 0 0 / .14); }`;
function ctrlUiPrompt(q) {
  return [
    'Restyle these isolated HTML controls to match the panel. Preserve names, behavior, value types and ranges. Initialize the control from ptdValue and call ptdSet(nextValue) when edited.',

    '',
    PANEL,
    '',
    'Controls: ',
    ...(q.ctrls || []).flatMap(c => [`[id=${c.id}, Name=${c.name}]`, c.ui, '']),
    'Return only JSON: {"controls": [{"id": "...", "ui": "..."}]}',
  ].join('\n');
}

function cleanCtrls(list) {
  const out = [], ids = new Set();
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || typeof c !== 'object') continue;
    const id = String(c.id || '').trim(), name = String(c.name || '').trim();
    if (!id || ids.has(id) || !name) continue;
    const shown = typeof c.ui === 'string' && c.ui.trim() ? true
      : c.type === 'range' ? isFinite(c.min) && isFinite(c.max)
      : c.type === 'choice' ? Array.isArray(c.options) && c.options.length > 0
      : c.type === 'color' || c.type === 'toggle';
    if (!shown) continue;
    ids.add(id);
    out.push(Object.assign({}, c, { id, name }));
  }
  return out;
}

const POLARIS_KINDS = new Set(['spec', 'ctrlui', 'userflow', 'journey', 'fbanalyze', 'rivals', 'rivaldiff', 'demand', 'chanalyze', 'legal', 'refcopy']);
const POLARIS = [
  '', 'UI copy guidelines:',
  '- Lead with the important information and use one idea per message.',
  '- Use short action labels, no trailing periods on buttons and no exclamation marks.',
  '- Explain the outcome of an error and what to do next. Include a specific value if useful.',
  '- Avoid tutorials. In an empty state use one brief heading and one action.',
  '- Use digits, locale-appropriate thousands separators and a space between values and units.',

].join('\n');

const DB_RULE = [
  '- Call the global db directly with await db.operationName(params). Never reassign, alias or destructure it. Set data-db on invoking elements to the space-separated operation names.',
  '- Include this machine-readable protocol at the beginning of the screen, substituting actual entity names, operations and representative sample records:',
  '<script type="application/json" class="protocol">{"entities":{"book":{"fields":{"id":"id","title":"text"},"samples":[{"id":"b1","title":"Example"}]}},"ops":{"listBooks":{"kind":"list","entity":"book","params":{}}}}</script>',
  '- Field types: id, text, number, boolean, date, datetime, json, image. Include id on every entity.',
  '- list returns an array. Optional filter uses field names for equality. order is a field or -field. limit is a count. get, update and delete require id in params. create and update store matching fields. Return the record, or true for delete.',
  '- For all other operations use kind compute. Define returns with an example value. The preview displays that value and the backend implements its shape.',
  '- Built-ins need no declaration. db.signUp({email,password}) and db.signIn({email,password}) return {id,email}. db.signOut() returns true. db.me() returns a user or null.',
  '- The screen handles display, input, navigation and view state. The backend determines results, validation, available options, sorting, limits, filtering and totals. Use one operation for all writes triggered by a single action. Only format data for display and surface operation errors.',

];
const rulesOf = q => [
  '- Use data-to="pageId" on navigation elements. Add data-go="pageId" for immediate transitions or call go("pageId") after checking a condition. Use data-back or back() to return. Only reference listed pages.',
  '- Pass selections with go("pageId", {key: value}). Read pageParams with defaults for an empty object. Declare "accepts":{"key":"type"} and "passes":{"pageId":{"key":"type"}} in the protocol.',
  '- Use <span data-appname></span> for the product name. The host fills it in.',
  '- Mark every meaningful non-navigation element with data-c="c1", "c2", etc. IDs are unique within a screen. Components can nest. Skip layout-only containers.',
  '- Set data-for on components and links to the exact relevant substring of the page description. Omit it if none applies.',
  '- Implement interactions and visible feedback for every control.',

  ...DB_RULE,
  '',
  `Inline scripts run in a sandbox without alert or localStorage. External links leave the prototype. ${q.icons ? 'Use Lucide icons and draw other graphics inline.' : 'Draw icons and graphics inline.'}`,
  '',
  'Return only the HTML fragment rooted at <div class="screen">. Include the protocol inside the root and use <style> for additional CSS. Shared CSS is already loaded.',
];

const iconLines = q => q.icons ? ['Reference Lucide icons as <svg class="icon"><use href="#i-icon-name"/></svg>. Size with CSS or width and height.', ''] : [];
const linkLines = q => (q.links || []).length
  ? ['Outbound links:', ...q.links.map(l => `- ${l.via || 'Whole page'} to ${l.to}${l.ai ? ' (preserve)' : ''}`), 'Include any other transitions clearly called for in the brief.']
  : ['Infer outbound links from the page description.'];

function screenFixed(q) {
  const D = DEV[devOf(q).kind];
  return [
    `Create one polished, interactive screen for a ${D.what}.`,
    ...devLines(q),
    '',
    ...styleLines(q),
    ...ruleLines(q),
    'Public styles (Loaded automatically) : ',
    q.spec.css,
    '',
    'App pages: ',
    ...pageLines(q),
    ...subLines(q),
    ...iconLines(q),
    ...rulesOf(q),
    POLARIS,
  ].join('\n');
}
function screenThis(q) {
  return [
    `Render page ID ${q.id}.`,
    ...(q.rep ? ['This is a representative page for style confirmation.'] : []),
    ...linkLines(q),
    ...(q.notes || []).length ? ['', 'User notes:', ...noteLines(q)] : [],
    ...((q.fix || []).length ? ['', 'Fix the following protocol errors and return the full screen again:', ...q.fix.map(x => '- ' + x)] : []),

  ].join('\n');
}

function noteLines(q) {
  const on = e => e.c ? `Component ${e.c}` : e.to ? `Link to ${e.to} (${e.text || e.tag})` : `${e.text || e.tag} (<${e.tag}>)`;
  return q.notes.map((n, i) => `${i + 1}. ${n.el ? on(n.el) : n.x == null ? '' : `Position ${Math.round(n.x * 100)}%, ${Math.round(n.y * 100)}%`} ${n.text}`);

}

function cssBlocksOf(css) {
  const out = [];
  let depth = 0, start = 0, q = null;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (q) { if (ch === '\\') i++; else if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === '/' && css[i + 1] === '*') { const j = css.indexOf('*/', i + 2); i = j < 0 ? css.length : j + 1; }
    else if (ch === '{') depth++;
    else if (ch === '}' && depth > 0 && --depth === 0) { out.push(css.slice(start, i + 1).trim()); start = i + 1; }
    else if (ch === ';' && depth === 0) { out.push(css.slice(start, i + 1).trim()); start = i + 1; }
  }
  return out.filter(Boolean);
}

const specBrief = css => {
  const blocks = cssBlocksOf(css || ''), head = b => b.slice(0, b.indexOf('{')).replace(/\/\*[\s\S]*?\*\//g, '').trim();
  const vars = blocks.filter(b => /^:root\b/.test(head(b)) || /^@layer/.test(head(b)) === false && /^html\b|^body\b/.test(head(b)) && /--[\w-]+:/.test(b));
  const sels = [...new Set(blocks.filter(b => !vars.includes(b) && b.indexOf('{') > 0).map(head).filter(h => h && !h.startsWith('@')))];
  return [
    'Shared variables:', vars.join('\n') || '(none)',
    'Available selectors (request css:selector for details):', sels.join(', ') || '(none)',

  ];
};

const reviseRules = q => [
  ...rulesOf(q).slice(0, -1),
  'Declare new operations before calling them. Store persistent state in entity fields.',
];

function reviseFixed(q) {
  const D = DEV[devOf(q).kind];
  return [
    `Revise this interactive ${D.what} screen according to the notes.`,
    ...devLines(q),
    '',
    ...styleLines(q),
    ...ruleLines(q),
    ...specBrief(q.spec.css),
    '',
    'Pages by ID and title. Request pages for the full descriptions.',
    ...(q.pages || []).map(p => `- ${p.id}: ${(p.text.split('\n')[0] || '').trim() || ' (Empty) '}`),
    '',
    ...(q.sub ? subLines(q) : []),
    ...iconLines(q),
    ...reviseRules(q),
    '',
    'Write plain command blocks. Each begins with @@ and a command on its own line. No Markdown fences or JSON wrappers.',
    '- @@ css followed by CSS to append to this screen. Prefer this for style changes.',
    '- @@ set selector followed by lines of style: declarations, attr: name=value (empty deletes), or text: replacement.',
    '- @@ put selector followed by complete replacement element HTML.',
    '- @@ add selector before|after|start|end followed by HTML to insert.',
    '- @@ del selector',
    '- @@ edit followed by a line containing <<<, unique verbatim source, a line containing >>> and replacement text. Use for scripts.',
    '- @@ screen followed by complete HTML starting with <div class="screen" only when a full rewrite is essential.',
    '- @@ need to request context before making changes. One per line: component ID, style, script, css:selector, pages, page:pageId or page:pageId componentId.',
    '- @@ summary followed by one line per change.',
    ...(q.xpage ? ['- @@ page pageId targets a different page for all following commands until the next page header.'] : []),
    'Use precise selectors such as [data-c="c1"]. Preserve component IDs and assign fresh IDs to additions.',

    POLARIS,
  ].join('\n');
}
function reviseThis(q) {
  const full = q.mode !== 'part';
  return [
    `Page ${q.id} description:`,
    q.pageText || '',
    ...linkLines(q),
    '',
    ...(full ? ['Current screen HTML: ', q.html] : [
    "Outline of the current screen. Only the targeted components are expanded.",
      q.skeleton,
      ...(q.protocol ? ['', 'Current protocol. Use edit and keep declarations consistent with calls.', q.protocol] : []),
      ...(q.specRules ? ['', 'Shared CSS:', q.specRules] : []),
      ...(q.styleRules ? ['', 'Local CSS:', q.styleRules] : []),
      ...(q.script ? ['', q.scriptNote || 'This screens scripts: ', q.script] : q.script === '' ? ['', 'The script on this screen is not used to complete the given widgets. '] : []),
    ]),
    '',
    ...(q.notes || []).length ? ['User notes:', ...noteLines(q), 'Use the words to determine intent. Position provides context.', ''] : [],
    ...(full && q.changed ? ['User modified page description of this screen, Please update the interface with the latest description above. ', ''] : []),
    ...((q.fix || []).length ? ['Fix these protocol errors from the previous attempt:', ...q.fix.map(x => '- ' + x), ''] : []),

    ...(q.more || []).length ? ['What do you want to see: ', ...q.more.flatMap(m => [`[${m.t}]`, m.b])] : [],
  ].join('\n');
}

const designLines = q => (q.pages || []).flatMap(p => [
  `[Page id=${p.id}${p.parent ? `, From page ${p.parent} Enter` : ''}]`, p.text,
  ...(p.links || []).length ? ['This page goes to another page: ' + p.links.map(l => `“${l.text}”→ ${l.to}`).join('. ')] : [],
  '',
]);
function userflowPrompt(q) {
  return [
    'Map each user task in this app, including alternative routes, decisions and failures.',
    ...designLines(q),
    'Return only JSON: {"flows":[{"task":"task name","nodes":[{"id":"n1","type":"start|end|screen|decision|system","page":"page ID for screen nodes","text":"question or system action"}],"edges":[{"from":"n1","to":"n2","text":"action or outcome"}]}]}',
    'Use one start per task. Reuse screen nodes for return visits. Keep labels short and omit text on screen nodes.',

  ].join('\n');
}
function journeyPrompt(q) {
  return [
    'Map each user task into ordered stages. Give each stage one to four steps, the page used and a mood score from -2 to 2. Keep labels brief.',
    ...((q.tasks || []).length ? [`Use one journey for each task: ${q.tasks.join(', ')}.`] : ['Identify the tasks from the design.']),
    ...designLines(q),
    'Return only JSON: {"journeys":[{"task":"task name","stages":[{"name":"stage","steps":[{"text":"action","page":"page ID or empty string","feel":0}]}]}]}',

  ].join('\n');
}

const digestLines = q => (q.digests || []).flatMap(d => [d.text, '']);

const dbOpLines = ops => ops.map(o => `- db.${o.name}(${o.args || ''})${o.returns ? ` → ${o.returns}` : ''}: ${o.desc || ''}`);
const cloudLines = q => (q.dbOps || []).length ? [
  '',
  'The live backend supplies these db operations. The preview simulates any missing ones.',
  ...dbOpLines(q.dbOps),
  'Reuse existing operations when possible. Declare both existing and new operations in the protocol.',
] : q.cloudSchema ? [
  '',
  'Use only the declared db operations for persistence, authentication and files.',
  'Current structure of the database (public) : ', q.cloudSchema.sql || ' (no tables yet) ',
  ...(q.cloudSchema.buckets.length ? ['Bucket: ' + q.cloudSchema.buckets.map(b => b.id + (b.public ? ' (Public) ' : '')).join(', ')] : []),
  ...(q.cloudSchema.functions.length ? ['Functions: ' + q.cloudSchema.functions.join(', ')] : []),
] : [];

function connectorLines(q) {
  const have = q.have || {}, list = (q.connectors || []).filter(c => have[c.id]);
  for (const id in have) if (have[id].name && !list.find(c => c.id === id)) list.push({ id, name: have[id].name, api: have[id].base ? `Custom interface ${have[id].base}` : 'Custom interface' });
  if (!list.length) return [];
  return ['Connected services. Access credentials only through process.env inside server functions. Never expose them in the UI or database.',
    ...list.map(c => `- ${c.name}: Environmental variables ${Object.keys(have[c.id].env).join(', ')}${c.api ? '. ' + c.api : ''}`),
    'Call these services from server functions via db._.fn("name", body).', ''];
}

function fbClassifyPrompt(q) {
  return [
    "Classify each feedback item using the supplied pages and original messages.",
    'Page: ', ...(q.pages || []).map(p => `- ${p.id}: ${p.text.split('\n')[0]}`), '',
    'Feedback: ', ...(q.items || []).map(f => `[${f.id}]${f.page ? ` (On page ${f.page}) ` : ''} ${f.text.slice(0, 1200)}`), '',
    "Return only JSON: {\"items\":[{\"id\":\"feedback ID\",\"type\":\"bug | feature | ux | praise | question | complaint | other\",\"page\":\"page ID or empty\",\"sentiment\":0,\"priority\":1,\"summary\":\"short summary\"}]}",
    "Keep any supplied page ID. Use integer sentiment from -2 to 2 and priority 1 to 3, where 3 is urgent.",
  ].join('\n');
}
function fbAnalyzePrompt(q) {
  return [
    "Group recurring issues into actionable recommendations. Cite the IDs of the supporting messages.",
    ...ruleLines(q),
    'Page: ', ...(q.pages || []).map(p => `- ${p.id}: ${p.text.split('\n').slice(0, 3).join(' / ')}`), '',
    'Feedback (Type, Page, Feelings, Light and Heavy, Original) : ', ...(q.items || []).map(f => `[${f.id}] ${f.cls ? `${f.cls.type} ${f.cls.page || '-'} ${f.cls.sentiment} P${f.cls.priority}` : ''} ${f.text.slice(0, 500)}`), '',
    "Return only JSON: {\"insights\":[{\"title\":\"\",\"analysis\":\"\",\"suggestion\":\"\",\"page\":\"page ID or empty\",\"evidence\":[\"feedback ID\"],\"priority\":1}]}",
    "Return up to eight insights, most urgent first. Skip praise and isolated questions.",
    "Use page titles in prose. Give a specific change that can be applied to the page.",
  ].join('\n');
}

function newsletterPrompt(q) {
  return [
    "Write one newsletter issue for subscribers based on the supplied app design.",
    ...ruleLines(q),
    ...nameLines(q),
    'Design of each page: ', ...pageLines(q),
    q.topic ? `Topic: ${q.topic}` : 'Choose a useful subject based on the app.',
    q.link ? `URL: ${q.link}` : '', (q.past || []).length ? 'Previous titles to avoid: ' + q.past.join(', ') : '', '',
    "Return only JSON: {\"title\":\"\",\"subtitle\":\"\",\"html\":\"body HTML\"}. Use only h2, p, ul, li, strong and a tags.",
    "Use the app language. Write to one reader and give specific useful examples.",
  ].filter(x => x !== '').join('\n');
}

function rivalsPrompt(q) {
  return [
    "Identify real competitors and useful search terms for discussions of the same problem.",
    ...ruleLines(q),
    'Design of each page: ', ...pageLines(q),
    (q.known || []).length ? 'Users already tracking it: ' + q.known.join(', ') : '', '',
    "Return only JSON: {\"rivals\":[{\"name\":\"\",\"url\":\"official URL\",\"why\":\"overlap\"}],\"queries\":[\"query\"],\"country\":\"two-letter country code\"}",
    "Find three to eight direct competitors or substitutes with known official URLs. Exclude those already tracked.",
    "Use four to six English queries of two to four words each. Describe user problems without brand names.",
  ].filter(x => x !== '').join('\n');
}

function rivalDiffPrompt(q) {
  return [
    "Compare before and after snapshots. Report only meaningful changes in features, pricing, positioning or audience.",
    `Our App: ${q.app || ''}`,
    ...(q.changed || []).flatMap(c => [`[${c.name} · ${c.kind} · ${c.url}]`, 'Before: ', c.before, 'After: ', c.after, '']),
    "Return only JSON: {\"changes\":[{\"rival\":\"competitor ID\",\"kind\":\"feature | pricing | messaging | audience\",\"summary\":\"short summary\",\"importance\":1,\"url\":\"source URL\"}]}. Use importance from 1 to 3.",
    'Competitor id: ' + (q.changed || []).map(c => `${c.name}=${c.rival}`).filter((v, i, a) => a.indexOf(v) === i).join(', '),
    '- No meaningful change gives an empty array. ',
  ].join('\n');
}

function demandPrompt(q) {
  return [
    "Use the supplied discussions and reviews to find unmet needs. Merge related reports, cite evidence and compare with the app design.",
    ...ruleLines(q),
    'Page designs: ', ...pageLines(q),
    'Public discussion: ', ...(q.posts || []).slice(0, 120).map((p, i) => `[p${i}] (${p.src}, ${p.score || 0} min) ${p.title} ${p.text}`.slice(0, 600)),
    'Competing evaluation: ', ...(q.reviews || []).flatMap(r => (r.reviews || []).slice(0, 30).map((x, i) => `[r${r.rival}_${i}] (${r.name}, ${x.rating} Star) ${x.title} ${x.text}`.slice(0, 500))), '',
    "Return only JSON: {\"demand\":[{\"title\":\"\",\"need\":\"\",\"evidence\":[\"source ID\"],\"covered\":\"yes | partly | no\",\"suggestion\":\"\",\"page\":\"page ID or empty\",\"priority\":1}]}",
    "Rank up to ten supported needs by evidence and severity. Use priorities from 1 to 3.",
    "Write in English and keep IDs out of the prose. Suggest concrete changes for unmet needs.",
  ].join('\n');
}

function refCopyPrompt(q) {
  return [
    "Write the referral dialog for this app. Preserve all stated reward amounts and conditions.",
    ...ruleLines(q),
    ...nameLines(q),
    'Page (Look App What is it, In what language) : ', ...(q.pages || []).slice(0, 8).map(p => `- ${p.text.split('\n').slice(0, 2).join(' / ')}`), '',
    `Form of recommended plan: ${{ dual: 'Double rewards: The invitees and the invited friends are rewarded', milestone: 'Step reward: A few people are invited for the reward', waitlist: 'Queue list: Get in line, Every one of them is invited forward' }[q.mode] || q.mode}`,
    q.giver ? `Invitations rewards (user input, As you wish) : ${q.giver}` : '', q.taker ? `A reward for invited friends (user input, As you wish) : ${q.taker}` : '',
    ...(q.steps || []).length ? ['steps: ', ...q.steps.map(x => `- Invitation complete ${x.n} people: ${x.reward}`)] : [], '',
    "Return only JSON: {\"lang\":\"en\",\"title\":\"\",\"intro\":\"\",\"email\":\"\",\"join\":\"\",\"link\":\"\",\"copy\":\"\",\"copied\":\"\",\"count\":\"{n} invitations\",\"position\":\"Position {n}\",\"next\":\"{n} more for {reward}\",\"friend\":\"\"}",
    "Use the app language, short labels and a clear welcome message for the invited friend.",
  ].filter(x => x !== '').join('\n');
}

function socialPrompt(q) {
  return [
    "Draft three distinct social posts for this app. Cover a user problem, a specific feature and a concrete use case.",
    ...ruleLines(q),
    ...nameLines(q),
    'Design of each page: ', ...pageLines(q),
    q.link ? `URL: ${q.link}` : '', q.topic ? `The point this time (user input) : ${q.topic}` : '', '',
    'Return only JSON: {"posts": [{"text": "Body of Post"}]}',
    "Use the app language. Limit each post to 270 characters including any supplied URL.",
    "For threads, separate sections with two blank lines.",
  ].filter(x => x !== '').join('\n');
}

function icpPrompt(q) {
  return [
    "Convert the ideal customer description into Apollo contact search filters.",
    `User description: ${q.icp}`,
    'App purpose: ', ...(q.pages || []).slice(0, 6).map(p => `- ${p.text.split('\n').slice(0, 2).join(' / ')}`), '',
    "Return only JSON: {\"person_titles\":[],\"person_seniorities\":[],\"person_locations\":[],\"organization_locations\":[],\"organization_num_employees_ranges\":[\"1,10\"],\"q_keywords\":\"\"}",
    "Use three to eight common English job titles and only supported Apollo seniority values. Leave unspecified filters empty.",
  ].join('\n');
}

function coldSeqPrompt(q) {
  return [
    "Draft a three-message email sequence for the described audience.",
    ...ruleLines(q),
    ...nameLines(q),
    'Design of each page: ', ...pageLines(q),
    `Target customers (user input) : ${q.icp}`, q.link ? `URL: ${q.link}` : '', '',
    'Return only JSON: {"steps": [{"subject": "", "body": "", "delay": 0}]}',
    "Use delay 0 for the first message and 3 to 5 days for later steps. Keep each body under 80 words. Use only supplied facts.",
    "Write in English.",
  ].filter(x => x !== '').join('\n');
}

function chAnalyzePrompt(q) {
  return [
    "Analyze the last 30 days of acquisition and conversion metrics for the following app.",
    ...ruleLines(q),
    'Page: ', ...(q.pages || []).map(p => `- ${p.id}: ${p.text.split('\n')[0]}`), '',
    `Definition of conversion: ${q.goal ? `Visitors to page ${q.goal}` : 'Not decided yet (Access only) '}`,
    'Channel data: ', ...(q.channels || []).map(c => `- [${c.id}] ${c.name} (${c.cat}) : ${JSON.stringify(c.m)}`), '',
    'Unattributed referrers: ' + ((q.refs || []).map(r => `${r.host} ${r.n}`).join(', ') || 'None'), '',
    "Return only JSON: {\"insights\":[{\"title\":\"\",\"analysis\":\"\",\"suggestion\":\"\",\"channel\":\"channel ID or empty\",\"priority\":1}]}",
    "Rank up to six recommendations by impact. Explain missing evidence if the data is sparse.",
    "Use channel names in prose, with priorities from 1 to 3.",
  ].join('\n');
}

const LEGAL_REGIONS = { eu: 'EU / European Economic Area (GDPR, ePrivacy) ', gb: 'United Kingdom (UK GDPR, PECR) ', ch: 'Switzerland (FADP) ', us: 'United States (California CCPA/CPRA Other state privacy laws, COPPA, CAN-SPAM) ', ca: 'Canada (PIPEDA, Quebec Law 25, CASL) ', br: 'Brazil (LGPD) ', cn: 'China Mainland (Personal Information Protection Act, Cybersecurity Act, Data Security Act, App Standards for filing and personal information collection) ', jp: 'Japan (APPI) ', kr: 'Korea (PIPA) ', in: 'India (DPDP Act) ', au: 'Australia (Privacy Act, APPs) ', sg: 'Singapore (PDPA) ', za: 'South Africa (POPIA) ' };
const LEGAL_BUILTIN = [
    "Consider these platform features when identifying existing controls:",
    "- banner: Consent controls for optional analytics and experiments.",
    "- docs: Policy pages at /legal-privacy, /legal-terms and /legal-cookies.",
    "- request: Visitor data requests at /legal-request.",
    "- Feedback includes the visitor message and the page where it was sent.",
    "- Enabled newsletter subscriptions send email addresses to Beehiiv.",
    "- Enabled referral links use email addresses for attribution and abuse prevention.",
    "- Channel statistics aggregate visits by day and referring host.",
];
function legalFactLines(q) {
  return [
    ...ruleLines(q),
    'Design of each page: ', ...pageLines(q),
    'Whats actually used in every screen: ', ...(q.facts || []).map(f => `- Page ${f.page}: ${JSON.stringify(f.uses)}`), '',
    ...(q.cloudSchema ? ['Backend Structure (public) : ', q.cloudSchema.sql || ' (Empty) ', ''] : ['Backend: Off (The data is only in the visitors own browser) ', '']),
    ...(q.connectors || []).length ? ['Access to third party services: ' + q.connectors.map(c => `${c.id} (${c.name}) `).join(', '), ''] : ['No third party service', ''],
    `Statistical analysis (A/B Test Mode PostHog, Channels of distribution attributed to the first party cookie) : ${q.tracking ? 'Its working' : 'Use it'}. Feedback portal: ${q.feedback ? 'Its on' : 'Close'}. Recommendation Plan: ${q.referral ? 'Its on' : 'Off'}. Published: ${q.published ? 'Yes' : 'No'}`, '',
  ];
}
function legalPrompt(q) {
  return [
    "Review the supplied product behavior and identify possible privacy and consumer protection requirements for each region. Flag uncertainty and missing facts.",
    ...LEGAL_BUILTIN, '',
    ...nameLines(q),
    ...legalFactLines(q),
    'Region (key: Description) : ', ...Object.entries(LEGAL_REGIONS).map(([k, v]) => `- ${k}: ${v}`), '',
    "Return only JSON with one entry per supplied region, using this structure:",
    "{\"lang\":\"en\",\"regions\":{\"eu\":{\"applies\":true,\"reqs\":[{\"id\":\"requirement-id\",\"text\":\"requirement and authority\",\"ok\":false,\"where\":{\"kind\":\"banner | docs | request | page | backend | none\",\"ref\":\"\"},\"fix\":\"\"}]}},\"trackers\":[{\"name\":\"\",\"cat\":\"analytics | marketing | necessary\",\"purpose\":\"\"}],\"banner\":{\"title\":\"\",\"text\":\"\",\"accept\":\"\",\"reject\":\"\",\"settings\":\"\",\"save\":\"\",\"necessary\":\"\",\"analytics\":\"\",\"marketing\":\"\",\"policy\":\"\"},\"request\":{\"title\":\"\",\"intro\":\"\",\"types\":{\"access\":\"\",\"correct\":\"\",\"delete\":\"\",\"export\":\"\",\"withdraw\":\"\",\"optout\":\"\",\"appeal\":\"\"},\"email\":\"\",\"detail\":\"\",\"submit\":\"\",\"done\":\"\"},\"links\":{\"privacy\":\"\",\"terms\":\"\",\"cookies\":\"\",\"request\":\"\"}}",
    "Use the app language for visible labels and purposes.",
    "Include only relevant requirements. For pages, ref is the page ID. For docs use privacy, terms or cookies.",
    "Mark ok only where evidence shows the requirement is satisfied. Otherwise supply a specific fix.",
    "Distinguish existing behavior from proposed changes.",
  ].join('\n');
}
function legalDocPrompt(q) {
  return [
    "Draft a privacy policy, terms and cookie policy based on this app and its enabled features.",
    ...LEGAL_BUILTIN, '',
    ...legalFactLines(q),
    'Requirements:',
    "Use the app language and describe only the observed collection, processing and sharing of data.",
    '- A single document meets both of these areas: ' + Object.values(LEGAL_REGIONS).join('. ') + '. Individual rights by region (Like what“If youre in the European Economic Area or the United Kingdom”“If youre a California resident”“If youre in China”) . ',
    "Describe data types, purposes, legal bases, retention, recipients and rights. Mark missing facts for review.",
    "Use {{Product name}} as the product placeholder. Leave unknown contact and company information as explicit placeholders.",
    "Use Markdown headings, lists and links to /legal-request.",
    'Return only JSON: {"privacy": "Markdown", "terms": "Markdown", "cookies": "Markdown"}',
  ].join('\n');
}

function schemaPrompt(q) {
  const sc = q.cloudSchema;
  return [
    "Propose incremental Postgres changes for this app on Neon.",
    "Use connected MCP tools only for relevant context from user-authorized sources.",
    '',
    ...ruleLines(q),
    'App pages: ',
    ...pageLines(q),
    'Current structure of the database (public) : ', sc.sql || ' (no tables yet) ',
    'Bucket: ' + (sc.buckets.map(b => b.id).join(', ') || 'None'),
    'Existing Server Functions: ' + (sc.functions.join(', ') || 'None'),
    '',
    ...connectorLines(q),
    ...((q.memory || '').trim() ? ['Required security constraints:', q.memory.trim(), ''] : []),
    ...(q.fix ? ['Limit changes to the reported security issue.', `- Location: ${q.fix.where || ''}`, `- Question: ${q.fix.why || q.fix.detail || ''}`, ...(q.fix.snippet ? ['- Problem code: ', q.fix.snippet] : []), ''] : []),
    ...(q.error ? ['The last time you put it up SQL Theres been a mistake (The whole things gone, The database hasnt changed) , Please re-modify the whole modification after the correction: ', String(q.error).slice(0, 1500), ''] : []),
    'Requirements:',
    "Return only JSON: {\"sql\":\"incremental SQL or an empty string\"}",
    "All statements run in one transaction. Preserve existing tables and data.",
    "Access goes through authenticated server functions. Use user_id uuid not null for user-owned data. Do not add policies.",
    '- Do not insert example data. Only fixed dictionary data can be inserted. ',
  ].join('\n');
}

const protocolLines = q => q.protocol ? [
    "Merged screen protocols. Use entities for storage and samples for shape only. Match compute results to the returns example. The pages array identifies callers.",
  JSON.stringify({ entities: q.protocol.entities, ops: q.protocol.ops }, null, 1),
  ...((q.protocol.conflicts || []).length ? ['Screen declarations do not match (Choose one, Change the way you write in the screen edits) : ', ...q.protocol.conflicts.map(c => '- ' + c)] : []),
  '',
] : [];

const BK_RULES = [
  '- All data access runs in a Node.js 24 server function. No row-level security is provided. Enforce access in every SQL query with the authenticated uid, except explicitly public reads. Parameterize all values.',
  '- sql runs in one transaction. Supply only constraints, indexes and essential reference data. No begin, commit, table creation, new columns, policies, destructive changes or sample data.',
  '- Authentication is built in. Each handler receives the authenticated uid.',
  '- Implement compute operations as async ({params, uid, query, run, env, _}) => result. query(sql, values) uses $1, $2 and returns rows. Convert numeric strings explicitly. Use run.operationName(params) for standard operations, env for secrets, _ for shared helpers and fetch for external calls. Match the returns example. Throw user-facing errors.',
  '- jobs have name, UTC cron (minute hour day month weekday), desc and code of the form async ({query, run, env, _}) => {...}. Jobs have no uid and run after publication. Use [] if unnecessary.',

];
const BK_OUT = 'Return only JSON: {"sql": "", "helpers": "", "ops": [{"name": "", "desc": "One sentence", "code": "async ({ params, uid, query, run, env, _ }) => { … }"}], "jobs": [{"name": "", "cron": "", "desc": "One sentence", "code": "async ({ query, run, env, _ }) => { … }"}], "renames": {"Page id": {"Previous Name": "New Name"}}, "edits": [{"page": "", "find": "", "to": ""}]}';
function backendFixed(q) {
  const sc = q.cloudSchema || { sql: '', buckets: [], functions: [] };
  return [
    'Implement a Neon backend with Postgres, authentication, files and server functions.',
    'Treat the product brief and approved screen protocols as the specification.',
    '',
    ...ruleLines(q),
    'App pages: ',
    ...pageLines(q),
    ...connectorLines(q),
    ...((q.memory || '').trim() ? ['Required security constraints:', q.memory.trim(), ''] : []),
    ...protocolLines(q),
    'Current structure of the database (public) : ', sc.sql || ' (no tables yet) ',
  ].join('\n');
}
function backendThis(q) {
  const step = q.step || 'build';
  return [
    ...(q.error ? [String(q.error).slice(0, 1500), ''] : []),
    ...(q.fixOf ? ['Previous unapplied response:', q.fixOf, 'Only return changed ops and jobs. Leave unchanged sql and helpers empty. Repeat renames and edits.', ''] : []),
    ...((q.more || []).length ? ['You asked me last time, User response: ', ...q.more.map(a => `- ${a.q}: ${a.a}`), ''] : []),
    ...(step === 'build' ? [
      'Implement persistence without changing the interface.',
      'The system generates tables and list, get, create, update and delete operations. Tables and columns use snake_case. Each table includes id uuid, user_id uuid and created_at timestamptz.',
      ...(q.planLines || []),
      ...BK_RULES,
      'Provide one handler per compute operation. Optional helpers attach functions to _ with _, query and env in scope.',
      'Align equivalent operation and entity names in renames, keyed by page ID then old name. Resolve naming collisions and standardize parameters and return values.',
      'For changes requiring script edits, give a page ID, unique verbatim find text and replacement to. Restrict changes to the calls involved.',

      BK_OUT,
    ] : [
      q.step === 'rule' ? 'Update only SQL, handlers and jobs related to this rule.' : 'Implement missing operations declared by the interface.',
      ...((q.newTables || []).length ? [`System New Tables: ${q.newTables.join(', ')}`] : []),
      'Backend Existing Operation (Global variable db) : ', ...dbOpLines(q.ops || []),
      'Currently compute Action, Timed task processor and helpers: ', String(q.code || '').trim() || ' (Not yet) ',
      '',
      ...(q.prior ? ['Previous proposal:', q.prior, 'Feedback:', String(q.feedback || ''), 'Return the full revised proposal.'] : []),
      'Please change the current backend: ',
      ...BK_RULES,
      'Return complete code for each changed handler or job. Append any new shared functions in helpers. Reuse equivalent operations through renames and apply targeted edits if necessary.',

      BK_OUT,
    ]),
  ].join('\n');
}

function l10nPrompt(q) {
  return [
    `Localize this HTML screen from ${q.from} to ${q.to}.`,
    '',
    q.html,
    '',
    "Translate only user-facing content. Preserve structure, styling, script logic and all data attributes.",
    "Return only the translated HTML fragment.",
  ].join('\n');
}

export function parseRevise(text) {
  let s = String(text || '').replace(/\r/g, '');
  const fence = s.match(/```[a-z]*\n([\s\S]*?)\n```/i); if (fence && /^\s*@@ /m.test(fence[1]) && !/^\s*@@ /m.test(s.replace(fence[0], ''))) s = fence[1];
  const first = s.search(/^@@ /m);
  if (first < 0) { const html = extractHTML(s); return /^<div[^>]*class="[^"]*\bscreen\b/.test(html) ? { need: [], ops: [], screen: html, summary: [], backend: '' } : null; }
  const out = { need: [], ops: [], screen: '', summary: [], backend: '', pages: {} };
  const parts = s.slice(first).split(/^@@ /m).filter(Boolean);
  let cur = null;
  const push = o => { if (cur) (out.pages[cur] = out.pages[cur] || []).push(o); else out.ops.push(o); };
  for (const p of parts) {
    const nl = p.indexOf('\n'), head = (nl < 0 ? p : p.slice(0, nl)).trim(), body = nl < 0 ? '' : p.slice(nl + 1).replace(/\n+$/, '');
    const [op, ...rest] = head.split(/\s+/), arg = rest.join(' ');
    if (op === 'page') { if (!arg) return null; cur = arg; continue; }
    if (op === 'need') out.need.push(...body.split(/\n/).map(x => x.trim()).filter(Boolean));
    else if (op === 'summary') out.summary.push(...body.split(/\n/).map(x => x.replace(/^[-•\d., \s]+/, '').trim()).filter(Boolean));
    else if (op === 'backend') {  }
    else if (op === 'screen') out.screen = extractHTML(body);
    else if (op === 'css') { if (body.trim()) push({ op, css: body.trim() }); }
    else if (op === 'edit') {
      const m = /^<<<[ \t]*\n([\s\S]*?)\n>>>[ \t]*\n?([\s\S]*)$/.exec(body) || /^<<<[ \t]*\n([\s\S]*?)\n>>>[ \t]*$/.exec(body);
      if (!m || !m[1] || /^(<<<|>>>)[ \t]*$/m.test(m[2] || '') || /^(<<<|>>>)[ \t]*$/m.test(m[1])) return null;
      push({ op, find: m[1], to: m[2] || '' });
    }
    else if (op === 'set') {
      if (!arg) return null;
      const o = { op, sel: arg, style: '', attr: [], text: null };
      for (const line of body.split(/\n/)) { const m = /^(style|attr|text):\s?(.*)$/.exec(line); if (!m) continue; if (m[1] === 'style') o.style += (o.style ? ';' : '') + m[2].trim(); else if (m[1] === 'attr') { const a = /^([\w:-]+)=(.*)$/.exec(m[2].trim()); if (a) o.attr.push([a[1], a[2]]); } else o.text = m[2]; }
      push(o);
    }
    else if (op === 'put' || op === 'add' || op === 'del') {
      if (!arg) return null;
      if (op === 'add') { const m = /^(.*?)\s+(before|after|start|end)$/.exec(arg); if (!m) return null; push({ op, sel: m[1], where: m[2], html: body }); }
      else push(op === 'put' ? { op, sel: arg, html: body } : { op, sel: arg });
      if (op !== 'del' && !body.trim()) return null;
    }
    else return null;
  }
  if (!out.need.length && !out.ops.length && !out.screen && !Object.keys(out.pages).length) return null;
  return out;
}
function extractHTML(out) {
  let s = out.replace(/```[a-z]*\n?/gi, '').trim();

  const w = s.match(/<parameter name="content">([\s\S]*?)<\/parameter>/i);
  if (w) s = w[1].trim();
  const i = s.indexOf('<');
  return i < 0 ? '' : s.slice(i);
}

function extractJSON(out) {
  const s = String(out || '');
  const fence = s.match(/```(?:json)?[^\n]*\n([\s\S]*?)\n\s*```/i);
  for (const t of fence ? [fence[1], s] : [s]) {
    const end = t.lastIndexOf('}');
    for (let i = t.indexOf('{'); i >= 0 && i < end; i = t.indexOf('{', i + 1)) {
      try { const j = JSON.parse(t.slice(i, end + 1)); if (j && typeof j === 'object' && !Array.isArray(j)) return j; } catch (e) {}
    }
  }
  return null;
}

const MAKE = { spec: specPrompt, ctrlui: ctrlUiPrompt, userflow: userflowPrompt, journey: journeyPrompt,  schema: schemaPrompt, fbclassify: fbClassifyPrompt, fbanalyze: fbAnalyzePrompt, legal: legalPrompt, legaldoc: legalDocPrompt, l10n: l10nPrompt, chanalyze: chAnalyzePrompt, refcopy: refCopyPrompt, rivals: rivalsPrompt, newsletter: newsletterPrompt, rivaldiff: rivalDiffPrompt, demand: demandPrompt, social: socialPrompt, icp: icpPrompt, coldseq: coldSeqPrompt };

export const MCP_KINDS = new Set(['schema']);

export function traceAtoms(m) {
  const out = [];
  for (const s of (m && m.segs) || []) s.lines.forEach((text, i) => out.push({ doc: s.id, id: i + 1, from: i + 1, to: i + 1, text, kind: s.source === 'system' ? 'sys' : s.source === 'table' || s.source === 'helper' ? 'ref' : 'line', group: s.id, source: s.source }));
  return out;
}
export const atomKey = a => a.doc + '#' + a.id;
export const atomsSig = atoms => { let h = 5381; for (const ch of atoms.map(a => a.doc + '\u0001' + a.kind + '\u0001' + a.text).join('\n')) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0; return h.toString(36) + ':' + atoms.length; };

const KIND_LABELS = { list: 'List', get: 'Get', create: 'Create', update: 'Update', delete: 'Delete' };
const describeOrder = o => { const d = String(o).charAt(0) === '-', k = String(o).replace(/^-/, ''); return `Sort by ${k} ${d ? 'Descending order' : 'Ascending'}Sort`; };
export function opText(name, o) {
  if (!o || typeof o !== 'object') return name;
  const parts = [o.kind === 'compute' ? `Compute as defined in Calculate/${name}` : `${KIND_LABELS[o.kind] || o.kind}${o.entity ? ` ${o.entity} ` : ''}Log`];
  if (o.kind === 'list') parts.push(o.order ? describeOrder(o.order) : 'Newest first');
  if (o.kind === 'list' && o.limit) parts.push(`at most ${o.limit} items`);
  if ((o.filter || []).length) parts.push(`Filter by ${o.filter.join(', ')}`);
  if (o.toggle) parts.push(`Toggle ${o.toggle}`);
  return parts.join(', ');
}
export const SETTINGS_SEG = 'Settings/Register and Login';
const LOGIN_OPS = new Set(['signUp', 'signIn', 'signOut', 'me']);
export function bookView(m, extra = {}) {
  if (!m) return m;
  const keep = m.segs.filter(s => s.source !== 'system').map(s => s.source === 'op' ? Object.assign({}, s, { title: 'The setting of this matter', lines: s.lines.map(l => { const i = l.indexOf(' '); let o = null; try { o = JSON.parse(l.slice(i + 1)); } catch (e) {} return o ? opText(l.slice(0, i), o) : l; }) }) : s);
  const settings = (extra.settings || []).filter(Boolean);
  if (settings.length) keep.unshift({ id: SETTINGS_SEG, source: 'setting', title: 'Registration and login settings', lines: settings });
  const ids = new Set(keep.map(s => s.id)), paths = {};
  for (const [a, list] of Object.entries(m.paths || {})) { paths[a] = list.filter(id => ids.has(id)); if (LOGIN_OPS.has(a) && settings.length) paths[a].unshift(SETTINGS_SEG); }
  const reach = {}; for (const list of Object.values(paths)) for (const id of list) reach[id] = (reach[id] || 0) + 1;
  return Object.assign({}, m, { segs: keep, paths, reach, components: extra.components || {}, triggers: extra.triggers || {} });
}

const actionLine = (m, a) => { const x = m.actions[a], tr = (m.triggers || {})[a] || {}; const where = x.job ? 'Auto-execution in time' : x.pages.map(p => { const t = tr[p]; return `On Page ${p}` + (t && t.c ? `, By components ${p}/${t.c}“${t.text}”trigger` : t && t.text ? `, By Page“${t.text}”trigger` : ''); }).join('. '); return `- ${a}: ${where}. Involving ${(m.paths[a] || []).join(', ') || ' (No this App Your own backend content) '}`; };
const segHead = (m, s) => `${s.id}: ${s.title}`;

export const componentsText = comps => ['Visible components by page, indented by nesting:', ...Object.entries(comps || {}).flatMap(([p, list]) => [`[Page ${p}]`, ...list.map(x => `${'  '.repeat((x.depth || 0) + 1)}${p}/${x.c} ${x.text || ' (No Text) '}`)])];
export const traceText = m => [...(Object.keys(m.components || {}).length ? [...componentsText(m.components), ''] : []), 'Actions by ID:', ...Object.keys(m.actions).map(a => actionLine(m, a)), '', 'Materials (Only once per paragraph, Numbering per line) : ', ...m.segs.map(s => [segHead(m, s), ...s.lines.map((l, i) => `  ${s.id}#${i + 1} ${l}`)].join('\n'))].join('\n');

export const atomsText = (m, atoms) => { const by = {}; for (const a of atoms) (by[a.doc] = by[a.doc] || []).push(a); return Object.entries(by).map(([doc, list]) => { const s = (m.segs || []).find(x => x.id === doc); return [s ? segHead(m, s) : doc, ...list.map(a => `  ${atomKey(a)} ${a.text}`)].join('\n'); }).join('\n'); };
export const actionsText = (m, list) => list.map(a => actionLine(m, a)).join('\n');

const BOOK_HEAD = [
  'Write a rulebook for the designer explaining the outcomes users experience in the app.',
  'Use only the supplied components, actions, logic, backend and authentication settings. Organize chapters by activity and define shared concepts once in the glossary.',
  'Enclose visible names in curly double quotation marks and map them to page and component IDs in refs. Use plain descriptions for anything invisible. Explain behavior without implementation details.',

].join('\n');
const BOOK_CITE = "Omit c for page references. Cite source lines in atoms for every rule and term, and actions for every rule.";
const RULEBOOK_FIXED = [BOOK_HEAD, '', BOOK_CITE, '', "Return only JSON: {\"chapters\": [{\"title\": \"Chapter Name\", \"rules\": [{\"title\": \"Rules Title\", \"text\": \"Rule body\", \"refs\": [{\"name\": \"Name\", \"page\": \"Page Numbering\", \"c\": \"Component Number\"}], \"actions\": [\"action ID\"], \"atoms\": [\"segment#row\"], \"notes\": [{\"kind\": \"Risk\", \"text\": \"Notes\"}]}]}], \"terms\": [{\"name\": \"Terms Name\", \"text\": \"Explanation\", \"refs\": [{\"name\": \"Name\", \"page\": \"Page Numbering\", \"c\": \"Component Number\"}], \"atoms\": [\"segment#row\"]}]}"].join('\n');
const PLACE_FIXED = [BOOK_HEAD, BOOK_CITE, "Update the existing rulebook. Reconcile changed sources and stale rules, cover uncited lines and actions, correct invalid names and references. Use chapter.rule numbers or Term:name for placements. Return only JSON: {\"placements\": [{\"atom\": \"segment#row\", \"rule\": \"chapter.rule or Term:name\"}], \"action_placements\": [{\"action\": \"action ID\", \"rule\": \"chapter.rule\"}], \"new_rules\": [{\"chapter\": 1, \"title\": \"\", \"text\": \"\", \"refs\": [{\"name\": \"Name\", \"page\": \"Page Numbering\", \"c\": \"Component Number\"}], \"actions\": [\"action ID\"], \"atoms\": [\"segment#row\"], \"notes\": [{\"kind\": \"Risk\", \"text\": \"Notes\"}]}], \"rewrites\": [{\"rule\": \"chapter.rule\", \"title\": \"\", \"text\": \"\", \"refs\": [{\"name\": \"Name\", \"page\": \"Page Numbering\", \"c\": \"Component Number\"}], \"actions\": [\"action ID\"], \"atoms\": [\"segment#row\"], \"notes\": [{\"kind\": \"Risk\", \"text\": \"Notes\"}], \"remove\": false}], \"new_terms\": [{\"name\": \"\", \"text\": \"\", \"refs\": [{\"name\": \"Name\", \"page\": \"Page Numbering\", \"c\": \"Component Number\"}], \"atoms\": [\"segment#row\"]}], \"term_rewrites\": [{\"name\": \"\", \"text\": \"\", \"refs\": [{\"name\": \"Name\", \"page\": \"Page Numbering\", \"c\": \"Component Number\"}], \"atoms\": [\"segment#row\"], \"remove\": false}]}"].join("\n");

const OPT_FIXED = "Identify contradictions between the brief, screens and rulebook. Rank grounded fixes by impact. Return only JSON: {\"items\": [{\"problem\": \"Question\", \"where\": {\"kind\": \"page or rule\", \"ref\": \"Page Numbering or Rule Title\"}, \"fix\": \"How\"}]}";
const optThis = q => ['Page descriptions: ', ...(q.pages || []).flatMap(p => [`[Page ${p.id}]`, p.text]), '', ...componentsText(q.components), '', 'Rulebook: ', q.toc || ' (No rulebook yet) '].join('\n');

const NAMES_FIXED = "Unify labels that clearly describe the same item, action or page. Choose an existing label and skip ambiguous matches. Return only JSON: {\"labels\": [{\"page\": \"Page Numbering\", \"c\": \"Component Number\", \"from\": \"The original version of the widget\", \"to\": \"A unified version\"}]}";
const namesThis = q => [...componentsText(q.components), ...((q.only || []).length ? ['', `New page this time: ${q.only.join(', ')}. Change widgets only on these pages, Consistency of claims with other pages already available. `] : [])].join('\n');

const PARAMS_FIXED = "Match go calls and passes on each source page to the destination accepts and pageParams. Use unique verbatim source snippets for find. Return only JSON: {\"edits\": [{\"page\": \"Page number to start\", \"find\": \"The original text only appeared once on this screen\", \"to\": \"Changed to look like\"}]}";
const paramsThis = q => (q.items || []).map(x => [`[Departure Page ${x.page}]`, x.desc, ...x.issues.flatMap(i => ['', `Mismatch: ${i.why}`, `Go to page ${i.to}: `, i.desc, `${i.to} Received parameters (accepts) : ${JSON.stringify(i.accepts)}`, ...(i.reads.length ? [`${i.to} read the argument statement in the script: `, ...i.reads] : [])]), '', `${x.page} Terms of Service: `, x.protocol, '', `${x.page} script: `, x.script].join('\n')).join('\n\n');
const rulebookThis = q => q.material || '';
const placeThis = q => ['Table of Contents: ', q.toc || '', ...[['Rules with changed source lines: ', q.stale], ['Terms with changed source lines: ', q.staleTerms], ['No reference to the material line: ', q.atoms], ['Something that hasnt been included in the rules yet: ', q.actions], ['The name doesnt match the page: ', q.names], ['Use words to point to other parts of the book: ', q.pointers]].flatMap(([h, b]) => (b || '').trim() ? ['', h, b] : [])].join('\n');
const NOTE_KINDS = new Set(['Risk', 'Lint']);
const cleanNotes = v => (Array.isArray(v) ? v : []).filter(x => x && NOTE_KINDS.has(x.kind) && String(x.text || '').trim()).map(x => ({ kind: x.kind, text: String(x.text).trim() }));
const strs = v => [...new Set((Array.isArray(v) ? v : []).map(String))];

const cleanRefs = v => (Array.isArray(v) ? v : []).filter(x => x && x.name && x.page).map(x => { const page = String(x.page).trim(), c0 = String(x.c || '').trim(), c = c0.startsWith(page + '/') ? c0.slice(page.length + 1) : c0; return Object.assign({ name: String(x.name).trim().replace(/^“|”$/g, ''), page }, c ? { c } : {}); });
const cleanRule = r => ({ title: String(r.title || '').trim(), text: String(r.text || '').trim(), refs: cleanRefs(r.refs), actions: strs(r.actions), atoms: strs(r.atoms), notes: cleanNotes(r.notes) });
const cleanTerm = t => ({ name: String(t.name || '').trim(), text: String(t.text || '').trim(), refs: cleanRefs(t.refs), atoms: strs(t.atoms) });
const cleanTerms = v => { const seen = new Set(); return (Array.isArray(v) ? v : []).filter(t => t && t.name && t.text).map(cleanTerm).filter(t => !seen.has(t.name) && seen.add(t.name)); };
function parseRulebook(text) {
  const j = extractJSON(text);
  if (!j || !Array.isArray(j.chapters)) return null;
  const chapters = j.chapters.filter(c => c && Array.isArray(c.rules)).map(c => ({ title: String(c.title || '').trim(), rules: c.rules.filter(r => r && (r.text || r.title)).map(cleanRule) })).filter(c => c.rules.length);
  return chapters.length ? { chapters, terms: cleanTerms(j.terms) } : null;
}
function parsePlace(text) {
  const j = extractJSON(text); if (!j || typeof j !== 'object') return null;
  const arr = v => Array.isArray(v) ? v : [];
  return { new_terms: cleanTerms(j.new_terms), term_rewrites: arr(j.term_rewrites).filter(t => t && t.name).map(t => Object.assign(cleanTerm(t), { remove: !!t.remove })), placements: arr(j.placements).filter(p => p && p.atom && p.rule).map(p => ({ atom: String(p.atom), rule: String(p.rule) })), action_placements: arr(j.action_placements).filter(p => p && p.action && p.rule).map(p => ({ action: String(p.action), rule: String(p.rule) })), new_rules: arr(j.new_rules).filter(r => r && (r.text || r.title)).map(r => Object.assign(cleanRule(r), { chapter: +r.chapter || 0 })), rewrites: arr(j.rewrites).filter(r => r && r.rule).map(r => Object.assign(cleanRule(r), { rule: String(r.rule), remove: !!r.remove })) };
}

export function bookUncited(book, atoms) { const cited = new Set([...book.chapters.flatMap(c => c.rules.flatMap(r => r.atoms || [])), ...(book.terms || []).flatMap(t => t.atoms || [])]); return atoms.filter(a => a.kind !== 'sys' && a.kind !== 'ref' && !cited.has(atomKey(a))); }
export function bookUncovered(book, m) { const has = new Set(book.chapters.flatMap(c => c.rules.flatMap(r => r.actions || []))); return Object.keys((m && m.actions) || {}).filter(a => !has.has(a)); }

export function bookPointerIssues(book) {
  const out = [], rules = book.chapters.flatMap((c, ci) => c.rules.map((r, ri) => ({ k: `${ci + 1}.${ri + 1}`, title: r.title, text: r.text })));
  const titleOf = t => String(t || '').replace(/[“”]/g, '');
  const check = (where, text, self) => {
    const hit = new Set();
    for (const m of String(text || '').matchAll(/(?<![\d.])(\d+)\.(\d+)(?![\d.])/g)) { const c = book.chapters[+m[1] - 1]; if (c && c.rules[+m[2] - 1] && `${m[1]}.${m[2]}` !== self) hit.add(`Rule ${m[1]}.${m[2]} items`); }
    for (const r of rules) if (r.k !== self && !/^“[^”]+”$/.test(r.title) && titleOf(r.title).length >= 6 && String(text || '').replace(/[“”“”]/g, '').includes(titleOf(r.title))) hit.add(`Rules“${titleOf(r.title)}”`);
    if (hit.size) out.push(`${where}: mentions${[...hit].join(', ')}`);
  };
  for (const r of rules) check(r.k, r.text, r.k);
  for (const t of book.terms || []) check(`Term:${t.name}`, t.text, '');
  return out;
}

export function bookNameIssues(book, comps) {
  const out = [], okRef = x => comps[x.page] && (!x.c || x.c in comps[x.page]);
  const check = (where, text, refs, own) => {
    const names = new Set([...(own ? [own] : []), ...[...String(text || '').matchAll(/“([^”]+)”/g)].map(m => m[1])]);
    for (const n of names) { const r = (refs || []).find(x => x.name === n); if (!r) out.push(`${where}“${n}”: refs Theres no such name in it`); else if (!okRef(r)) out.push(`${where}“${n}”: refs The point page or widget does not exist`); }
  };
  book.chapters.forEach((c, ci) => c.rules.forEach((r, ri) => check(`${ci + 1}.${ri + 1}`, r.text, r.refs)));
  for (const t of book.terms || []) check(`Term:${t.name}`, t.text, t.refs, t.name);
  return out;
}

export const bookToc = book => [book.chapters.map((c, ci) => c.rules.map((r, ri) => `${ci + 1}.${ri + 1} ${r.title}: ${r.text.replace(/\s+/g, ' ')}`).join('\n')).join('\n'), ...((book.terms || []).length ? ['Dictionary: ', ...book.terms.map(t => `Term:${t.name}: ${t.text.replace(/\s+/g, ' ')}`)] : [])].join('\n');
export const staleText = (book, byKey) => book.chapters.flatMap((c, ci) => c.rules.map((r, ri) => r.lost && r.lost.length ? [`${ci + 1}.${ri + 1} ${r.title}`, r.text, `Can not delete folder: %s: No such folder: ${(r.atoms || []).join(', ') || ' (none) '}`, `A line that doesnt exist anymore: ${r.lost.join('. ')}`, ...(r.atoms || []).filter(k => byKey[k]).map(k => `${k} ${byKey[k].text}`)].join('\n') : null)).filter(Boolean).join('\n\n');
export const staleTermsText = (book, byKey) => (book.terms || []).filter(t => t.lost && t.lost.length).map(t => [`Term:${t.name}`, t.text, `Can not delete folder: %s: No such folder: ${(t.atoms || []).join(', ') || ' (none) '}`, `A line that doesnt exist anymore: ${t.lost.join('. ')}`, ...(t.atoms || []).filter(k => byKey[k]).map(k => `${k} ${byKey[k].text}`)].join('\n')).join('\n\n');

export function bookApply(book, r, byKey, actions) {
  const at = ref => { const [ci, ri] = String(ref).split('.').map(x => +x - 1); const c = book.chapters[ci]; return c && c.rules[ri] ? { c, r: c.rules[ri], ri } : null; };
  const okAct = a => !actions || a in actions;
  const keep = rule => Object.assign(rule, { atoms: rule.atoms.filter(k => byKey[k]), actions: (rule.actions || []).filter(okAct) });
  for (const w of r.rewrites || []) { const h = at(w.rule); if (!h) continue; if (w.remove) h.r.removed = true; else Object.assign(h.r, keep({ title: h.r.title, text: w.text || h.r.text, refs: w.text ? w.refs : (h.r.refs || []), atoms: w.atoms.length ? w.atoms : h.r.atoms, actions: w.actions.length ? w.actions : (h.r.actions || []), notes: w.notes }), { lost: [] }); }
  for (const p of r.placements || []) { const h = at(p.rule); if (h && byKey[p.atom] && !h.r.atoms.includes(p.atom)) h.r.atoms.push(p.atom); }
  for (const p of r.action_placements || []) { const h = at(p.rule); if (h && okAct(p.action)) { h.r.actions = h.r.actions || []; if (!h.r.actions.includes(p.action)) h.r.actions.push(p.action); } }
  for (const nr of r.new_rules || []) { const c = book.chapters[nr.chapter - 1] || book.chapters[book.chapters.length - 1]; if (c) { const { chapter, ...rule } = nr; c.rules.push(keep(rule)); } }
  book.terms = book.terms || [];
  const keepT = t => Object.assign(t, { atoms: (t.atoms || []).filter(k => byKey[k]) });
  for (const w of r.term_rewrites || []) { const t = book.terms.find(x => x.name === w.name); if (!t) continue; if (w.remove) t.removed = true; else Object.assign(t, keepT({ name: t.name, text: w.text || t.text, refs: w.text ? w.refs : (t.refs || []), atoms: w.atoms.length ? w.atoms : t.atoms }), { lost: [] }); }
  for (const nt of r.new_terms || []) if (!book.terms.some(x => x.name === nt.name)) book.terms.push(keepT(nt));
  for (const p of r.placements || []) { const m = String(p.rule).match(/^Term[:](.+)$/); if (!m) continue; const t = book.terms.find(x => x.name === m[1].trim()); if (t && byKey[p.atom] && !t.atoms.includes(p.atom)) t.atoms.push(p.atom); }
  book.terms = book.terms.filter(t => !t.removed);
  for (const c of book.chapters) c.rules = c.rules.filter(x => !x.removed);
  book.chapters = book.chapters.filter(c => c.rules.length);
  return book;
}

export function bookRebase(prev, atoms, actions) {
  const sameKey = a => a.doc + '\u0001' + a.kind + '\u0001' + (a.group || '') + '\u0001' + a.text, pool = new Map();
  for (const a of atoms) { const k = sameKey(a); if (!pool.has(k)) pool.set(k, []); pool.get(k).push(a); }
  const map = {}, oldText = {};
  for (const o of prev.atoms || []) { oldText[atomKey(o)] = o.text; const l = pool.get(sameKey(o)); if (l && l.length) map[atomKey(o)] = atomKey(l.shift()); }
  const chapters = prev.chapters.map(c => ({ title: c.title, rules: c.rules.map(r => { const lost = (r.atoms || []).filter(k => !map[k]).map(k => `${k}: ${String(oldText[k] || '').replace(/\s+/g, ' ')}`); return { title: r.title, text: r.text, refs: r.refs || [], actions: (r.actions || []).filter(a => !actions || a in actions), atoms: (r.atoms || []).filter(k => map[k]).map(k => map[k]), notes: r.notes || [], lost }; }) }));
  const terms = (prev.terms || []).map(t => ({ name: t.name, text: t.text, refs: t.refs || [], atoms: (t.atoms || []).filter(k => map[k]).map(k => map[k]), lost: (t.atoms || []).filter(k => !map[k]).map(k => `${k}: ${String(oldText[k] || '').replace(/\s+/g, ' ')}`) }));
  return { chapters, terms };
}

export function bookDiff(prev, next) {
  const flat = b => Object.fromEntries((b && b.chapters ? b.chapters : []).flatMap(c => c.rules.map(r => [r.title, r.text + '\n' + (r.notes || []).map(n => n.kind + n.text).join('\n')])));
  const a = flat(prev), b = flat(next);
  return { added: Object.keys(b).filter(t => !(t in a)), removed: Object.keys(a).filter(t => !(t in b)), changed: Object.keys(b).filter(t => t in a && a[t] !== b[t]) };
}
export function aiPrompt(q) {
  const p = aiPromptParts(q);
  return p ? p.filter(Boolean).join('\n\n') : null;
}

export function aiPromptParts(q) {

  if (q.kind === 'revise') return [reviseFixed(q), cloudLines(q).join('\n').trim(), reviseThis(q)];
  if (q.kind === 'screen') return [screenFixed(q), cloudLines(q).join('\n').trim(), screenThis(q)];
  if (q.kind === 'backend') return [backendFixed(q), '', backendThis(q)];
  if (q.kind === 'rulebook') return [RULEBOOK_FIXED, '', rulebookThis(q)];
  if (q.kind === 'rulebook-place') return [PLACE_FIXED, '', placeThis(q)];
  if (q.kind === 'optimize') return [OPT_FIXED, '', optThis(q)];
  if (q.kind === 'names') return [NAMES_FIXED, '', namesThis(q)];
  if (q.kind === 'params') return [PARAMS_FIXED, '', paramsThis(q)];
  const make = MAKE[q.kind];
  return make ? ['', '', make(q) + (POLARIS_KINDS.has(q.kind) ? '\n' + POLARIS : '')] : null;
}

export function aiParse(q, text) {
  let out = null;
    if (q.kind === 'spec') { const j = extractJSON(text); if (j && j.css) out = Object.assign({ css: j.css }, Array.isArray(q.feel) ? { apply: typeof j.apply === 'string' ? j.apply : '', ctrls: cleanCtrls(j.controls), reps: (Array.isArray(j.reps) ? j.reps : []).map(String) } : {}); }
    else if (q.kind === 'backend') {
      const j = extractJSON(text), arr = v => Array.isArray(v) ? v : [];

      if (j && typeof j === 'object' && !Array.isArray(j) && ['sql', 'ops', 'renames', 'edits', 'jobs', 'helpers'].some(k => k in j)) out = {
        sql: typeof j.sql === 'string' ? j.sql : '',
        jobs: arr(j.jobs).filter(t => t && /^[A-Za-z_$][\w$]{0,39}$/.test(String(t.name || '')) && /^\S+ \S+ \S+ \S+ \S+$/.test(String(t.cron || '').trim()) && typeof t.code === 'string' && t.code.trim()).map(t => ({ name: t.name, cron: String(t.cron).trim(), desc: String(t.desc || ''), code: t.code })),
        helpers: typeof j.helpers === 'string' ? j.helpers : '', ops: arr(j.ops).filter(o => o && /^[A-Za-z_$][\w$]*$/.test(o.name)).map(o => ({ name: o.name, desc: String(o.desc || ''), code: typeof o.code === 'string' && o.code.trim() ? o.code : '' })),
        renames: Object.fromEntries(Object.entries(j.renames && typeof j.renames === 'object' ? j.renames : {}).map(([p, m]) => [p, Object.fromEntries(Object.entries(m && typeof m === 'object' ? m : {}).filter(([a, b]) => /^[\w$]+$/.test(a) && /^[\w$]+$/.test(String(b))).map(([a, b]) => [a, String(b)]))]).filter(([, m]) => Object.keys(m).length)),
        edits: arr(j.edits).filter(e => e && e.page && typeof e.find === 'string' && e.find.trim() && typeof e.to === 'string').map(e => ({ page: String(e.page), find: e.find, to: e.to })),
      };
    }
    else if (q.kind === 'userflow') { const j = extractJSON(text); const flows = j && Array.isArray(j.flows) ? j.flows.filter(f => f && Array.isArray(f.nodes) && Array.isArray(f.edges) && f.nodes.length).map(f => Object.assign(f, { task: String(f.task || '') })) : []; if (flows.length) out = { flow: { flows } }; }
    else if (q.kind === 'schema') {
      const j = extractJSON(text);
      if (j && typeof j.sql === 'string') {
        if (!j.sql.trim()) out = { none: true };
        else out = { sql: j.sql };
      }
    }
    else if (q.kind === 'ctrlui') { const j = extractJSON(text); if (j && Array.isArray(j.controls)) out = { ctrls: j.controls.filter(c => c && c.id != null && typeof c.ui === 'string' && c.ui.trim()).map(c => ({ id: String(c.id), ui: c.ui })) }; }
    else if (q.kind === 'fbclassify') { const j = extractJSON(text); if (j && Array.isArray(j.items)) out = { items: j.items }; }
    else if (q.kind === 'fbanalyze') { const j = extractJSON(text); if (j && Array.isArray(j.insights)) out = { insights: j.insights.slice(0, 8) }; }
    else if (q.kind === 'newsletter') { const j = extractJSON(text); if (j && j.title && j.html) out = { issue: { title: String(j.title), subtitle: String(j.subtitle || ''), html: String(j.html) } }; }
    else if (q.kind === 'rivals') { const j = extractJSON(text); if (j && Array.isArray(j.rivals)) out = { rivals: j.rivals.filter(x => x && x.name).slice(0, 8), queries: (j.queries || []).slice(0, 6), country: String(j.country || 'us').slice(0, 2).toLowerCase() }; }
    else if (q.kind === 'rivaldiff') { const j = extractJSON(text); if (j && Array.isArray(j.changes)) out = { changes: j.changes.filter(x => x && x.summary).slice(0, 30) }; }
    else if (q.kind === 'demand') { const j = extractJSON(text); if (j && Array.isArray(j.demand)) out = { demand: j.demand.filter(x => x && x.title).slice(0, 10) }; }
    else if (q.kind === 'refcopy') { const j = extractJSON(text); if (j && j.title && j.join) out = { copy: j }; }
    else if (q.kind === 'social') { const j = extractJSON(text); if (j && Array.isArray(j.posts)) out = { posts: j.posts.filter(x => x && x.text).slice(0, 5) }; }
    else if (q.kind === 'icp') { const j = extractJSON(text); if (j && typeof j === 'object') out = { filters: j }; }
    else if (q.kind === 'coldseq') { const j = extractJSON(text); if (j && Array.isArray(j.steps)) out = { steps: j.steps.filter(x => x && x.subject && x.body).slice(0, 6) }; }
    else if (q.kind === 'chanalyze') { const j = extractJSON(text); if (j && Array.isArray(j.insights)) out = { insights: j.insights.slice(0, 6) }; }
    else if (q.kind === 'legal') { const j = extractJSON(text); if (j && j.regions && typeof j.regions === 'object') { const regions = {}; for (const k of Object.keys(LEGAL_REGIONS)) { const g = j.regions[k] || {}; regions[k] = { applies: !!g.applies, reqs: (Array.isArray(g.reqs) ? g.reqs : []).filter(x => x && x.text).slice(0, 14) }; } out = { lang: String(j.lang || ''), regions, trackers: Array.isArray(j.trackers) ? j.trackers.slice(0, 20) : [], banner: j.banner || {}, request: j.request || {}, links: j.links || {} }; } }
    else if (q.kind === 'legaldoc') { const j = extractJSON(text); if (j && typeof j.privacy === 'string' && j.privacy.trim()) out = { docs: { privacy: j.privacy, terms: String(j.terms || ''), cookies: String(j.cookies || '') } }; }
    else if (q.kind === 'journey') { const j = extractJSON(text); const journeys = j && Array.isArray(j.journeys) ? j.journeys.filter(x => x && Array.isArray(x.stages) && x.stages.length).map(x => Object.assign(x, { task: String(x.task || '') })) : []; if (journeys.length) out = { journey: { journeys } }; }
    else if (q.kind === 'revise') out = parseRevise(text);
    else if (q.kind === 'rulebook') out = parseRulebook(text);
    else if (q.kind === 'rulebook-place') out = parsePlace(text);
    else if (q.kind === 'optimize') { const j = extractJSON(text); out = j && Array.isArray(j.items) ? { items: j.items.filter(x => x && String(x.problem || '').trim() && String(x.fix || '').trim()).map(x => ({ problem: String(x.problem).trim(), fix: String(x.fix).trim(), where: x.where && /^(page|rule)$/.test(x.where.kind) && x.where.ref ? { kind: x.where.kind, ref: String(x.where.ref).trim() } : null })) } : null; }
    else if (q.kind === 'names') { const j = extractJSON(text); if (j && Array.isArray(j.labels)) out = { labels: j.labels.filter(x => x && x.page && x.c && typeof x.from === 'string' && x.from.trim() && typeof x.to === 'string' && x.to.trim() && x.from.trim() !== x.to.trim()).map(x => { const page = String(x.page), c0 = String(x.c); return { page, c: c0.startsWith(page + '/') ? c0.slice(page.length + 1) : c0, from: x.from.trim(), to: x.to.trim() }; }) }; }
    else if (q.kind === 'params') { const j = extractJSON(text); if (j && Array.isArray(j.edits)) out = { edits: j.edits.filter(e => e && e.page && typeof e.find === 'string' && e.find.trim() && typeof e.to === 'string').map(e => ({ page: String(e.page), find: e.find, to: e.to })) }; }
    else { const html = extractHTML(text); if (html) out = { html }; }
  return out;
}
