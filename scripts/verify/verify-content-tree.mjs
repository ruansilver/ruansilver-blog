import assert from 'node:assert/strict';
import {
  buildTree,
  parsePostSource,
  planMove,
  updateFrontmatter,
} from '../../public/admin/content-tree-model.js';

const source = `---
title: 根文档
category: 测试
tags:
  - 层级
date: 2026-08-01
draft: false
---

正文保留。
`;
const parsedRoot = parsePostSource(source, 'src/content/posts/root.mdoc');
const parsedChild = parsePostSource(
  source.replace('title: 根文档', 'title: 子文档').replace('date: 2026-08-01', 'date: 2026-08-02'),
  'src/content/posts/child.mdoc',
);
const parsedLeaf = parsePostSource(
  source.replace('title: 根文档', 'title: 叶子文档').replace('date: 2026-08-01', 'date: 2026-08-03'),
  'src/content/posts/leaf.mdoc',
);
parsedChild.parentId = 'root';
parsedChild.order = 0;
parsedLeaf.parentId = null;
parsedLeaf.order = 0;

assert.equal(parsedRoot.title, '根文档');
assert.deepEqual(parsedRoot.tags, ['层级']);
assert.equal(buildTree([parsedRoot, parsedChild]).children.get('root').length, 1);

const intoChild = planMove([parsedRoot, parsedChild, parsedLeaf], 'leaf', 'root', 'inside');
assert.equal(intoChild.error, undefined);
assert.equal(intoChild.updates.find((item) => item.id === 'leaf').parentId, 'root');
assert.equal(intoChild.updates.find((item) => item.id === 'leaf').order, 1);

const beforeSibling = planMove([parsedRoot, parsedChild, parsedLeaf], 'leaf', 'child', 'before');
assert.equal(beforeSibling.error, undefined);
assert.equal(beforeSibling.updates.find((item) => item.id === 'leaf').order, 0);
assert.equal(beforeSibling.updates.find((item) => item.id === 'child').order, 1);

const intoOwnChild = planMove([parsedRoot, parsedChild, parsedLeaf], 'root', 'child', 'inside');
assert.match(intoOwnChild.error, /自己或自己的子文档/);

const movedSource = updateFrontmatter(source, 'root', 4);
assert.match(movedSource, /^---[\s\S]*parent: "root"/m);
assert.match(movedSource, /^---[\s\S]*order: 4/m);
assert.match(movedSource, /正文保留。/);

console.log('内容树模型验证通过：解析、子级移动、排序、循环拦截和 frontmatter 保留均正常。');
