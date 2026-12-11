/**
 * Build plugins that let the dashboard open from plain files (`file://`) as well as from any static host:
 *
 * - `classicScript` turns the module entry script into a classic deferred script. Browsers block module scripts on
 *   `file://` (they are fetched with CORS), classic scripts are not.
 * - `sampleData` emits `sample-data.js`, which defines the bundled sample export as a global. A script tag works on
 *   `file://` where `fetch()` does not, so the dashboard has data right after checkout. In dev it is served from
 *   `sample/export/` on every request. Only redistributable series listed in the manifest are bundled.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Plugin } from 'vite';

export const SAMPLE_SCRIPT = 'sample-data.js';
export const SAMPLE_GLOBAL = '__GRIDLENS_SAMPLE__';

export function classicScript(): Plugin {
  return {
    name: 'gridlens:classic-script',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml(html) {
      return html
        .replace(/<script type="module" crossorigin src=/g, '<script defer src=')
        .replace(/<script type="module" src=/g, '<script defer src=')
        .replace(/<link rel="stylesheet" crossorigin href=/g, '<link rel="stylesheet" href=');
    },
  };
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function redistributable(value: unknown): boolean {
  return isRecord(value) && isRecord(value['licence']) && value['licence']['redistributable'] === true;
}

/**
 * The sample export as a script that sets `window.__GRIDLENS_SAMPLE__`; `undefined` when there is no sample.
 * Only the manifest and the series files it lists are bundled, and every one of them must be redistributable (in the
 * manifest and in the file itself); anything else fails the build, so restricted data can never ship in the bundle.
 */
export function sampleScript(dir: string): string | undefined {
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) return undefined;
  const manifest = readJson(manifestPath);
  if (!isRecord(manifest) || !Array.isArray(manifest['series'])) throw new Error(`${manifestPath} is not an export manifest.`);
  const files: Record<string, unknown> = { 'manifest.json': manifest };
  for (const entry of manifest['series'] as unknown[]) {
    const file = isRecord(entry) ? entry['file'] : undefined;
    const key = isRecord(entry) ? String(entry['key']) : '?';
    if (typeof file !== 'string' || file.includes('..') || isAbsolute(file)) throw new Error(`Sample series ${key} has no safe file path.`);
    if (!redistributable(entry)) throw new Error(`Sample series ${key} is not redistributable in the manifest; it must not be bundled.`);
    const body = readJson(join(dir, ...file.split('/')));
    if (!redistributable(body)) throw new Error(`Sample file ${file} is not redistributable; it must not be bundled.`);
    files[file] = body;
  }
  const bundle = { label: 'Sample data', files };
  return `window.${SAMPLE_GLOBAL}=${JSON.stringify(bundle)};\n`;
}

export function sampleData(dir: string): Plugin {
  return {
    name: 'gridlens:sample-data',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        if (!path.endsWith(`/${SAMPLE_SCRIPT}`)) return next();
        const script = sampleScript(dir);
        if (script === undefined) {
          res.statusCode = 404;
          res.end('No sample export. Run `npm run sample`.');
          return;
        }
        res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
        res.end(script);
      });
    },
    generateBundle() {
      const script = sampleScript(dir);
      if (script === undefined) {
        this.warn(`No sample export in ${dir}; the build has no ${SAMPLE_SCRIPT}. Run \`npm run sample\`.`);
        return;
      }
      this.emitFile({ type: 'asset', fileName: SAMPLE_SCRIPT, source: script });
    },
  };
}
