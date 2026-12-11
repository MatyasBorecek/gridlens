import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SAMPLE_GLOBAL, sampleScript } from '../vite-plugins.js';
import { CC_BY, RESTRICTED, exportFiles, type SeriesSpec } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeExport(files: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'gridlens-sample-'));
  dirs.push(dir);
  for (const [path, body] of Object.entries(files)) {
    const full = join(dir, ...path.split('/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, JSON.stringify(body));
  }
  return dir;
}

function bundled(script: string): Record<string, unknown> {
  const prefix = `window.${SAMPLE_GLOBAL}=`;
  return (JSON.parse(script.slice(prefix.length).trim().replace(/;$/, '')) as { files: Record<string, unknown> }).files;
}

const spec: SeriesSpec = { metric: 'load.actual', area: 'DE-LU', start: '2025-10-25T22:00:00Z', values: [1, 2], licence: CC_BY };

describe('sample bundle', () => {
  it('returns nothing when there is no manifest', () => {
    expect(sampleScript(writeExport({}))).toBeUndefined();
  });

  it('bundles the manifest and the files it lists, and nothing else', () => {
    const files = exportFiles([spec]);
    const dir = writeExport({ ...files, 'series/stray.json': { note: 'not in the manifest' } });
    expect(Object.keys(bundled(sampleScript(dir)!)).sort()).toEqual(['manifest.json', 'series/0.json']);
  });

  it('fails when a manifest entry is not redistributable', () => {
    const dir = writeExport(exportFiles([{ ...spec, licence: RESTRICTED }]));
    expect(() => sampleScript(dir)).toThrowError(/not redistributable in the manifest/);
  });

  it('fails when a series file declares a restricted licence', () => {
    const files = exportFiles([spec]);
    files['series/0.json'] = { ...(files['series/0.json'] as object), licence: RESTRICTED };
    expect(() => sampleScript(writeExport(files))).toThrowError(/series\/0\.json is not redistributable/);
  });
});
