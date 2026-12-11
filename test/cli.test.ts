import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXIT_OK, EXIT_RUNTIME, EXIT_USAGE, run, type CliDeps } from '../src/cli/main.js';
import { AdapterRegistry } from '../src/sources/registry.js';
import { fakeDescriptor } from './helpers/fake-adapter.js';

async function cli(argv: string[], deps: CliDeps = {}) {
  let out = '';
  let err = '';
  const code = await run(argv, { stdout: (t) => (out += t), stderr: (t) => (err += t) }, deps);
  return { code, out, err };
}

const pkgVersion = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

describe('cli: help and version', () => {
  it.each([[[]], [['--help']], [['-h']], [['help']]])('prints help for %j', async (argv) => {
    const r = await cli(argv);
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain('Usage:');
    expect(r.err).toBe('');
  });

  it('prints the package version', async () => {
    const r = await cli(['--version']);
    expect(r).toEqual({ code: EXIT_OK, out: `${pkgVersion}\n`, err: '' });
    expect((await cli(['-v'])).out).toBe(`${pkgVersion}\n`);
  });

  it('prints help for a command with --help', async () => {
    expect((await cli(['zones', '--help'])).out).toContain('Commands:');
  });
});

describe('cli: zones', () => {
  it('prints a table of current zones', async () => {
    const r = await cli(['zones']);
    expect(r.code).toBe(EXIT_OK);
    const lines = r.out.trimEnd().split('\n');
    expect(lines[0]).toMatch(/^CODE\s+EIC\s+COUNTRIES\s+SYNC\s+TIME ZONE\s+NAME$/);
    expect(r.out).toContain('10YCZ-CEPS-----N');
    expect(r.out).not.toMatch(/^DE-AT-LU\s/m);
  });

  it('prints JSON with neighbours', async () => {
    const r = await cli(['zones', '--json']);
    expect(r.code).toBe(EXIT_OK);
    const zones = JSON.parse(r.out) as { code: string; neighbours: string[] }[];
    const cz = zones.find((z) => z.code === 'CZ');
    expect(cz?.neighbours).toEqual(expect.arrayContaining(['AT', 'PL', 'SK']));
  });

  it('filters by country, case-insensitively', async () => {
    const zones = JSON.parse((await cli(['zones', '--country', 'se', '--json'])).out) as { code: string }[];
    expect(zones.map((z) => z.code)).toEqual(['SE1', 'SE2', 'SE3', 'SE4']);
  });

  it('filters by synchronous area', async () => {
    const zones = JSON.parse((await cli(['zones', '--sync-area', 'nordic', '--json'])).out) as { syncArea: string }[];
    expect(zones.length).toBeGreaterThan(0);
    expect(zones.every((z) => z.syncArea === 'NORDIC')).toBe(true);
  });

  it('includes historical zones with --all', async () => {
    const r = await cli(['zones', '--all']);
    expect(r.out).toMatch(/VALID/);
    expect(r.out).toMatch(/^DE-AT-LU\s/m);
  });

  it('reports an empty result on stderr and exits 0', async () => {
    const r = await cli(['zones', '--country', 'US']);
    expect(r).toEqual({ code: EXIT_OK, out: '', err: 'No zones match the filters.\n' });
    expect(JSON.parse((await cli(['zones', '--country', 'US', '--json'])).out)).toEqual([]);
  });

  it.each([
    [['zones', '--country', 'CZE']],
    [['zones', '--sync-area', 'mars']],
    [['zones', '--bogus']],
    [['zones', 'extra']],
    [['zones', '--country']],
    [['frobnicate']],
  ])('exits 2 on bad usage %j', async (argv) => {
    const r = await cli(argv);
    expect(r.code).toBe(EXIT_USAGE);
    expect(r.out).toBe('');
    expect(r.err).toMatch(/^gridlens: .*\nRun 'gridlens --help' for usage\.\n$/s);
  });
});

describe('cli: sources', () => {
  it('lists every registered source as a table', async () => {
    const r = await cli(['sources']);
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toMatch(/^ID\s+KEY\s+LICENCE\s+NAME$/m);
    expect(r.out).toContain('ENTSOE_API_TOKEN (not set)');
    expect(r.out).toMatch(/^fingrid\s+FINGRID_API_KEY \(not set\)\s+CC-BY-4.0/m);
  });

  it('treats a whitespace-only key as not set', async () => {
    const r = await cli(['sources', '--json'], { env: { ENTSOE_API_TOKEN: '   ' } });
    const entsoe = (JSON.parse(r.out) as { id: string; keyConfigured: boolean }[]).find((s) => s.id === 'entsoe');
    expect(entsoe?.keyConfigured).toBe(false);
  });

  it('lists the descriptors of the given registry and reports whether a key is set, never its value', async () => {
    const descriptor = fakeDescriptor('entsoe', { keyEnv: 'ENTSOE_API_TOKEN' });
    const registry = new AdapterRegistry().register({
      id: 'entsoe',
      descriptor,
      capabilities: () => [],
      fetch: async () => [],
    });
    const secret = 'super-secret-token-123';
    const r = await cli(['sources', '--json'], { registry, env: { ENTSOE_API_TOKEN: secret } });
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).not.toContain(secret);
    expect(JSON.parse(r.out)).toEqual([
      {
        id: 'entsoe',
        name: 'Fake entsoe',
        homepage: 'https://example.org/',
        licence: 'CC-BY-4.0',
        redistributable: true,
        rateLimit: { requests: 1000, intervalMs: 1000 },
        keyEnv: 'ENTSOE_API_TOKEN',
        keyConfigured: true,
      },
    ]);
    const table = await cli(['sources'], { registry, env: { ENTSOE_API_TOKEN: secret } });
    expect(table.out).toContain('ENTSOE_API_TOKEN (set)');
    expect(table.out).not.toContain(secret);
  });

  it('leaves out the key fields for a source without a key', async () => {
    const r = await cli(['sources', '--json']);
    const neso = (JSON.parse(r.out) as { id: string }[]).find((s) => s.id === 'neso');
    expect(neso).not.toHaveProperty('keyEnv');
    expect(neso).not.toHaveProperty('keyConfigured');
  });

  it('exits 1 on a runtime error', async () => {
    const registry = { descriptors: () => { throw new Error('boom'); } } as unknown as AdapterRegistry;
    const r = await cli(['sources'], { registry });
    expect(r).toEqual({ code: EXIT_RUNTIME, out: '', err: 'gridlens: boom\n' });
  });
});
