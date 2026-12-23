import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { aiParse, aiPromptParts } from './ai-core.mjs';

const read = file => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
const editor = read('../app/index.html');
const scripts = [...editor.matchAll(/^<script>\n([\s\S]*?)^<\/script>/gm)];
assert.ok(scripts.length, 'Missing editor script');
const names = new Set();
for (const [, script] of scripts) {
  new vm.Script(script, { filename: 'app/index.html' });
  for (const [, name] of script.matchAll(/^  (?:async )?function ([\w$]+)/gm)) {
    assert.ok(!names.has(name), 'Duplicate function ' + name);
    names.add(name);
  }
}
const styles = new Set();
for (const key of ['FEEL_WORDS', 'FEEL_STYLES']) {
  const rows = JSON.parse(editor.match(new RegExp('const ' + key + ' = (.+);'))[1]);
  for (const [, ids] of rows) for (const id of ids) styles.add(id);
}
for (const id of styles) {
  const html = read('feel/' + id + '.html');
  for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    new vm.Script(script, { filename: id + '.html' });
  }
  assert.ok(fs.statSync(new URL('feel/thumb/' + id + '.jpg', import.meta.url)).size > 1000);
}

const sample = { id: 'shelf', pages: [{id: 'shelf', text: 'Bookshelf'}], feel: ['Clean'], spec: {css: '.screen{}'} };
for (const kind of ['spec', 'screen', 'revise', 'backend', 'journey', 'userflow', 'rulebook', 'params']) {
  const prompt = aiPromptParts({ ...sample, kind }).join('\n');
  assert.ok(prompt.trim(), 'Empty prompt for ' + kind);
  assert.doesNotMatch(prompt, /\p{Script=Han}/u);
}
const spec = aiParse({kind: 'spec', feel: ['Calm']}, '{"css":".screen{}","reps":["shelf"],"controls":[]}');
assert.deepEqual(spec.reps, ['shelf']);
console.log('Checked editor, example screens and model request formats.');
