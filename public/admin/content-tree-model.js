export function unquote(value) {
  const text = String(value ?? '').trim();
  if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) {
    return text.slice(1, -1);
  }
  return text;
}

export function postIdFromPath(path) {
  return path
    .replace(/^src\/content\/posts\//, '')
    .replace(/\.(?:md|mdoc)$/i, '');
}

export function parsePostSource(source, path) {
  const lines = String(source).split(/\r?\n/);
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  const fields = {};
  const tags = [];
  let activeList = null;
  if (lines[0]?.trim() === '---' && end >= 0) {
    for (const line of lines.slice(1, end)) {
      const match = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
      if (match) {
        fields[match[1]] = unquote(match[2]);
        activeList = match[1] === 'tags' ? 'tags' : null;
        continue;
      }
      const tag = line.match(/^\s+-\s+(.+)$/);
      if (activeList === 'tags' && tag) tags.push(unquote(tag[1]));
    }
  }
  const order = Number(fields.order);
  return {
    id: postIdFromPath(path),
    path,
    title: fields.title || postIdFromPath(path),
    category: fields.category || '',
    tags,
    parentId: fields.parent && fields.parent !== 'null' && fields.parent !== '~' ? fields.parent : null,
    order: Number.isFinite(order) ? order : 0,
    date: fields.date ? Date.parse(fields.date) || 0 : 0,
    draft: fields.draft === 'true',
    source,
  };
}

function compare(a, b) {
  return a.order - b.order || a.date - b.date || a.id.localeCompare(b.id);
}

export function buildTree(entries) {
  const byId = new Map(entries.map((entry) => [entry.id, { ...entry }]));
  const parentOf = new Map();
  const errors = [];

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

  const updates = [];
  for (const [parentId, group] of parentGroups) {
    group.forEach((entry, order) => {
      if ((entry.parentId || null) !== parentId || entry.order !== order) {
        updates.push({ id: entry.id, path: entry.path, parentId, order });
      }
    });
  }
  if (!updates.length) return { error: '位置没有变化' };

  const targetLabel = position === 'inside'
    ? `放入「${target.title}」下`
    : `移动到「${newParentId ? tree.byId.get(newParentId)?.title || newParentId : '顶层'}」${position === 'before' ? '之前' : '之后'}`;
  return { updates, summary: `将「${source.title}」${targetLabel}`, tree };
}

export function updateFrontmatter(source, parentId, order) {
  const newline = String(source).includes('\r\n') ? '\r\n' : '\n';
  const lines = String(source).split(/\r?\n/);
  if (lines[0]?.trim() !== '---') throw new Error('内容文件缺少 frontmatter');
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (end < 0) throw new Error('内容文件缺少 frontmatter 结束标记');

  for (const [key, value] of [['parent', parentId || 'null'], ['order', String(order)]]) {
    const field = new RegExp(`^\\s*${key}\\s*:`);
    const index = lines.findIndex((line, lineIndex) => lineIndex > 0 && lineIndex < end && field.test(line));
    if (index >= 0) lines[index] = `${key}: ${value}`;
    else lines.splice(end, 0, `${key}: ${value}`);
  }
  return lines.join(newline);
}
