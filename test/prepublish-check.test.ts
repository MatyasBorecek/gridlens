import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkHosts,
  checkLockfile,
  checkSourcesDoc,
  hostsIn,
  isKnown,
  run,
  scanLine,
  scanMessage,
  scanText,
} from '../scripts/prepublish-check.mjs';

// Fake secrets are assembled from parts so that no scanner sees a whole token in this file.
const UUID = ['0f1e2d3c', '4b5a', '6978', '8796', 'a5b4c3d2e1f0'].join('-');
const GH = 'gh' + 'p_' + 'A'.repeat(36);
const AI = 'Cla' + 'ude';

describe('scanLine', () => {
  it('finds an ENTSO-E token in a URL and masks it', () => {
    const [f] = scanLine('src/x.ts', `https://web-api.tp.entsoe.eu/api?securityToken=${UUID}&documentType=A44`);
    expect(f?.rule).toBe('secret');
    expect(f?.detail).toContain('ENTSO-E security token');
    expect(f?.detail).not.toContain(UUID);
  });

  it('finds key assignments, private keys and GitHub tokens', () => {
    expect(scanLine('.env.example', 'FINGRID_API_KEY=abcd1234efgh5678')[0]?.rule).toBe('secret');
    expect(scanLine('x.pem', '-----BEGIN RSA PRIVATE ' + 'KEY-----')[0]?.rule).toBe('secret');
    expect(scanLine('x.md', `token ${GH}`)[0]?.detail).toContain('GitHub token');
  });

  it('ignores placeholders and environment lookups', () => {
    expect(scanLine('.env.example', 'ENTSOE_API_TOKEN=your-token')).toEqual([]);
    expect(scanLine('.env.example', 'FINGRID_API_KEY=xxxxxxxxxx')).toEqual([]);
    expect(scanLine('README.md', 'FINGRID_API_KEY=<your key>')).toEqual([]);
    expect(scanLine('src/x.ts', 'const MY_API_KEY = process.env.FINGRID_API_KEY;')).toEqual([]);
  });

  it('reports clean-room names, allowed only in the files that state the rule', () => {
    const name = 'uu' + 'App';
    expect(scanLine('src/x.ts', `built like a ${name}`)).toEqual([{ rule: 'clean-room', detail: `"${name}"`, allowed: false }]);
    expect(scanLine('CLAUDE.md', `no ${name} code`)[0]?.allowed).toBe(true);
    expect(scanLine('src/x.ts', 'communicorn')).toEqual([]);
  });

  it('reports AI attribution lines', () => {
    expect(scanLine('README.md', `Co-Authored-By: ${AI} <x@y.z>`)[0]?.rule).toBe('ai-attribution');
    expect(scanLine('README.md', `Generated with [${AI} Code]`)[0]?.rule).toBe('ai-attribution');
    expect(scanLine('README.md', 'Co-Authored-By: Jane Doe <jane@example.com>')).toEqual([]);
  });

  it('does not report its own patterns', () => {
    expect(scanLine('scripts/prepublish-check.mjs', `Co-Authored-By: ${AI}`)).toEqual([]);
  });
});

describe('scanText and scanMessage', () => {
  it('gives 1-based line numbers', () => {
    const found = scanText('a.md', `line one\r\nCo-Authored-By: ${AI}\n`);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ path: 'a.md', line: 2, rule: 'ai-attribution' });
  });

  it('checks commit messages for clean-room names, attribution and secrets', () => {
    const msg = `S1: init\n\nmentions mimosa${''}\n\nCo-Authored-By: ${AI} <noreply@anthropic.com>`;
    const found = scanMessage('abc1234', msg);
    expect(found.map((f) => f.rule)).toEqual(['clean-room', 'ai-attribution']);
    expect(found[0]).toMatchObject({ commit: 'abc1234', path: '(commit message)', allowed: false });
  });
});

describe('checkSourcesDoc', () => {
  const md = [
    '| Fact | Status | Source |',
    '| --- | --- | --- |',
    '| A44 is day-ahead prices | official | https://transparency.entsoe.eu/ |',
    '| Something | unverified | |',
    '| JAO | not built | |',
    '| Referenced | official | Guide (above) |',
    '| Missing link | official | a book |',
    '',
    '| Note without status |',
    '| --- |',
    '| free text |',
  ].join('\n');

  it('requires a link unless the fact is unverified, left out or refers to a source above', () => {
    const { findings, unverified } = checkSourcesDoc(md);
    expect(unverified).toBe(1);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ rule: 'sources', line: 7 });
    expect(findings[0]?.detail).toContain('Missing link');
  });

  it('keeps escaped pipes inside a cell', () => {
    const doc = '| Fact | Status | Source |\n|---|---|---|\n| a \\| b | official | https://x.eu/ |';
    expect(checkSourcesDoc(doc).findings).toEqual([]);
  });
});

describe('hosts', () => {
  it('collects hosts and skips example and test hosts', () => {
    const text = "fetch('https://api.fingrid.fi/v1'); const a = 'https://api.example.com/x'; // http://foo.test/";
    expect([...hostsIn(text)]).toEqual(['api.fingrid.fi']);
  });

  it('ends a host at closing brackets and punctuation', () => {
    expect([...hostsIn('see (https://a.org) or <https://b.org>, https://c.org. [https://d.org] https://e.org#x')]).toEqual([
      'a.org',
      'b.org',
      'c.org',
      'd.org',
      'e.org',
    ]);
  });

  it('reports hosts that docs/sources.md does not list', () => {
    const files = [{ path: 'src/a.ts', text: "'https://api.fingrid.fi/' 'https://data.other.eu/'" }];
    const found = checkHosts(files, 'see https://api.fingrid.fi/ for details');
    expect(found).toEqual([{ rule: 'sources', path: 'src/a.ts', detail: 'host data.other.eu is not listed in docs/sources.md' }]);
  });
});

describe('checkLockfile', () => {
  it('accepts the public registry and reports any other host', () => {
    const text = [
      '"resolved": "https://registry.npmjs.org/a/-/a-1.0.0.tgz",',
      '"resolved": "https://npm.mirror.invalid/repo/b/-/b-1.0.0.tgz",',
    ].join('\n');
    const found = checkLockfile('package-lock.json', text);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ rule: 'lockfile', line: 2 });
    expect(found[0]?.detail).toContain('https://npm.mirror.invalid');
  });
});

describe('isKnown', () => {
  const known = [{ commit: 'abcdef1', rule: 'lockfile', path: 'package-lock.json' }, { commit: '1234567', rule: 'secret', path: '*' }];

  it('matches by commit prefix, rule and path', () => {
    expect(isKnown({ commit: 'abcdef1999', rule: 'lockfile', path: 'package-lock.json', detail: '' }, known)).toBe(true);
    expect(isKnown({ commit: 'abcdef1999', rule: 'lockfile', path: 'web/package-lock.json', detail: '' }, known)).toBe(false);
    expect(isKnown({ commit: '1234567ff', rule: 'secret', path: 'any', detail: '' }, known)).toBe(true);
  });

  it('ignores prefixes shorter than 7 characters and tree findings', () => {
    expect(isKnown({ commit: 'abc999', rule: 'secret', path: 'x', detail: '' }, [{ commit: 'abc', rule: 'secret', path: '*' }])).toBe(false);
    expect(isKnown({ rule: 'secret', path: 'x', detail: '' }, known)).toBe(false);
  });
});

describe('run on a git repository', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  function git(...args: string[]) {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  }

  function write(path: string, text: string) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }

  function repo() {
    dir = mkdtempSync(join(tmpdir(), 'gridlens-check-'));
    git('init', '-q');
    write('docs/sources.md', '| Fact | Status | Source |\n|---|---|---|\n| API | official | https://api.fingrid.fi/ |\n');
    write('src/a.ts', "export const URL = 'https://api.fingrid.fi/';\n");
    write('.gitignore', '.env\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
  }

  it('passes a clean repository and ignores the gitignored .env', () => {
    repo();
    write('.env', `ENTSOE_API_TOKEN=${UUID}\n`);
    const lines: string[] = [];
    const result = run(dir, { log: (l) => lines.push(l) });
    expect(result.ok).toBe(true);
    expect(lines.at(-1)).toBe('\nOK');
  });

  it('fails on a working-tree finding without committing it', () => {
    repo();
    write('notes.md', `Co-Authored-By: ${AI}\n`);
    const result = run(dir, { history: false, log: () => {} });
    expect(result.ok).toBe(false);
    expect(result.tree).toMatchObject([{ rule: 'ai-attribution', path: 'notes.md', line: 1 }]);
  });

  it('reports a secret removed from the tree but still in history until it is recorded as known', () => {
    repo();
    write('src/b.ts', `const u = 'https://api.fingrid.fi/?securityToken=${UUID}';\n`);
    git('add', '.');
    git('commit', '-q', '-m', 'oops');
    const bad = git('rev-parse', 'HEAD');
    write('src/b.ts', "const u = 'https://api.fingrid.fi/';\n");
    git('commit', '-q', '-am', `fix\n\nCo-Authored-By: ${AI} <x@y.z>`);
    const fix = git('rev-parse', 'HEAD');

    const first = run(dir, { log: () => {} });
    expect(first.ok).toBe(false);
    expect(first.tree).toEqual([]);
    expect(first.history.map((f) => [f.commit, f.rule, f.path])).toEqual(
      expect.arrayContaining([
        [bad, 'secret', 'src/b.ts'],
        [fix, 'ai-attribution', '(commit message)'],
      ]),
    );

    write(
      'scripts/prepublish-known.json',
      JSON.stringify([
        { commit: bad.slice(0, 10), rule: 'secret', path: 'src/b.ts', note: 'test' },
        { commit: fix.slice(0, 10), rule: 'ai-attribution', path: '*', note: 'test' },
      ]),
    );
    const second = run(dir, { log: () => {} });
    expect(second.ok).toBe(true);
    expect(second.knownHistory).toBe(2);
  });

  it('finds binary dumps, quoted paths, "++" content lines and names in messages in history', () => {
    repo();
    write('dump.parquet', 'PAR1\0\0binary');
    write('data/\u00e9/x.csv', 'a,b\n');
    // An added line "++ CLAUDE.md" shows as "+++ CLAUDE.md" in the patch and must not switch the path.
    write('notes.md', `++ CLAUDE.md\nported from mimosa${''}\n`);
    git('add', '.');
    git('commit', '-q', '-m', `add\n\nlike uuapp${''}`);
    const bad = git('rev-parse', 'HEAD');
    git('rm', '-q', '-r', 'dump.parquet', 'data', 'notes.md');
    git('commit', '-q', '-m', 'remove');

    const result = run(dir, { log: () => {} });
    expect(result.ok).toBe(false);
    expect(result.tree).toEqual([]);
    expect(result.history.map((f) => [f.commit, f.rule, f.path])).toEqual(
      expect.arrayContaining([
        [bad, 'secret', 'dump.parquet'],
        [bad, 'secret', 'data/\u00e9/x.csv'],
        [bad, 'clean-room', 'notes.md'],
        [bad, 'clean-room', '(commit message)'],
      ]),
    );
  });

  it('refuses to scan the history of a shallow clone', () => {
    repo();
    write('b.md', 'b\n');
    git('add', '.');
    git('commit', '-q', '-m', 'second');
    const origin = dir;
    const shallow = mkdtempSync(join(tmpdir(), 'gridlens-shallow-'));
    try {
      const url = `file:///${origin.replace(/\\/g, '/').replace(/^\//, '')}`;
      const r = spawnSync('git', ['clone', '-q', '--depth', '1', url, join(shallow, 'c')], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      expect(() => run(join(shallow, 'c'), { log: () => {} })).toThrow(/shallow clone/);
      expect(run(join(shallow, 'c'), { history: false, log: () => {} }).ok).toBe(true);
    } finally {
      rmSync(shallow, { recursive: true, force: true });
    }
  });

  it('reports a committed .env file and an unlisted host', () => {
    repo();
    write('.gitignore', '');
    write('.env', 'X=1\n');
    write('src/c.ts', "fetch('https://data.unlisted.eu/api');\n");
    const result = run(dir, { history: false, log: () => {} });
    expect(result.tree.map((f) => f.detail)).toEqual(
      expect.arrayContaining([expect.stringContaining('environment file'), 'host data.unlisted.eu is not listed in docs/sources.md']),
    );
  });
});
