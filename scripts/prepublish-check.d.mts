/** Types for scripts/prepublish-check.mjs, so the tests can import it under strict TypeScript. */
export interface Finding {
  rule: 'secret' | 'clean-room' | 'ai-attribution' | 'sources' | 'lockfile';
  detail: string;
  path?: string;
  line?: number;
  commit?: string;
  allowed?: boolean;
}

export interface KnownFinding {
  commit: string;
  rule: string;
  path: string;
  note?: string;
}

export function scanLine(path: string, line: string): Finding[];
export function scanText(path: string, text: string): Finding[];
export function scanMessage(commit: string, message: string): Finding[];
export function checkSourcesDoc(md: string): { findings: Finding[]; unverified: number };
export function hostsIn(text: string): Set<string>;
export function checkHosts(sourceFiles: { path: string; text: string }[], sourcesMd: string): Finding[];
export function checkLockfile(path: string, text: string): Finding[];
export function scanTree(root: string): { findings: Finding[]; files: number; unverified: number; skipped: string[] };
export function scanHistory(root: string): { findings: Finding[]; commits: number };
export function loadKnown(root: string): KnownFinding[];
export function isKnown(finding: Finding, known: KnownFinding[]): boolean;
export function run(
  root: string,
  options?: { history?: boolean; log?: (line: string) => void },
): { ok: boolean; tree: Finding[]; history: Finding[]; knownHistory: number };
