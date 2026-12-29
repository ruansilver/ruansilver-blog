import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parseFrontmatter } from '@astrojs/markdown-remark';
import { buildTree, parsePostSource, planMove, updateFrontmatter } from '../../public/admin/content-tree-model.js';

const baseline = process.argv.includes('--baseline');
if (!baseline) {
  const license = readFileSync('node_modules/js-yaml/LICENSE', 'utf8');
  const esm = readFileSync('node_modules/js-yaml/dist/js-yaml.mjs', 'utf8').split('//# sourceMappingURL=')[0].trimEnd();
  const vendor = readFileSync('public/admin/js-yaml.js', 'utf8');
  assert.ok(vendor === '/*!\n' + license + '*/\n' + esm + '\n', 'Keep the licensed ESM build aligned with the installed Astro parser');
}
const parse = text => parseFrontmatter(text, { frontmatter: 'empty-with-lines' }).frontmatter;
const root = 'src/content/posts/';
const entries = readdirSync(root, { recursive: true }).filter(name => /\.(mdoc|md)$/i.test(name))
  .map(name => parsePostSource(readFileSync(root + name, 'utf8'), root + name));
const tree = buildTree(entries);
assert.deepEqual(tree.errors, []);
const report = { entries: entries.length, pairs: 0, blocked: 0, plans: 0, files: 0, invalid: {}, controls: {}, labels: {} };
const others = ({ parent, order, ...fields }) => fields;
function verifyOutput(entry, update) {
  const output = updateFrontmatter(entry.source, update.parentId, update.order);
  const fields = parse(output);
  assert.deepEqual(others(fields), others(parse(entry.source)));
  assert.equal(fields.order, update.order);
  assert.equal(output.slice(output.indexOf('\n---')), entry.source.slice(entry.source.indexOf('\n---')));
  if (!baseline) {
    assert.equal(fields.parent, update.parentId);
    const next = parsePostSource(output, entry.path);
    assert.equal(next.id, entry.id);
    assert.equal(next.parentId, update.parentId);
    assert.equal(next.order, update.order);
    return next;
  }
  if (fields.parent !== update.parentId) report.invalid[update.parentId] = (report.invalid[update.parentId] || 0) + 1;
}
for (const source of entries) for (const target of entries) {
  if (source === target) continue;
  report.pairs++;
  const move = planMove(entries, source.id, target.id, 'inside');
  const children = tree.children.get(target.id) || [];
  const blocked = tree.descendants(source.id).includes(tree.byId.get(target.id)) || children.at(-1)?.id === source.id;
  if (!baseline) assert.equal(!!move.error, blocked, source.id + ' → ' + target.id);
  if (move.error) { report.blocked++; continue; }
  report.plans++;
  const next = new Map(tree.byId);
  for (const update of move.updates) {
    report.files++;
    next.set(update.id, verifyOutput(tree.byId.get(update.id), update));
  }
  if (!baseline) {
    const result = buildTree([...next.values()]);
    assert.deepEqual(result.errors, []);
    for (const id of new Set([source.parentId, target.id])) {
      const expected = (tree.children.get(id) || []).map(row => row.id).filter(key => key !== source.id);
      if (id === target.id) expected.push(source.id);
      assert.deepEqual((result.children.get(id) || []).map(row => row.id), expected);
    }
  }
}
const example = '---\ntitle: demo\ndescription: |\n  order: custom\n  more\nparent: root\norder: 2\n---\ntext\n';
for (const id of ['01', 'true', '2026-06-09', 'post', '8-gu']) {
  const fields = parse(updateFrontmatter('---\ntitle: sample\n---\ntext', id, 1));
  report.controls[id] = fields.parent instanceof Date ? 'Date' : typeof fields.parent;
  if (!baseline) assert.equal(fields.parent, id);
}
try {
  const changed = updateFrontmatter(example, 'other', 9);
  assert.deepEqual(parse(changed), { ...parse(example), parent: 'other', order: 9 });
  assert.equal(changed, example.replace('parent: root\norder: 2', 'parent: "other"\norder: 9'));
  report.multiline = 'intact';
} catch (error) {
  if (!baseline) throw error;
  report.multiline = error.reason || error.name;
}
for (const position of ['before', 'after']) {
  const move = planMove(entries, 'nav-fixes', '01', position);
  report.labels[position] = move.summary;
  if (!baseline) {
    assert.ok(move.summary.includes(tree.byId.get('01').title));
    assert.ok(move.summary.includes(tree.byId.get('nav-fixes').title));
    assert.ok(move.summary.includes(position === 'before' ? '之前' : '之后'));
    assert.equal(move.updates.find(item => item.id === 'nav-fixes').order, position === 'before' ? 0 : 1);
  }
}
if (!baseline) {
  for (const id of [null, 'null', '~', 'a: b # c', 'a"b\\c', "a'b", '中文', '001']) {
    for (const nl of ['\n', '\r\n']) for (const trailing of ['', '\n']) for (const key of ['', 'parent: ~\norder: null\n', '"parent": "" # keep\norder: 2\n']) {
      const prefix = '\uFEFF---\ntitle: "A: # test"\ntags: ["x", "y"]\ndescription: |-\n  parent: keep\n  ---\n  order: 33\n';
      const end = '---\n正文\nparent: keep\r\norder: 0' + trailing;
      const convert = s => s.replace(/(?<!\r)\n/g, nl);
      const input = convert(prefix + key + end);
      const output = updateFrontmatter(input, id, 4);
      assert.ok(output.startsWith(convert(prefix)) && output.endsWith(convert(end)));
      if (key.includes('# keep')) assert.match(output, / # keep/);
      assert.deepEqual(parse(output), { ...parse(input), parent: id, order: 4 });
      const parsed = parsePostSource(output, 'test.mdoc');
      assert.equal(parsed.parentId, id);
      assert.deepEqual(parsed.tags, ['x', 'y']);
    }
  }
  for (const bad of ['parent: 01', 'order: 1\norder: 2', 'parent: [bad]', 'order: bad', 'parent: &link root\ntitle: *link', 'parent: |\n  root', 'title: [']) {
    assert.throws(() => updateFrontmatter('---\n' + bad + '\n---\ntext', 'other', 1), bad);
  }
  for (const args of [['01', '01', 'before'], ['01', '8-gu', 'inside'], ['8-gu', '01', 'inside'], ['01', 'missing', 'before'], ['01', '8-gu', 'typo']]) {
    assert.ok(planMove(entries, ...args).error);
  }
}
console.log(JSON.stringify(report));
