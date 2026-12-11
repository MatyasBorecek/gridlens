#!/usr/bin/env node
/**
 * Pre-publication check (design §12): the repository must be safe to make public at any time. Scans the working tree
 * (tracked files and untracked files that are not ignored) and the whole git history of every ref for
 *
 *   - secrets: API keys, tokens, private keys, committed `.env` files and raw data dumps;
 *   - clean-room names: names of the employer's platform and client projects (CLAUDE.md, "Clean-room");
 *   - AI attribution: co-author trailers and "generated with" lines, in files and in commit messages;
 *   - sources: every fact in docs/sources.md has a source link (or is tagged unverified / left out), and every host
 *     the code talks to is listed there.
 *
 * Findings in the working tree fail the check. A history finding cannot be fixed without rewriting history, which
 * this project does not do: it is recorded in scripts/prepublish-known.json once a person has looked at it, and only
 * findings missing from that file fail. Node only, no dependencies, works on Windows.
 *
 * Usage: node scripts/prepublish-check.mjs [--no-history]
 * Exit codes: 0 clean, 1 findings, 2 the check itself could not run.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = 'scripts/prepublish-check.mjs';
const KNOWN_FILE = 'scripts/prepublish-known.json';
const MAX_FILE_BYTES = 5 * 1024 * 1024;

/**
 * Files that state the clean-room rule and therefore have to name what it forbids. Their occurrences are counted, not
 * reported. The check's own sources are allowed too: they hold the patterns.
 */
const RULE_FILES = new Set(['CLAUDE.md', 'PLAN.md', SELF, KNOWN_FILE, 'test/prepublish-check.test.ts']);

/** Names covered by the clean-room rule. Word boundaries keep e.g. "communicorn" out; case is ignored. */
const CLEAN_ROOM = /\b(?:unicorn|uu ?app\w*|uu5\w*|uu ?lib\w*|mimosa\w*|fingrid[ -]?mms|plus4u\w*)\b/i;

/** AI attribution lines. Assembled from parts so this file does not match its own patterns when copied elsewhere. */
const AI = 'cla' + 'ude';
const ATTRIBUTION = [
  new RegExp(`co-authored-by:.*\\b(?:${AI}|anthropic|copilot|chatgpt|openai)\\b`, 'i'),
  new RegExp(`generated (?:with|by) \\[?(?:${AI}|chatgpt|copilot)`, 'i'),
  /noreply@anthropic\.com/i,
];

/** Secret patterns. Each returns the matched secret so it can be masked in the report. */
const SECRETS = [
  { name: 'ENTSO-E security token', re: /securityToken=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i },
  { name: 'API key header', re: /x-api-key['"]?\s*[:=,]\s*['"]([A-Za-z0-9_\-]{20,})['"]/i },
  { name: 'key or token assignment', re: /\b[A-Z][A-Z0-9_]*(?:API_KEY|API_TOKEN|SECRET|PASSWORD)\s*=\s*['"]?([^\s'"#]{8,})/ },
  { name: 'private key', re: /(-----BEGIN [A-Z ]*PRIVATE KEY-----)/ },
  { name: 'GitHub token', re: /\b(gh[pousr]_[A-Za-z0-9]{36,})\b/ },
  { name: 'npm token', re: /\b(npm_[A-Za-z0-9]{36})\b/ },
  { name: 'AWS access key', re: /\b(AKIA[0-9A-Z]{16})\b/ },
  { name: 'Anthropic or OpenAI key', re: /\b(sk-(?:ant-)?[A-Za-z0-9_\-]{32,})\b/ },
  { name: 'npm registry auth', re: /(_auth(?:Token)?\s*=\s*\S{8,})/ },
];

/** Values that are clearly placeholders, not secrets. */
const PLACEHOLDER = /^(?:x+|\*+|\.{3}|<[^>]*>|\$\{?[A-Za-z_]+\}?|your[-_]?\w*|changeme|example\w*|test[-_]?\w*|fake\w*|dummy\w*|secret[-_]?token)$/i;

/** Paths that must never be committed: environment files with real values and downloaded raw dumps. */
function forbiddenPath(path) {
  const base = path.split('/').pop() ?? path;
  if (/^\.env(?:\..+)?$/.test(base) && base !== '.env.example') return 'environment file (secrets live only in .env, which is gitignored)';
  if (/\.(?:duckdb|duckdb\.wal|parquet)$/i.test(base)) return 'database or raw data dump';
  if (/^data\//.test(path)) return 'file in data/ (downloaded data stays local)';
  return null;
}

/**
 * Scans one line of text. `path` decides the allowances: rule files may name the clean-room terms, the check's own
 * files may hold the patterns. Returns findings without location.
 */
export function scanLine(path, line) {
  const out = [];
  const own = path === SELF || path === 'test/prepublish-check.test.ts';
  for (const { name, re } of SECRETS) {
    const m = re.exec(line);
    if (m === null || own) continue;
    const value = m[1] ?? m[0];
    if (PLACEHOLDER.test(value) || /^process\.env\b/.test(value)) continue;
    out.push({ rule: 'secret', detail: `${name}: ${mask(value)}` });
  }
  const name = CLEAN_ROOM.exec(line);
  if (name !== null) out.push({ rule: 'clean-room', detail: `"${name[0]}"`, allowed: RULE_FILES.has(path) });
  if (!own && ATTRIBUTION.some((re) => re.test(line))) out.push({ rule: 'ai-attribution', detail: line.trim().slice(0, 120) });
  return out;
}

/** Scans a whole text, with 1-based line numbers. */
export function scanText(path, text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const f of scanLine(path, lines[i] ?? '')) out.push({ ...f, path, line: i + 1 });
  }
  return out;
}

/** Scans a commit message: secrets, clean-room names and AI attribution, as public as any file once published. */
export function scanMessage(commit, message) {
  const out = [];
  for (const line of message.split(/\r?\n/)) {
    for (const f of scanLine('(commit message)', line)) out.push({ ...f, commit, path: '(commit message)' });
  }
  return out;
}

function mask(value) {
  return value.length <= 8 ? '***' : `${value.slice(0, 4)}…${value.slice(-2)} (${value.length} chars)`;
}

/** Splits a Markdown table row on unescaped pipes. */
function cells(row) {
  const parts = [];
  let cur = '';
  for (let i = 0; i < row.length; i++) {
    const c = row[i];
    if (c === '\\' && row[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (c === '|') {
      parts.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  parts.push(cur.trim());
  return parts.slice(1, -1);
}

/**
 * Checks docs/sources.md: every table row whose status is not *unverified* or *left out* names a source, either a
 * link or a reference to a source given above. Returns findings and the number of unverified facts.
 */
export function checkSourcesDoc(md) {
  const findings = [];
  let unverified = 0;
  let header = null;
  const lines = md.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.startsWith('|')) {
      header = null;
      continue;
    }
    const row = cells(line);
    if (header === null) {
      header = row.map((h) => h.toLowerCase());
      continue;
    }
    if (row.every((c) => /^:?-+:?$/.test(c))) continue;
    const statusAt = header.lastIndexOf('status');
    const sourceAt = header.lastIndexOf('source');
    if (statusAt < 0 || sourceAt < 0) continue;
    const status = (row[statusAt] ?? '').toLowerCase();
    const source = row[sourceAt] ?? '';
    if (/unverified/.test(status)) {
      unverified++;
      continue;
    }
    if (/left out|not built/.test(status)) continue;
    if (!/https?:\/\/\S+/.test(source) && !/\((?:above|below)\)/i.test(source)) {
      findings.push({ rule: 'sources', path: 'docs/sources.md', line: i + 1, detail: `"${(row[0] ?? '').slice(0, 60)}" (${status || 'no status'}) has no source link` });
    }
  }
  return { findings, unverified };
}

/** Hosts of the `https://` URLs written in source code. */
export function hostsIn(text) {
  const hosts = new Set();
  for (const m of text.matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?=[/:'"`\s?#),.>\]]|$)/gi)) {
    const host = m[1].toLowerCase();
    // Example and test hosts are not data sources.
    if (/(?:^|\.)(?:example|test|invalid|localhost)(?:\.[a-z]+)?$/.test(host)) continue;
    hosts.add(host);
  }
  return hosts;
}

/** Every host the library code talks to or cites must appear in docs/sources.md. */
export function checkHosts(sourceFiles, sourcesMd) {
  const findings = [];
  const listed = sourcesMd.toLowerCase();
  for (const { path, text } of sourceFiles) {
    for (const host of hostsIn(text)) {
      if (!listed.includes(host)) findings.push({ rule: 'sources', path, detail: `host ${host} is not listed in docs/sources.md` });
    }
  }
  return findings;
}

/**
 * Lockfiles must resolve packages from the public npm registry: a private mirror in `resolved` leaks where the
 * project was built and breaks `npm ci` on any other machine.
 */
export function checkLockfile(path, text) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /"resolved":\s*"(https?:\/\/[^/"]+)/.exec(lines[i] ?? '');
    if (m !== null && m[1] !== 'https://registry.npmjs.org') {
      findings.push({ rule: 'lockfile', path, line: i + 1, detail: `package resolved from ${m[1]}, not the public npm registry` });
    }
  }
  return findings;
}

// ---- git -------------------------------------------------------------------------------------------------------

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, windowsHide: true });
  if (r.error) throw new Error(`git ${args[0]} failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

function isBinary(buf) {
  return buf.subarray(0, 8000).includes(0);
}

/** Scans the working tree: tracked files plus untracked files that are not ignored. */
export function scanTree(root) {
  const findings = [];
  const files = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean);
  const unique = [...new Set(files)];
  const sources = [];
  const skipped = [];
  for (const path of unique) {
    const full = join(root, path);
    if (!existsSync(full)) continue; // deleted in the working tree, not yet staged
    const why = forbiddenPath(path);
    if (why !== null) findings.push({ rule: 'secret', path, detail: why });
    const stat = statSync(full);
    if (!stat.isFile()) continue; // submodule or a link to a directory
    if (stat.size > MAX_FILE_BYTES) {
      skipped.push(path);
      continue;
    }
    const buf = readFileSync(full);
    if (isBinary(buf)) continue;
    const text = buf.toString('utf8');
    findings.push(...scanText(path, text));
    if (/(?:^|\/)package-lock\.json$/.test(path)) findings.push(...checkLockfile(path, text));
    if (/^src\/.*\.ts$/.test(path)) sources.push({ path, text });
  }
  const sourcesPath = join(root, 'docs', 'sources.md');
  let unverified = 0;
  if (existsSync(sourcesPath)) {
    const md = readFileSync(sourcesPath, 'utf8');
    const doc = checkSourcesDoc(md);
    findings.push(...doc.findings, ...checkHosts(sources, md));
    unverified = doc.unverified;
  } else {
    findings.push({ rule: 'sources', path: 'docs/sources.md', detail: 'missing' });
  }
  return { findings, files: unique.length, unverified, skipped };
}

/**
 * Scans every commit reachable from any ref: the lines each commit adds, the paths it adds and its message. One
 * finding per commit, rule, path and detail.
 */
export function scanHistory(root) {
  const findings = [];
  if (git(root, ['rev-parse', '--is-shallow-repository']).trim() === 'true') {
    throw new Error('shallow clone: the history scan needs the full history (git fetch --unshallow, or --no-history)');
  }
  const commits = git(root, ['rev-list', '--all']).split('\n').filter(Boolean);
  if (commits.length === 0) return { findings, commits: 0 };

  const messages = git(root, ['log', '--all', '--format=%H%x00%B%x01']);
  for (const entry of messages.split('\x01')) {
    const [hash, message] = entry.replace(/^\s+/, '').split('\0');
    if (hash && message !== undefined) findings.push(...scanMessage(hash, message));
  }

  // Fixed output whatever the user's git config says: unquoted paths, a/ b/ prefixes, no text conversion.
  const fixed = ['-c', 'core.quotePath=false', 'log', '--all', '--no-color', '--no-ext-diff', '--no-renames', '--no-textconv'];
  const seen = new Set();
  const add = (f) => {
    const key = `${f.commit}|${f.rule}|${f.path}|${f.detail}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(f);
  };
  // Paths come from a name listing, so binary files (no +++ header in a patch) are checked too.
  let commit = '';
  for (const line of git(root, [...fixed, '--format=%x01%H', '--name-only', '--diff-filter=AMR']).split('\n')) {
    if (line.startsWith('\x01')) commit = line.slice(1).trim();
    else if (line.trim() !== '') {
      const path = line.replace(/\r$/, '');
      const why = forbiddenPath(path);
      if (why !== null) add({ rule: 'secret', commit, path, detail: why });
    }
  }

  // Merge commits show no patch here; the workflow rebases, so content comes in through ordinary commits.
  const log = git(root, [...fixed, '-p', '-U0', '--src-prefix=a/', '--dst-prefix=b/', '--format=%x01%H']);
  let path = '';
  let header = false;
  for (const line of log.split('\n')) {
    if (line.startsWith('\x01')) {
      commit = line.slice(1).trim();
      header = false;
      continue;
    }
    if (line.startsWith('diff --git ')) {
      header = true;
      path = '';
      continue;
    }
    if (header) {
      // A content line starting with "++ " shows as "+++ " too; only the header before the first hunk names a file.
      if (line.startsWith('@@')) header = false;
      else if (line.startsWith('+++ ')) path = line === '+++ /dev/null' ? '' : line.slice(4).replace(/^b\//, '');
      continue;
    }
    if (!path || !line.startsWith('+')) continue;
    const text = line.slice(1).replace(/\r$/, '');
    for (const f of scanLine(path, text)) add({ ...f, commit, path });
    if (/(?:^|\/)package-lock\.json$/.test(path)) for (const f of checkLockfile(path, text)) add({ ...f, commit, line: undefined });
  }
  return { findings, commits: commits.length };
}

// ---- known history findings --------------------------------------------------------------------------------------

/** Known history findings: `{ commit, rule, path, note }`; `commit` may be a prefix, `path` `*` for any path. */
export function loadKnown(root) {
  const file = join(root, KNOWN_FILE);
  if (!existsSync(file)) return [];
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(data)) throw new Error(`${KNOWN_FILE} must hold an array`);
  return data;
}

export function isKnown(finding, known) {
  return known.some(
    (k) =>
      typeof k.commit === 'string' &&
      k.commit.length >= 7 &&
      finding.commit?.startsWith(k.commit) &&
      k.rule === finding.rule &&
      (k.path === '*' || k.path === finding.path),
  );
}

// ---- report --------------------------------------------------------------------------------------------------------

function where(f) {
  const at = f.line ? `${f.path}:${f.line}` : f.path;
  return f.commit ? `${f.commit.slice(0, 10)} ${at}` : at;
}

function groupAndPrint(title, list, log) {
  if (list.length === 0) return;
  log(`\n${title}`);
  const byRule = new Map();
  for (const f of list) byRule.set(f.rule, [...(byRule.get(f.rule) ?? []), f]);
  for (const [rule, items] of byRule) {
    log(`  ${rule} (${items.length})`);
    const shown = items.slice(0, 25);
    for (const f of shown) log(`    ${where(f)}  ${f.detail}`);
    if (items.length > shown.length) log(`    … and ${items.length - shown.length} more`);
  }
}

export function run(root, { history = true, log = console.log } = {}) {
  const tree = scanTree(root);
  const treeProblems = tree.findings.filter((f) => !f.allowed);
  const treeAllowed = tree.findings.length - treeProblems.length;

  let hist = { findings: [], commits: 0 };
  let known = [];
  if (history) {
    hist = scanHistory(root);
    known = loadKnown(root);
  }
  const histProblems = hist.findings.filter((f) => !f.allowed);
  const histNew = histProblems.filter((f) => !isKnown(f, known));
  const histKnown = histProblems.length - histNew.length;

  log(`gridlens pre-publication check`);
  log(`  working tree: ${tree.files} files, ${treeProblems.length} findings, ${treeAllowed} allowed rule-file mentions`);
  if (tree.skipped.length > 0) log(`  not scanned (over ${MAX_FILE_BYTES} bytes): ${tree.skipped.join(', ')}`);
  log(`  docs/sources.md: ${tree.unverified} facts still tagged unverified`);
  if (history) {
    log(`  history: ${hist.commits} commits, ${histNew.length} new findings, ${histKnown} known (${KNOWN_FILE})`);
  } else log('  history: skipped (--no-history)');

  groupAndPrint('Working tree findings (fix these):', treeProblems, log);
  groupAndPrint(`History findings not in ${KNOWN_FILE} (history is never rewritten: review, then record them there):`, histNew, log);

  const ok = treeProblems.length === 0 && histNew.length === 0;
  log(ok ? '\nOK' : '\nFAILED');
  return { ok, tree: treeProblems, history: histNew, knownHistory: histKnown };
}

function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--no-history');
  if (unknown.length > 0) {
    console.error(`unknown argument: ${unknown.join(' ')}\nusage: node scripts/prepublish-check.mjs [--no-history]`);
    process.exit(2);
  }
  let root;
  try {
    root = git(fileURLToPath(new URL('..', import.meta.url)), ['rev-parse', '--show-toplevel']).trim();
    const { ok } = run(root, { history: !args.includes('--no-history') });
    process.exit(ok ? 0 : 1);
  } catch (err) {
    console.error(`pre-publication check could not run: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
