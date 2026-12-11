import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as root from '../src/index.js';
import * as core from '../src/core/index.js';

const INTERNAL = [
  'TokenBucket',
  'BucketBlockedError',
  'realSleep',
  'collectSecrets',
  'maskHeaders',
  'maskSecrets',
  'maskText',
  'maskUrl',
  'zonedParts',
  'localToUtc',
  'tzOffsetMs',
  'keyParams',
  'isoSql',
  'missingStoreError',
];

describe('public API', () => {
  it('does not export internal helpers', () => {
    for (const name of INTERNAL) expect(Object.keys(root), name).not.toContain(name);
  });

  it('exports the contracts the design names', () => {
    for (const name of [
      'HttpClient',
      'Store',
      'exportStore',
      'isRedistributable',
      'isOutageSource',
      'createDefaultRegistry',
      'createHttpClient',
      'EXPORT_FORMAT_VERSION',
      'SCHEMA_VERSION',
    ]) {
      expect(root, name).toHaveProperty(name);
    }
  });

  it('offers the core model as a subpath without Node-only modules', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      exports: Record<string, { import: string }>;
    };
    expect(pkg.exports['./core']?.import).toBe('./dist/core/index.js');
    expect(core).toHaveProperty('validateSeries');
    expect(core).not.toHaveProperty('HttpClient');
  });

  it('keeps the export format module free of node: imports', () => {
    const src = readFileSync(new URL('../src/store/export-format.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/from ['"]node:/);
  });
});
