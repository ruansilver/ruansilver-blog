import { load, dump } from './js-yaml.js';

export function postIdFromPath(path) {
  return path
    .replace(/^src\/content\/posts\//, '')
    .replace(/\.(?:md|mdoc)$/i, '');
}

// Match the YAML boundary consumed by Markdoc. Never trim an indented block delimiter.
function readHeader(source) {
  const match = /^(\uFEFF?---[ \t]*)(\r?\n)([\s\S]*?)(\n(?:---|\+\+\+))/.exec(source);
  if (!match || match[4] !== '\n---') throw new Error('无法识别文章头部');
  const start = match[1].length;
  const raw = source.slice(start, match[0].length - 3);
  const fields = load(raw);
  if (!fields || Object.getPrototypeOf(fields) !== Object.prototype ||
      (fields.parent != null && typeof fields.parent !== 'string') ||
      (fields.order != null && (!['string', 'number'].includes(typeof fields.order) || !Number.isFinite(Number(fields.order))))) {
    throw new Error('文章头部或层级字段格式错误');
  }
  return { fields, raw, start, newline: match[2] };
}

export function parsePostSource(source, path) {
  const { fields } = readHeader(source);
  return {
    id: postIdFromPath(path),
    path,
    title: fields.title || postIdFromPath(path),
    category: fields.category || '',
    tags: Array.isArray(fields.tags) ? fields.tags : [],
    parentId: fields.parent || null,
    order: Number(fields.order || 0),
    date: fields.date ? new Date(fields.date).valueOf() || 0 : 0,
    draft: fields.draft === true,
    source,
  };
}

function compare(a, b) {
  return a.order - b.order || a.date - b.date || a.id.localeCompare(b.id);
}

export function buildTree(entries) {
  const byId = new Map(entries.map((entry) => [entry.id, { ...entry }]));
  const parentOf = new Map();
  const errors = byId.size === entries.length ? [] : ['文章标识重复'];

  for (const entry of byId.values()) {
    let parentId = entry.parentId || null;
    if (parentId && !byId.has(parentId)) {
      errors.push(`「${entry.title}」的上级「${parentId}」不存在，已暂列顶层`);
      parentId = null;
    }
    if (parentId === entry.id) {
      errors.push(`「${entry.title}」不能把自己设为上级，已暂列顶层`);
      parentId = null;
    }
    parentOf.set(entry.id, parentId);
  }

  for (const entry of byId.values()) {
    const seen = new Set([entry.id]);
    let current = parentOf.get(entry.id);
    while (current) {
      if (seen.has(current)) {
        errors.push(`检测到父子环：${[...seen, current].join(' → ')}`);
        parentOf.set(entry.id, null);
        break;
      }
      seen.add(current);
      current = parentOf.get(current) || null;
    }
  }

  const children = new Map();
  for (const entry of byId.values()) {
    const parentId = parentOf.get(entry.id) || null;
    entry.parentId = parentId;
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(entry);
  }
  for (const group of children.values()) group.sort(compare);

  const descendants = (id) => {
    const result = [];
    const visit = (parentId) => {
      for (const entry of children.get(parentId) || []) {
        result.push(entry);
        visit(entry.id);
      }
    };
    visit(id);
    return result;
  };

  return {
    entries: [...byId.values()],
    byId,
    children,
    roots: children.get(null) || [],
    errors,
    descendants,
  };
}

export function planMove(entries, sourceId, targetId, position) {
  const tree = buildTree(entries);
  if (tree.errors.length) return { error: '请先修正内容树的层级或重复标识' };
  if (!['inside', 'before', 'after'].includes(position)) return { error: '移动位置无效' };
  const source = tree.byId.get(sourceId);
  const target = tree.byId.get(targetId);
  if (!source || !target || source === target) return { error: '移动目标无效' };

  const newParentId = position === 'inside' ? target.id : target.parentId || null;
  let current = newParentId;
  while (current) {
    if (current === source.id) return { error: '不能把文档放到自己或自己的子文档下面' };
    current = tree.byId.get(current)?.parentId || null;
  }

  const parentGroups = new Map();
  const oldParentId = source.parentId || null;
  for (const parentId of new Set([oldParentId, newParentId])) {
    parentGroups.set(parentId, (tree.children.get(parentId) || []).filter((entry) => entry.id !== source.id));
  }
  const destination = parentGroups.get(newParentId);
  if (position === 'inside') destination.push(source);
  else {
    const targetIndex = destination.findIndex((entry) => entry.id === target.id);
    if (targetIndex < 0) return { error: '同级目标无效' };
    destination.splice(position === 'before' ? targetIndex : targetIndex + 1, 0, source);
  }

  if (oldParentId === newParentId && destination.every((entry, i) => entry === tree.children.get(oldParentId)[i])) {
    return { error: '位置没有变化' };
  }

  const updates = [];
  for (const [parentId, group] of parentGroups) {
    group.forEach((entry, order) => {
      if ((entry.parentId || null) !== parentId || entry.order !== order) {
        updates.push({ id: entry.id, path: entry.path, parentId, order });
      }
    });
  }
  if (!updates.length) return { error: '位置没有变化' };

  const label = position === 'inside' ? '放入「' + target.title + '」下'
    : '移动到「' + target.title + '」' + (position === 'before' ? '之前' : '之后');
  const summary = '将「' + source.title + '」' + label;
  return { updates, summary, tree };
}

// Only patch unambiguous top-level scalars. Leave comments, block contents and body bytes alone.
export function updateFrontmatter(source, parentId, order) {
  const { fields, start, raw, newline } = readHeader(source);
  if ((parentId !== null && (typeof parentId !== 'string' || !parentId)) || !Number.isSafeInteger(order)) {
    throw new Error('无效的父节点或排序');
  }
  let header = raw;
  for (const [key, value] of [['parent', JSON.stringify(parentId)], ['order', String(order)]]) {
    if (!Object.hasOwn(fields, key)) {
      header += key + ': ' + value + newline;
      continue;
    }
    const pattern = new RegExp("^(" + key + "|\"" + key + "\"|'" + key + "')([ \\t]*:)([^\\r\\n]*)", 'gm');
    const hits = [...header.matchAll(pattern)];
    if (hits.length !== 1) throw new Error('无法安全定位顶层 ' + key);
    const [line, name, colon, tail] = hits[0];
    const scalar = tail.match(/^[ \t]*("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^"'|>&*!#\s][^#]*?)?([ \t]*(?:#.*)?)$/);
    if (!scalar) throw new Error('请先将 ' + key + ' 改为单行值');
    const suffix = scalar[2].startsWith('#') ? ' ' + scalar[2] : scalar[2];
    const offset = hits[0].index;
    header = header.slice(0, offset) + name + colon + ' ' + value + suffix + header.slice(offset + line.length);
  }
  const output = source.slice(0, start) + header + source.slice(start + raw.length);
  const next = readHeader(output).fields;
  const unrelated = ({ parent, order, ...rest }) => dump(rest, { sortKeys: true });
  if (next.parent !== parentId || next.order !== order || unrelated(fields) !== unrelated(next)) {
    throw new Error('移动会影响其他文章字段，已停止保存');
  }
  return output;
}
