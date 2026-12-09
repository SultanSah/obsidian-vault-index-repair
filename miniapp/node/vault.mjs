// @ts-check
import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { readJsonState, writeFileAtomic, writeJsonState } from './store.mjs';

const ALWAYS_SKIP = ['.git', '.obsidian', 'node_modules'];
const MAX_PARSE_BYTES = 8 * 1024 * 1024;
const MAX_LINKS_PER_FILE = 4000;
const MAX_TABLES_PER_FILE = 1500;
const LONG_TOKEN = 32;
const WATCH_DEBOUNCE_MS = 1200;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export class AppError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const toPosix = (/** @type {string} */ value) => value.split(sep).join('/');
const sha1 = (/** @type {string} */ value) => createHash('sha1').update(value).digest('hex');
const isHiddenPath = (/** @type {string} */ rel) =>
  rel.split('/').some((segment) => segment.startsWith('.') && segment !== '.' && segment !== '..');
const parseAllowed = (/** @type {string} */ rel) =>
  !rel.split('/').some((segment) => ALWAYS_SKIP.includes(segment));
const isSafeBreak = (/** @type {string} */ ch) => /[0-9A-Za-zÀ-ɏ]/.test(ch);

/** @param {string} pattern */
function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/** @param {string} rel @param {string} pattern */
function matchPattern(rel, pattern) {
  const p = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!p) return false;
  if (!p.includes('*')) return rel === p || rel.startsWith(`${p}/`);
  return globToRegExp(p).test(rel);
}

/** @param {string} dir @param {string} target */
function normalizeJoin(dir, target) {
  const parts = [...dir.split('/').filter(Boolean), ...target.split('/')];
  /** @type {string[]} */
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!out.length) return '..';
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join('/');
}

/** @param {string} line */
function isSeparatorRow(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  return /^\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?$/.test(trimmed);
}

/**
 * Split a markdown table row on unescaped pipes, recording pipes that sit inside
 * a `[[wikilink]]` — those are the ones that cut a cell in two.
 * @param {string} line
 */
function splitRow(line) {
  /** @type {string[]} */
  const cells = [];
  /** @type {number[]} */
  const linkPipes = [];
  let current = '';
  let inLink = false;
  let inCode = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (inCode) {
      current += ch;
      continue;
    }
    if (ch === '\\' && line[i + 1] === '|') {
      current += '\\|';
      i += 1;
      continue;
    }
    if (ch === '[' && line[i + 1] === '[') {
      inLink = true;
      current += '[[';
      i += 1;
      continue;
    }
    if (ch === ']' && line[i + 1] === ']' && inLink) {
      inLink = false;
      current += ']]';
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (inLink) linkPipes.push(i);
      cells.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current);
  const trimmed = line.trim();
  if (trimmed.startsWith('|') && cells.length > 1 && cells[0].trim() === '') cells.shift();
  if (trimmed.endsWith('|') && cells.length > 1 && cells[cells.length - 1].trim() === '') cells.pop();
  return { cells, linkPipes };
}

/** @param {string} line @param {number[]} positions */
function escapePipes(line, positions) {
  let out = '';
  let previous = 0;
  for (const position of positions) {
    out += `${line.slice(previous, position)}\\|`;
    previous = position + 1;
  }
  return out + line.slice(previous);
}

/**
 * Identifier-like runs (letters, digits, `_`, `-`, `.`, `/`) cannot wrap, so they
 * push a table wider than the reading column. Punctuation runs such as cost
 * figures are left alone: browsers break them and splitting a number is worse.
 * @param {string} cell
 */
function unbreakableTokens(cell) {
  if (cell.includes('`') || cell.includes('[[') || cell.includes('](')) return [];
  const text = cell.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ').replace(/(^|\s)\/\/\S+/g, ' ');
  const tokens = text.match(/[A-Za-z0-9_\-./]+/g) ?? [];
  return tokens.filter((token) => token.length >= LONG_TOKEN && /[A-Za-z0-9]/.test(token));
}

/** @param {string} token */
function breakToken(token) {
  const middle = Math.floor(token.length / 2);
  for (let distance = 0; distance < token.length; distance += 1) {
    for (const index of distance === 0 ? [middle] : [middle - distance, middle + distance]) {
      if (index <= 0 || index >= token.length) continue;
      if (isSafeBreak(token[index - 1]) && isSafeBreak(token[index])) {
        return `${token.slice(0, index)}<wbr>${token.slice(index)}`;
      }
    }
  }
  return null;
}

/** @template T @param {T[]} items @param {number} size @returns {T[][]} */
function chunk(items, size) {
  /** @type {T[][]} */
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
async function mapLimit(items, limit, worker) {
  const out = new Array(items.length);
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const at = index;
      index += 1;
      out[at] = await worker(items[at]);
    }
  });
  await Promise.all(runners);
  return out;
}

/** @param {string} root */
async function walk(root) {
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const stack = [''];
  while (stack.length) {
    const dir = /** @type {string} */ (stack.pop());
    let entries;
    try {
      entries = await readdir(dir ? join(root, dir) : root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) stack.push(rel);
      else files.push(rel);
    }
  }
  return files;
}

/**
 * @param {string} text
 * @param {number} lineNumber 1-based
 * @returns {{ start: number, end: number }}
 */
function lineRange(text, lineNumber) {
  let start = 0;
  for (let line = 1; line < lineNumber; line += 1) {
    const next = text.indexOf('\n', start);
    if (next === -1) return { start: -1, end: -1 };
    start = next + 1;
  }
  let end = text.indexOf('\n', start);
  if (end === -1) end = text.length;
  if (end > start && text[end - 1] === '\r') end -= 1;
  return { start, end };
}

/**
 * @param {{ dataDir: string, logger: { info: (code: string, fields?: unknown) => void, warn: (code: string, fields?: unknown) => void } }} options
 */
export function createVaultService(options) {
  const { dataDir, logger } = options;
  const files = {
    config: join(dataDir, 'config.json'),
    baseline: join(dataDir, 'baseline.json'),
    changelog: join(dataDir, 'changelog.json'),
    ignored: join(dataDir, 'ignored.json'),
    backups: join(dataDir, 'backups'),
  };

  let config = { vaultPath: '', include: /** @type {string[]} */ ([]), exclude: /** @type {string[]} */ ([]), writeEnabled: true, watchEnabled: true };
  /** @type {{ createdAt: number, updatedAt?: number, files: Record<string, [number, number]> } | null} */
  let baseline = null;
  /** @type {Map<string, any>} */
  let current = new Map();
  /** @type {Set<string>} */
  let allFiles = new Set();
  /** @type {Map<string, string>} */
  let pathIndex = new Map();
  /** @type {Map<string, string[]>} */
  let baseIndex = new Map();
  /** @type {string[]} */
  let lowerRels = [];
  /** @type {Map<string, string[]>} */
  const suffixCache = new Map();
  /** @type {any[]} */
  let issues = [];
  /** @type {Map<string, any>} */
  let issuesById = new Map();
  /** @type {any[]} */
  let changelog = [];
  /** @type {Set<string>} */
  let ignored = new Set();
  let version = 1;
  let scanning = false;
  let lastScanAt = 0;
  let lastError = '';
  let catchUpPending = false;
  /** @type {import('node:fs').FSWatcher | null} */
  let watcher = null;
  let watchState = 'off';
  /** @type {Set<string>} */
  let pendingWatch = new Set();
  /** @type {NodeJS.Timeout | null} */
  let watchTimer = null;
  let disposed = false;

  async function init() {
    await mkdir(files.backups, { recursive: true });
    const onCorrupt = (/** @type {string} */ kept) => {
      lastError = `状态文件损坏，已保留为 ${basename(kept)}`;
      logger.warn('miniapp.state.corrupt', { file: basename(kept) });
    };
    const stored = await readJsonState(files.config, {}, { onCorrupt });
    config = {
      vaultPath: typeof stored.vaultPath === 'string' ? stored.vaultPath : '',
      include: Array.isArray(stored.include) ? stored.include : [],
      exclude: Array.isArray(stored.exclude) ? stored.exclude : [],
      writeEnabled: stored.writeEnabled !== false,
      watchEnabled: stored.watchEnabled !== false,
    };
    baseline = await readJsonState(files.baseline, null, { onCorrupt });
    const storedChangelog = await readJsonState(files.changelog, [], { onCorrupt });
    changelog = Array.isArray(storedChangelog) ? storedChangelog : [];
    const storedIgnored = await readJsonState(files.ignored, [], { onCorrupt });
    ignored = new Set(Array.isArray(storedIgnored) ? storedIgnored : []);
    catchUpPending = Boolean(config.vaultPath);
  }

  /** @param {string} rel */
  function inScope(rel) {
    if (config.include.length && !config.include.some((pattern) => matchPattern(rel, pattern))) return false;
    return !config.exclude.some((pattern) => matchPattern(rel, pattern));
  }

  /** @param {string[]} rels */
  function buildResolution(rels) {
    pathIndex = new Map();
    baseIndex = new Map();
    lowerRels = [];
    suffixCache.clear();
    for (const rel of rels) {
      const lower = rel.toLowerCase();
      lowerRels.push(lower);
      pathIndex.set(lower, rel);
      const base = lower.slice(lower.lastIndexOf('/') + 1);
      const push = (/** @type {string} */ key) => {
        const list = baseIndex.get(key);
        if (list) list.push(rel);
        else baseIndex.set(key, [rel]);
      };
      if (base.endsWith('.md')) {
        pathIndex.set(lower.slice(0, -3), rel);
        push(base.slice(0, -3));
      }
      push(base);
    }
  }

  /** @param {string} lower */
  function suffixMatches(lower) {
    const cached = suffixCache.get(lower);
    if (cached) return cached;
    /** @type {string[]} */
    const found = [];
    const needle = `/${lower}`;
    for (const candidate of lowerRels) {
      if (candidate.endsWith(needle) || candidate.endsWith(`${needle}.md`)) {
        found.push(/** @type {string} */ (pathIndex.get(candidate)));
      }
    }
    suffixCache.set(lower, found);
    return found;
  }

  /** @param {string} fromRel @param {{ kind: string, target: string }} link */
  function resolveLink(fromRel, link) {
    let target = link.target.trim();
    if (!target || target.startsWith('#') || target.startsWith('^')) return { status: 'ok' };
    const cut = target.search(/[#^]/);
    if (cut > 0) target = target.slice(0, cut);
    target = target.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
    if (!target) return { status: 'ok' };
    let candidate = target;
    if (link.kind === 'md') {
      const dir = fromRel.includes('/') ? fromRel.slice(0, fromRel.lastIndexOf('/')) : '';
      candidate = normalizeJoin(dir, target);
      if (candidate.startsWith('..')) return { status: 'missing' };
    }
    const lower = candidate.toLowerCase();
    const direct = pathIndex.get(lower) ?? pathIndex.get(`${lower}.md`);
    const matches = direct ? [direct] : lower.includes('/') ? suffixMatches(lower) : (baseIndex.get(lower) ?? baseIndex.get(`${lower}.md`) ?? []);
    if (!matches.length) return { status: 'missing' };
    const visible = matches.filter((match) => !isHiddenPath(match));
    if (visible.length) return { status: 'ok', target: visible[0] };
    return { status: 'dotdir', target: matches[0] };
  }

  /** @param {any} entry @param {string} text */
  function parseInto(entry, text) {
    const lines = text.split(/\r?\n/);
    let frontmatter = lines.length > 0 && lines[0].trim() === '---';
    let fence = '';
    let title = '';
    /** @type {any[]} */
    const links = [];
    /** @type {any[]} */
    const tables = [];
    /** @type {any[]} */
    const lineFixes = [];
    /** @type {any[]} */
    const columnIssues = [];
    /** @type {number[]} */
    const encodingLines = [];
    /** @type {any | null} */
    let table = null;

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const trimmed = line.trim();
      const lineNumber = index + 1;
      if (frontmatter) {
        if (trimmed === '---') frontmatter = false;
        continue;
      }
      const fenceMatch = trimmed.match(/^(```+|~~~+)/);
      if (fenceMatch) {
        if (!fence) fence = fenceMatch[1][0];
        else if (fenceMatch[1][0] === fence) fence = '';
        table = null;
        continue;
      }
      if (fence) continue;

      if (!title) {
        const heading = trimmed.match(/^#{1,6}\s+(.+)$/);
        if (heading) title = heading[1].trim();
      }
      if (/\?{3,}/.test(line)) encodingLines.push(lineNumber);

      if (links.length < MAX_LINKS_PER_FILE) {
        const codeSpans = [...line.matchAll(/`[^`\n]*`/g)].map((match) => [match.index ?? 0, (match.index ?? 0) + match[0].length]);
        const inCodeSpan = (/** @type {number} */ at) => codeSpans.some(([from, to]) => at >= from && at < to);
        for (const match of line.matchAll(/!?\[\[[^\]\n]+\]\]/g)) {
          if (inCodeSpan(match.index ?? 0)) continue;
          const raw = match[0];
          const inner = raw.replace(/^!?\[\[|\]\]$/g, '');
          const pipe = inner.indexOf('|');
          // Inside a table cell the alias pipe is written `\|`; Obsidian still reads it as the separator.
          let target = (pipe === -1 ? inner : inner.slice(0, pipe)).trim();
          if (target.endsWith('\\')) target = target.slice(0, -1).trim();
          const alias = pipe === -1 ? '' : inner.slice(pipe + 1).trim();
          links.push({ line: lineNumber, kind: 'wiki', raw, target, alias, lineText: line });
        }
        for (const match of line.matchAll(/(?<!!)\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
          if (inCodeSpan(match.index ?? 0)) continue;
          const href = match[1].trim();
          if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('#')) continue;
          links.push({ line: lineNumber, kind: 'md', raw: match[0], target: href, alias: '', lineText: line });
        }
      }

      const startsTable = trimmed.startsWith('|') && index + 1 < lines.length && isSeparatorRow(lines[index + 1]);
      if (!table && startsTable && tables.length < MAX_TABLES_PER_FILE) {
        const header = splitRow(trimmed);
        table = { line: lineNumber, endLine: lineNumber + 2, cols: header.cells.length, rows: 0, headers: header.cells.map((cell) => cell.trim()) };
        tables.push(table);
        if (header.linkPipes.length) {
          lineFixes.push({
            line: lineNumber,
            type: 'table-pipe',
            before: line,
            after: escapePipes(line, header.linkPipes),
            message: '表头单元格内的 wikilink 别名管道未转义，会把单元格切碎',
          });
        }
        index += 1;
        continue;
      }
      if (table && trimmed.startsWith('|')) {
        const row = splitRow(trimmed);
        table.rows += 1;
        table.endLine = lineNumber + 1;
        if (row.cells.length !== table.cols) {
          columnIssues.push({ line: lineNumber, expected: table.cols, actual: row.cells.length });
        }
        if (row.linkPipes.length) {
          lineFixes.push({
            line: lineNumber,
            type: 'table-pipe',
            before: line,
            after: escapePipes(line, row.linkPipes),
            message: '表格单元格内的 wikilink 别名管道未转义，会把单元格切碎',
          });
        }
        let after = line;
        let longest = 0;
        for (const cell of row.cells) {
          for (const token of unbreakableTokens(cell)) {
            longest = Math.max(longest, token.length);
            const broken = breakToken(token);
            if (broken) after = after.replace(token, broken);
          }
        }
        if (after !== line) {
          lineFixes.push({
            line: lineNumber,
            type: 'table-overflow',
            before: line,
            after,
            message: `表格单元格含 ${longest} 字符的不可断行标识符，可能横向溢出`,
          });
        }
        continue;
      }
      table = null;
    }

    entry.title = title || basename(entry.path).replace(/\.md$/i, '');
    entry.links = links;
    entry.tables = tables;
    entry.lineFixes = lineFixes;
    entry.columnIssues = columnIssues;
    entry.encodingLines = encodingLines;
    entry.truncated = entry.truncated || links.length >= MAX_LINKS_PER_FILE || tables.length >= MAX_TABLES_PER_FILE;
  }

  /** @param {string} root @param {string} rel */
  async function loadEntry(root, rel) {
    const absolute = join(root, ...rel.split('/'));
    let stats;
    try {
      stats = await stat(absolute);
    } catch {
      return null;
    }
    if (!stats.isFile()) return null;
    /** @type {any} */
    const entry = {
      path: rel,
      size: stats.size,
      mtimeMs: Math.round(stats.mtimeMs),
      title: '',
      hidden: isHiddenPath(rel),
      truncated: false,
      links: [],
      tables: [],
      lineFixes: [],
      columnIssues: [],
      encodingLines: [],
    };
    if (stats.size > MAX_PARSE_BYTES) {
      entry.truncated = true;
      entry.title = basename(rel).replace(/\.md$/i, '');
      return entry;
    }
    try {
      parseInto(entry, await readFile(absolute, 'utf8'));
    } catch {
      entry.title = basename(rel).replace(/\.md$/i, '');
    }
    return entry;
  }

  function recomputeIssues() {
    /** @type {any[]} */
    const list = [];
    for (const entry of current.values()) {
      for (const link of entry.links) {
        const resolved = resolveLink(entry.path, link);
        if (resolved.status === 'ok') continue;
        /** @type {any} */
        const issue = {
          type: 'broken-link',
          file: entry.path,
          line: link.line,
          target: link.target,
          reason: resolved.status,
          fixable: false,
          message:
            resolved.status === 'dotdir'
              ? `目标位于点开头目录，Obsidian 无法解析：${link.target}`
              : `链接目标不存在：${link.target}`,
        };
        if (resolved.status === 'dotdir' && link.kind === 'wiki') {
          const replacement = link.alias || link.target;
          issue.fixable = true;
          issue.before = link.lineText;
          issue.after = link.lineText.replace(link.raw, replacement);
          issue.fixNote = `改为路径文本「${replacement}」`;
        }
        list.push(issue);
      }
      for (const fix of entry.lineFixes) {
        list.push({
          type: fix.type,
          file: entry.path,
          line: fix.line,
          fixable: true,
          message: fix.message,
          before: fix.before,
          after: fix.after,
          fixNote: fix.type === 'table-pipe' ? '把别名管道转义为 \\|' : '在长标识符中插入 <wbr> 断点',
        });
      }
      for (const column of entry.columnIssues) {
        list.push({
          type: 'table-columns',
          file: entry.path,
          line: column.line,
          fixable: false,
          message: `该行有 ${column.actual} 列，表头为 ${column.expected} 列`,
        });
      }
      for (const line of entry.encodingLines) {
        list.push({
          type: 'encoding',
          file: entry.path,
          line,
          fixable: false,
          message: '该行出现连续 ?，疑似编码损坏',
        });
      }
    }
    issuesById = new Map();
    for (const issue of list) {
      issue.id = sha1(`${issue.type}|${issue.file}|${issue.line}|${issue.before ?? issue.target ?? issue.message}`).slice(0, 16);
      issue.ignored = ignored.has(issue.id);
      issuesById.set(issue.id, issue);
    }
    issues = list;
  }

  function snapshotFiles() {
    /** @type {Record<string, [number, number]>} */
    const out = {};
    for (const entry of current.values()) out[entry.path] = [entry.size, entry.mtimeMs];
    return out;
  }

  function diffAgainstBaseline() {
    const base = baseline?.files ?? {};
    /** @type {any[]} */
    const added = [];
    /** @type {any[]} */
    const modified = [];
    /** @type {any[]} */
    const deleted = [];
    for (const entry of current.values()) {
      const before = base[entry.path];
      const item = { path: entry.path, title: entry.title, size: entry.size, mtimeMs: entry.mtimeMs };
      if (!before) added.push(item);
      else if (before[0] !== entry.size || before[1] !== entry.mtimeMs) modified.push(item);
    }
    for (const path of Object.keys(base)) {
      if (current.has(path)) continue;
      deleted.push({ path, title: basename(path).replace(/\.md$/i, ''), size: base[path][0], mtimeMs: base[path][1] });
    }
    return { added, modified, deleted };
  }

  function counts() {
    let tables = 0;
    let links = 0;
    for (const entry of current.values()) {
      tables += entry.tables.length;
      links += entry.links.length;
    }
    let brokenLinks = 0;
    let anomalies = 0;
    let pendingFixes = 0;
    let ignoredCount = 0;
    for (const issue of issues) {
      if (issue.type === 'broken-link') brokenLinks += 1;
      else anomalies += 1;
      if (issue.ignored) ignoredCount += 1;
      else if (issue.fixable) pendingFixes += 1;
    }
    const changes = diffAgainstBaseline();
    return {
      files: current.size,
      tables,
      links,
      brokenLinks,
      anomalies,
      pendingFixes,
      ignored: ignoredCount,
      changes: { added: changes.added.length, modified: changes.modified.length, deleted: changes.deleted.length },
      changelog: changelog.length,
    };
  }

  function state() {
    return {
      version,
      config,
      status: { scanning, watch: watchState, lastScanAt, lastError, catchUpPending },
      counts: counts(),
      baselineAt: baseline?.updatedAt ?? baseline?.createdAt ?? 0,
    };
  }

  /** @param {string} root @param {string} rel */
  function safeJoin(root, rel) {
    const absolute = resolve(root, ...rel.split('/'));
    if (absolute !== root && !absolute.startsWith(root + sep)) {
      throw new AppError(400, 'path_outside_vault', '路径超出库范围');
    }
    return absolute;
  }

  function stopWatch() {
    if (watchTimer) clearTimeout(watchTimer);
    watchTimer = null;
    pendingWatch = new Set();
    if (watcher) {
      watcher.close();
      watcher = null;
    }
    watchState = 'off';
  }

  function startWatch() {
    if (watcher || !config.vaultPath || !config.watchEnabled || disposed) return;
    try {
      watcher = watch(resolve(config.vaultPath), { recursive: true }, (_event, filename) => {
        pendingWatch.add(filename ? toPosix(String(filename)) : '*');
        scheduleWatchFlush();
      });
      watcher.on('error', () => {
        lastError = '文件监听不可用，请手动重新扫描';
        stopWatch();
        watchState = 'error';
        version += 1;
      });
      watchState = 'on';
    } catch {
      watchState = 'unsupported';
    }
  }

  function scheduleWatchFlush() {
    if (watchTimer) clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      watchTimer = null;
      void applyWatchChanges();
    }, WATCH_DEBOUNCE_MS);
  }

  async function applyWatchChanges() {
    if (disposed) return;
    if (scanning) {
      scheduleWatchFlush();
      return;
    }
    const changed = pendingWatch;
    pendingWatch = new Set();
    if (!changed.size) return;
    const root = resolve(config.vaultPath);
    if (changed.has('*')) {
      await scan('watch').catch(() => undefined);
      return;
    }
    let resolutionDirty = false;
    for (const rel of changed) {
      const absolute = join(root, ...rel.split('/'));
      let stats = null;
      try {
        stats = await stat(absolute);
      } catch {
        stats = null;
      }
      if (!stats || !stats.isFile()) {
        current.delete(rel);
        if (allFiles.delete(rel)) resolutionDirty = true;
        continue;
      }
      if (!allFiles.has(rel)) {
        allFiles.add(rel);
        resolutionDirty = true;
      }
      if (!rel.toLowerCase().endsWith('.md') || !parseAllowed(rel) || !inScope(rel)) continue;
      const previous = current.get(rel);
      if (previous && previous.size === stats.size && previous.mtimeMs === Math.round(stats.mtimeMs)) continue;
      const entry = await loadEntry(root, rel);
      if (entry) current.set(rel, entry);
    }
    if (resolutionDirty) buildResolution([...allFiles]);
    recomputeIssues();
    version += 1;
  }

  /** @param {string} [reason] */
  async function scan(reason = 'manual') {
    if (scanning) throw new AppError(409, 'busy', '正在扫描，请稍候');
    if (!config.vaultPath) throw new AppError(400, 'no_vault', '请先设置库路径');
    scanning = true;
    version += 1;
    const startedAt = Date.now();
    try {
      const root = resolve(config.vaultPath);
      const rels = await walk(root);
      allFiles = new Set(rels);
      buildResolution(rels);
      const targets = rels.filter((rel) => rel.toLowerCase().endsWith('.md') && parseAllowed(rel) && inScope(rel));
      /** @type {Map<string, any>} */
      const next = new Map();
      for (const batch of chunk(targets, 200)) {
        const entries = await mapLimit(batch, 16, (rel) => loadEntry(root, rel));
        for (const entry of entries) if (entry) next.set(entry.path, entry);
        if (disposed) return null;
        await new Promise((done) => setImmediate(done));
      }
      current = next;
      if (!baseline) {
        baseline = { createdAt: Date.now(), files: snapshotFiles() };
        await writeJsonState(files.baseline, baseline);
      }
      recomputeIssues();
      lastScanAt = Date.now();
      lastError = '';
      catchUpPending = false;
      logger.info('miniapp.scan.done', { reason, files: current.size, ms: Date.now() - startedAt });
      if (config.watchEnabled) startWatch();
      return { files: current.size, ms: Date.now() - startedAt, counts: counts() };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      scanning = false;
      version += 1;
      if (pendingWatch.size) scheduleWatchFlush();
    }
  }

  /** @param {Record<string, unknown>} patch */
  async function setConfig(patch) {
    const next = { ...config };
    if (typeof patch.vaultPath === 'string') next.vaultPath = patch.vaultPath.trim();
    if (patch.include !== undefined) next.include = toList(patch.include);
    if (patch.exclude !== undefined) next.exclude = toList(patch.exclude);
    if (typeof patch.writeEnabled === 'boolean') next.writeEnabled = patch.writeEnabled;
    if (typeof patch.watchEnabled === 'boolean') next.watchEnabled = patch.watchEnabled;
    if (!next.vaultPath) throw new AppError(400, 'invalid_vault', '库路径不能为空');
    let stats;
    try {
      stats = await stat(next.vaultPath);
    } catch {
      throw new AppError(400, 'vault_missing', '库路径不存在或不可访问');
    }
    if (!stats.isDirectory()) throw new AppError(400, 'vault_missing', '库路径不是文件夹');
    const vaultChanged = !config.vaultPath || resolve(next.vaultPath) !== resolve(config.vaultPath);
    config = next;
    await writeJsonState(files.config, config);
    if (vaultChanged) {
      stopWatch();
      current = new Map();
      allFiles = new Set();
      buildResolution([]);
      issues = [];
      issuesById = new Map();
      if (baseline) {
        await rename(files.baseline, `${files.baseline}.old-${Date.now()}`).catch(() => undefined);
        baseline = null;
      }
      catchUpPending = true;
    } else if (!config.watchEnabled) {
      stopWatch();
    }
    version += 1;
    return state();
  }

  /** @param {unknown} value */
  function toList(value) {
    const raw = Array.isArray(value) ? value : String(value ?? '').split(/[,\n]/);
    return raw.map((item) => String(item).trim()).filter(Boolean);
  }

  /** @param {{ q?: string, offset?: number, limit?: number, sort?: string }} query */
  function listFiles(query) {
    const q = (query.q ?? '').trim().toLowerCase();
    const sort = query.sort === 'mtime' ? 'mtime' : query.sort === 'size' ? 'size' : 'path';
    const perFile = new Map();
    for (const issue of issues) {
      if (issue.ignored) continue;
      perFile.set(issue.file, (perFile.get(issue.file) ?? 0) + 1);
    }
    let items = [...current.values()].filter(
      (entry) => !q || entry.path.toLowerCase().includes(q) || entry.title.toLowerCase().includes(q),
    );
    items.sort((a, b) =>
      sort === 'mtime' ? b.mtimeMs - a.mtimeMs : sort === 'size' ? b.size - a.size : a.path.localeCompare(b.path, 'zh-Hans'),
    );
    const total = items.length;
    const offset = Math.max(0, Number(query.offset) || 0);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
    items = items.slice(offset, offset + limit);
    return {
      total,
      items: items.map((entry) => ({
        path: entry.path,
        title: entry.title,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        links: entry.links.length,
        tables: entry.tables.length,
        issues: perFile.get(entry.path) ?? 0,
        hidden: entry.hidden,
        truncated: entry.truncated,
      })),
    };
  }

  /** @param {{ q?: string, offset?: number, limit?: number, onlyIssues?: string }} query */
  function listTables(query) {
    const q = (query.q ?? '').trim().toLowerCase();
    const onlyIssues = query.onlyIssues === '1';
    const issueLines = new Map();
    for (const issue of issues) {
      if (issue.ignored) continue;
      const key = issue.file;
      const lines = issueLines.get(key);
      if (lines) lines.push(issue.line);
      else issueLines.set(key, [issue.line]);
    }
    /** @type {any[]} */
    const items = [];
    for (const entry of current.values()) {
      const lines = issueLines.get(entry.path) ?? [];
      for (const table of entry.tables) {
        const issueCount = lines.filter((line) => line >= table.line && line < table.endLine).length;
        if (onlyIssues && !issueCount) continue;
        if (q && !entry.path.toLowerCase().includes(q) && !table.headers.join(' ').toLowerCase().includes(q)) continue;
        items.push({
          path: entry.path,
          line: table.line,
          cols: table.cols,
          rows: table.rows,
          headers: table.headers,
          issues: issueCount,
        });
      }
    }
    items.sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans') || a.line - b.line);
    const total = items.length;
    const offset = Math.max(0, Number(query.offset) || 0);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
    return { total, items: items.slice(offset, offset + limit) };
  }

  /** @param {{ q?: string, type?: string, status?: string, offset?: number, limit?: number }} query */
  function listIssues(query) {
    const q = (query.q ?? '').trim().toLowerCase();
    const type = query.type && query.type !== 'all' ? query.type : '';
    const status = query.status ?? 'open';
    let items = issues.filter((issue) => {
      if (type && issue.type !== type) return false;
      if (status === 'open' && issue.ignored) return false;
      if (status === 'fixable' && (issue.ignored || !issue.fixable)) return false;
      if (status === 'ignored' && !issue.ignored) return false;
      if (q && !issue.file.toLowerCase().includes(q) && !issue.message.toLowerCase().includes(q)) return false;
      return true;
    });
    items.sort((a, b) => a.file.localeCompare(b.file, 'zh-Hans') || a.line - b.line);
    const total = items.length;
    const offset = Math.max(0, Number(query.offset) || 0);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
    return { total, items: items.slice(offset, offset + limit).map((issue) => ({ ...issue })) };
  }

  async function acknowledgeChanges() {
    baseline = { createdAt: baseline?.createdAt ?? Date.now(), updatedAt: Date.now(), files: snapshotFiles() };
    await writeJsonState(files.baseline, baseline);
    version += 1;
    return state();
  }

  /** @param {string} id */
  async function applyIssue(id) {
    if (!config.writeEnabled) throw new AppError(403, 'write_disabled', '写回已关闭，请在设置中开启后再批准');
    const issue = issuesById.get(id);
    if (!issue) throw new AppError(404, 'issue_not_found', '该问题已不存在，请刷新');
    if (!issue.fixable || typeof issue.before !== 'string' || typeof issue.after !== 'string') {
      throw new AppError(400, 'not_fixable', '该问题不在允许修复范围内');
    }
    const root = resolve(config.vaultPath);
    const absolute = safeJoin(root, issue.file);
    const original = await readFile(absolute);
    const hasBom = original.subarray(0, 3).equals(BOM);
    const text = (hasBom ? original.subarray(3) : original).toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(hasBom ? original.subarray(3) : original)) {
      throw new AppError(409, 'encoding_unsupported', '文件不是 UTF-8 编码，已放弃写入');
    }
    const range = lineRange(text, issue.line);
    if (range.start === -1 || text.slice(range.start, range.end) !== issue.before) {
      throw new AppError(409, 'stale', '文件在批准期间已变化，请刷新后重新确认');
    }
    const next = `${text.slice(0, range.start)}${issue.after}${text.slice(range.end)}`;
    const backupName = `${Date.now()}-${issue.file.replace(/[\\/:*?"<>|]/g, '_')}`;
    await writeFile(join(files.backups, backupName), original);
    await writeFileAtomic(absolute, hasBom ? Buffer.concat([BOM, Buffer.from(next, 'utf8')]) : Buffer.from(next, 'utf8'));
    const entry = {
      id: issue.id,
      appliedAt: Date.now(),
      file: issue.file,
      line: issue.line,
      type: issue.type,
      message: issue.message,
      fixNote: issue.fixNote ?? '',
      before: issue.before,
      after: issue.after,
      sha1Before: sha1(original.toString('base64')),
      sha1After: sha1(next),
      backup: backupName,
    };
    changelog = [entry, ...changelog].slice(0, 500);
    await writeJsonState(files.changelog, changelog);
    const refreshed = await loadEntry(root, issue.file);
    if (refreshed) current.set(issue.file, refreshed);
    recomputeIssues();
    version += 1;
    logger.info('miniapp.fix.applied', { type: issue.type, file: issue.file });
    return entry;
  }

  /** @param {string} id */
  async function ignoreIssue(id) {
    const issue = issuesById.get(id);
    if (!issue) throw new AppError(404, 'issue_not_found', '该问题已不存在，请刷新');
    ignored.add(id);
    await writeJsonState(files.ignored, [...ignored]);
    recomputeIssues();
    version += 1;
    return { id };
  }

  async function resetRecords() {
    changelog = [];
    ignored = new Set();
    baseline = null;
    await writeJsonState(files.changelog, []);
    await writeJsonState(files.ignored, []);
    await rm(files.baseline, { force: true });
    recomputeIssues();
    version += 1;
    return state();
  }

  async function dispose() {
    disposed = true;
    stopWatch();
  }

  return {
    init,
    state,
    setConfig,
    scan,
    listFiles,
    listTables,
    listIssues,
    changes: () => diffAgainstBaseline(),
    changelog: () => changelog,
    acknowledgeChanges,
    applyIssue,
    ignoreIssue,
    resetRecords,
    dispose,
  };
}
