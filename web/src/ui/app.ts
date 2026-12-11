/**
 * The dashboard shell: data loading, controls, the overview and every view. Plain DOM, no framework; the whole content
 * area re-renders from state, and stale async renders are dropped by a token.
 */
import { getZone } from '../../../src/core/zones.js';
import { attributions } from '../data/gate.js';
import { metricName, psrStyle, sourceName } from '../data/labels.js';
import { bundleSource, Dataset, fileSource, urlSource, type SampleBundle } from '../data/load.js';
import { ExportError } from '../data/parse.js';
import { deliveryDayHours, formatDeliveryDay, offsetLabel, resolveTimeZone, type TimeZoneMode } from '../data/time.js';
import { availableDays, buildView, defaultPeriod, defaultZone, zonesWithData, type CoverageRow, type View } from '../data/view.js';
import {
  ChartHost,
  borderOption,
  flowOption,
  frequencyOption,
  generationOption,
  heatMapOption,
  loadOption,
  priceOption,
  readTheme,
  type ChartContext,
} from './charts.js';
import { esc, fmtEnergy, fmtNum } from './format.js';
import { tileLegend, tileMapSvg } from './tilemap.js';

declare global {
  interface Window {
    __GRIDLENS_SAMPLE__?: SampleBundle;
  }
}

const THEME_KEY = 'gridlens.theme';
const SAMPLE_SCRIPT = './sample-data.js';
const MAX_HEAT_DAYS = 92;
const QUICK_PERIODS = [
  { days: 1, label: '1 d' },
  { days: 3, label: '3 d' },
  { days: 7, label: '7 d' },
  { days: 0, label: 'All' },
] as const;

type Status = { kind: 'loading' } | { kind: 'error'; title: string; message: string } | { kind: 'empty' } | { kind: 'ready' };

interface State {
  status: Status;
  dataset?: Dataset;
  days: string[];
  zones: string[];
  zone: string;
  from: string;
  to: string;
  tz: TimeZoneMode;
  genSource?: string;
  view?: View;
  viewLoading: boolean;
  viewError?: string;
  dark: boolean;
}

// ---------------------------------------------------------------------------------------------------------------------
// Icons (inline SVG, 16 px, stroke follows text colour)

const icon = (d: string): string =>
  `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON_SUN = icon('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>');
const ICON_MOON = icon('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>');
const ICON_FOLDER = icon('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>');
const ICON_ALERT = icon('<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>');
const LOGO =
  '<svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#257de0"/><path d="M7 20l5-7 5 5 4-6 4 4" fill="none" stroke="#fff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// ---------------------------------------------------------------------------------------------------------------------
// Data loading

class SampleMissing extends Error {}

function loadSampleScript(): Promise<SampleBundle> {
  if (window.__GRIDLENS_SAMPLE__ !== undefined) return Promise.resolve(window.__GRIDLENS_SAMPLE__);
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = SAMPLE_SCRIPT;
    s.async = true;
    s.onload = () => (window.__GRIDLENS_SAMPLE__ ? resolve(window.__GRIDLENS_SAMPLE__) : reject(new SampleMissing('The sample script set no data.')));
    s.onerror = () => reject(new SampleMissing('No sample data next to the dashboard.'));
    document.head.appendChild(s);
  });
}

/**
 * The data the page opens with: `?data=<url>` if given, else `./data/manifest.json` next to the page, else the bundled
 * sample. An explicit `?data` that fails is an error, not a silent fallback.
 */
async function openInitial(): Promise<Dataset | undefined> {
  const param = new URLSearchParams(location.search).get('data');
  if (param !== null && param !== '') return Dataset.open(urlSource(param, param));
  if (location.protocol === 'http:' || location.protocol === 'https:') {
    try {
      return await Dataset.open(urlSource('./data/', 'Export'));
    } catch (e) {
      // A missing ./data folder is normal; anything else (wrong format, newer version) must be reported.
      // A host that answers every path with index.html yields HTML, not JSON: treat that as missing too.
      const absent = e instanceof ExportError && (e.kind === 'missing' || (e.kind === 'invalid' && e.cause instanceof SyntaxError));
      if (!absent) throw e;
    }
  }
  try {
    return await Dataset.open(bundleSource(await loadSampleScript()));
  } catch (e) {
    if (e instanceof SampleMissing) return undefined;
    throw e;
  }
}

function describeError(e: unknown): { title: string; message: string } {
  if (e instanceof ExportError) {
    switch (e.kind) {
      case 'version':
        return { title: 'This export is newer than the dashboard', message: `${e.message} Update gridlens and rebuild the dashboard to read it.` };
      case 'format':
        return { title: 'Not a gridlens export', message: e.message };
      case 'missing':
        return { title: 'Export not found', message: e.message };
      default:
        return { title: 'The export could not be read', message: e.message };
    }
  }
  return { title: 'Something went wrong', message: e instanceof Error ? e.message : String(e) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Small render helpers

function zoneName(code: string): string {
  return getZone(code)?.name ?? code;
}

function card(title: string, subtitle: string, body: string, extra = '', id = ''): string {
  return (
    `<section class="card p-4 sm:p-5 min-w-0"${id ? ` id="${id}"` : ''}>` +
    `<header class="mb-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-2"><div class="min-w-0"><h2 class="text-[0.9375rem] font-semibold t-1">${esc(title)}</h2>` +
    (subtitle ? `<p class="mt-0.5 text-xs t-3">${subtitle}</p>` : '') +
    `</div>${extra}</header>${body}</section>`
  );
}

function emptyBlock(message: string, height = 'h-48'): string {
  return `<div class="flex ${height} items-center justify-center rounded-lg border border-dashed text-center text-sm t-3 px-6" style="border-color:var(--card-border)">${esc(message)}</div>`;
}

function kpi(label: string, value: string, unit: string, sub: string): string {
  return (
    `<div class="card px-4 py-3.5 min-w-0">` +
    `<div class="text-xs font-medium t-2 truncate">${esc(label)}</div>` +
    `<div class="mt-1 flex items-baseline gap-1"><span class="text-2xl font-semibold tracking-tight t-1 tabular-nums">${esc(value)}</span><span class="text-xs t-3">${esc(unit)}</span></div>` +
    `<div class="mt-0.5 text-xs t-3 truncate">${sub}</div>` +
    `</div>`
  );
}

function seg(name: string, options: readonly { value: string; label: string }[], current: string, labelText: string): string {
  return (
    `<div class="seg" role="group" aria-label="${esc(labelText)}">` +
    options.map((o) => `<button type="button" data-${name}="${esc(o.value)}" aria-pressed="${o.value === current}">${esc(o.label)}</button>`).join('') +
    `</div>`
  );
}

function resolutionText(resolutions: readonly string[]): string {
  return resolutions.map((r) => r.replace(/^PT(\d+)M$/, '$1 min')).join(' → ');
}

function seriesLabel(row: CoverageRow): string {
  const m = row.meta;
  if (m.areaTo !== undefined) return `${metricName(m.metric)} ${m.area} → ${m.areaTo}`;
  if (m.psrType !== undefined) return `${metricName(m.metric)}: ${psrStyle(m.psrType).name}`;
  if (m.metric === 'frequency') return `${metricName(m.metric)} (${m.area})`;
  return metricName(m.metric);
}

// ---------------------------------------------------------------------------------------------------------------------
// The app

export class App {
  readonly #root: HTMLElement;
  readonly #state: State;
  readonly #charts: ChartHost[] = [];
  #genHost: ChartHost | undefined;
  #token = 0;
  readonly #narrow = window.matchMedia('(max-width: 640px)');

  constructor(root: HTMLElement) {
    this.#root = root;
    this.#state = {
      status: { kind: 'loading' },
      days: [],
      zones: [],
      zone: '',
      from: '',
      to: '',
      tz: 'local',
      viewLoading: false,
      dark: document.documentElement.classList.contains('dark'),
    };
    root.addEventListener('click', (e) => this.#onClick(e));
    root.addEventListener('change', (e) => this.#onChange(e));
    root.addEventListener('keydown', (e) => this.#onKey(e));
    this.#narrow.addEventListener('change', () => this.#renderCharts());
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
      if (readSavedTheme() === undefined) this.#setTheme(e.matches, false);
    });
  }

  async start(): Promise<void> {
    this.#render();
    try {
      const dataset = await openInitial();
      if (dataset === undefined) this.#state.status = { kind: 'empty' };
      else this.#useDataset(dataset);
    } catch (e) {
      this.#state.status = { kind: 'error', ...describeError(e) };
    }
    this.#render();
    if (this.#state.status.kind === 'ready') await this.#refresh();
  }

  #useDataset(dataset: Dataset): void {
    const s = this.#state;
    s.dataset = dataset;
    s.view = undefined;
    s.genSource = undefined;
    s.days = availableDays(dataset.visible);
    s.zones = zonesWithData(dataset.visible);
    const period = defaultPeriod(dataset.visible);
    const zone = defaultZone(dataset.visible);
    if (period === undefined || zone === undefined) {
      s.status = { kind: 'error', title: 'Nothing to show', message: noDataMessage(dataset) };
      return;
    }
    s.zone = zone;
    s.from = period.from;
    s.to = period.to;
    s.status = { kind: 'ready' };
  }

  async #openFiles(files: FileList): Promise<void> {
    const s = this.#state;
    s.status = { kind: 'loading' };
    this.#render();
    try {
      const folder = files[0]?.webkitRelativePath.split('/')[0] || 'Local export';
      this.#useDataset(await Dataset.open(fileSource(Array.from(files), folder)));
    } catch (e) {
      s.status = { kind: 'error', ...describeError(e) };
    }
    this.#render();
    if ((s.status as Status).kind === 'ready') await this.#refresh();
  }

  /** Rebuilds the view for the current selection. A newer call wins; older results are dropped. */
  async #refresh(): Promise<void> {
    const s = this.#state;
    if (s.dataset === undefined) return;
    const token = ++this.#token;
    s.viewLoading = true;
    s.viewError = undefined;
    this.#render();
    try {
      const view = await buildView(s.dataset, s.zone, { from: s.from, to: s.to }, { generationSource: s.genSource });
      if (token !== this.#token) return;
      s.view = view;
    } catch (e) {
      if (token !== this.#token) return;
      s.viewError = describeError(e).message;
    }
    s.viewLoading = false;
    this.#render();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Events

  #onClick(e: Event): void {
    const target = (e.target as Element).closest<HTMLElement | SVGElement>('[data-zone],[data-quick],[data-tz],[data-gen],[data-layer],[data-action]');
    if (target === null) return;
    const s = this.#state;
    const d = target.dataset;
    if (d.action === 'theme') this.#setTheme(!s.dark, true);
    else if (d.action === 'open') this.#root.querySelector<HTMLInputElement>('#folder')?.click();
    else if (d.action === 'retry') location.reload();
    else if (d.layer !== undefined) {
      const visible = target.getAttribute('aria-pressed') !== 'true';
      target.setAttribute('aria-pressed', String(visible));
      this.#genHost?.setSeriesVisible(d.layer, visible);
    }
    else if (d.zone !== undefined) {
      if (target.getAttribute('aria-disabled') === 'true' || d.zone === s.zone) return;
      s.zone = d.zone;
      s.genSource = undefined;
      void this.#refresh();
    } else if (d.quick !== undefined) {
      const n = Number(d.quick);
      const last = s.to || s.days[s.days.length - 1]!;
      const end = s.days.indexOf(last);
      s.from = n === 0 ? s.days[0]! : s.days[Math.max(0, end - n + 1)]!;
      if (n === 0) s.to = s.days[s.days.length - 1]!;
      void this.#refresh();
    } else if (d.tz !== undefined) {
      s.tz = d.tz as TimeZoneMode;
      this.#render();
    } else if (d.gen !== undefined) {
      s.genSource = d.gen;
      void this.#refresh();
    }
  }

  #onChange(e: Event): void {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const s = this.#state;
    if (el.id === 'zone') {
      s.zone = el.value;
      s.genSource = undefined;
      void this.#refresh();
    } else if (el.id === 'from' || el.id === 'to') {
      const v = el.value;
      if (!s.days.includes(v)) {
        el.value = el.id === 'from' ? s.from : s.to;
        return;
      }
      if (el.id === 'from') s.from = v;
      else s.to = v;
      if (s.from > s.to) [s.from, s.to] = [s.to, s.from];
      void this.#refresh();
    } else if (el.id === 'folder') {
      const files = (el as HTMLInputElement).files;
      if (files !== null && files.length > 0) void this.#openFiles(files);
    }
  }

  #onKey(e: KeyboardEvent): void {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const tile = (e.target as Element).closest('.tile');
    if (tile === null) return;
    e.preventDefault();
    (tile as SVGElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }

  #setTheme(dark: boolean, save: boolean): void {
    this.#state.dark = dark;
    document.documentElement.classList.toggle('dark', dark);
    if (save) {
      try {
        localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light');
      } catch {
        // Private mode: the choice lasts for this page only.
      }
    }
    this.#render();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Rendering

  #render(): void {
    const focusId = document.activeElement instanceof HTMLElement ? focusKey(document.activeElement) : undefined;
    this.#disposeCharts();
    const s = this.#state;
    this.#root.innerHTML =
      `<div class="mx-auto max-w-[1440px] px-3 pb-10 sm:px-6">` +
      this.#header() +
      `<main id="main" aria-busy="${s.status.kind === 'loading' || s.viewLoading}">${this.#main()}</main>` +
      this.#footer() +
      `</div>`;
    this.#renderCharts();
    if (focusId !== undefined) this.#root.querySelector<HTMLElement>(focusId)?.focus({ preventScroll: true });
  }

  #header(): string {
    const s = this.#state;
    const ds = s.dataset;
    const badge =
      ds === undefined
        ? ''
        : `<span class="hidden sm:inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium t-2" style="background:var(--card-border)" title="${esc(ds.source.label)}">` +
          `<span class="h-1.5 w-1.5 rounded-full ${ds.source.kind === 'sample' ? 'bg-amber-500' : 'bg-emerald-500'}"></span>${esc(ds.source.kind === 'sample' ? 'Sample data' : ds.source.label)}</span>`;
    return (
      `<header class="flex items-center justify-between gap-3 py-4 sm:py-5">` +
      `<a href="./" class="flex items-center gap-2.5 min-w-0 no-underline">${LOGO}<div class="min-w-0"><div class="text-base font-semibold leading-tight t-1">gridlens</div><div class="text-xs t-3 truncate">European power-grid data</div></div></a>` +
      `<div class="flex items-center gap-2">${badge}` +
      `<button type="button" class="btn" data-action="open" id="open-btn" title="Open a folder written by gridlens export --public">${ICON_FOLDER}<span class="hidden sm:inline">Open export</span></button>` +
      `<input type="file" id="folder" class="hidden" webkitdirectory multiple />` +
      `<button type="button" class="btn btn-icon" data-action="theme" id="theme-btn" aria-label="${s.dark ? 'Switch to light theme' : 'Switch to dark theme'}" title="${s.dark ? 'Light theme' : 'Dark theme'}">${s.dark ? ICON_SUN : ICON_MOON}</button>` +
      `</div></header>`
    );
  }

  #main(): string {
    const s = this.#state;
    switch (s.status.kind) {
      case 'loading':
        return skeleton();
      case 'error':
        return stateBlock(ICON_ALERT, s.status.title, s.status.message, true);
      case 'empty':
        return stateBlock(
          ICON_FOLDER,
          'No data yet',
          'Run gridlens export --public --out web/public/data, serve this folder, or open an export folder with the button above.',
          false,
        );
      case 'ready':
        return this.#controls() + this.#content();
    }
  }

  #controls(): string {
    const s = this.#state;
    const zoneTz = getZone(s.zone)?.timeZone;
    const tz = resolveTimeZone(s.tz, zoneTz);
    const range = s.view?.range;
    const first = s.days[0] ?? '';
    const last = s.days[s.days.length - 1] ?? '';
    const span = s.days.indexOf(s.to) - s.days.indexOf(s.from) + 1;
    const quick = QUICK_PERIODS.map((q) => ({ value: String(q.days), label: q.label }));
    const quickCurrent = s.from === first && s.to === last ? '0' : QUICK_PERIODS.some((q) => q.days === span) && s.to === last ? String(span) : '';
    const tzOptions = [
      { value: 'local', label: zoneTz === undefined ? 'Local' : `${s.zone} time` },
      { value: 'cet', label: 'CET' },
      { value: 'utc', label: 'UTC' },
    ];
    return (
      `<div class="card mb-4 flex flex-wrap items-end gap-x-5 gap-y-3 p-3 sm:p-4">` +
      `<label class="flex min-w-[12rem] flex-1 flex-col gap-1 sm:flex-none"><span class="text-xs font-medium t-2">Bidding zone</span>` +
      `<select id="zone" class="field">${s.zones.map((z) => `<option value="${esc(z)}"${z === s.zone ? ' selected' : ''}>${esc(z)} · ${esc(zoneName(z))}</option>`).join('')}</select></label>` +
      `<div class="flex flex-col gap-1"><span class="text-xs font-medium t-2">Delivery days (CET)</span><div class="flex flex-wrap items-center gap-2">` +
      // The two dates stay on one line, so the dash never dangles at the end of a wrapped row.
      `<div class="flex w-full min-w-0 items-center gap-2 sm:w-auto">` +
      `<input id="from" type="date" class="field min-w-0 flex-1 sm:w-[9.5rem] sm:flex-none" value="${esc(s.from)}" min="${esc(first)}" max="${esc(last)}" aria-label="First delivery day" />` +
      `<span class="t-3" aria-hidden="true">–</span>` +
      `<input id="to" type="date" class="field min-w-0 flex-1 sm:w-[9.5rem] sm:flex-none" value="${esc(s.to)}" min="${esc(first)}" max="${esc(last)}" aria-label="Last delivery day" />` +
      `</div>` +
      seg('quick', quick, quickCurrent, 'Quick period') +
      `</div></div>` +
      `<div class="flex flex-col gap-1"><span class="text-xs font-medium t-2">Times shown in</span>${seg('tz', tzOptions, s.tz, 'Time zone')}</div>` +
      `<p class="w-full text-xs t-3 sm:ml-auto sm:w-auto sm:self-center sm:text-right">${esc(tz === 'UTC' ? 'UTC' : `${tz.replace('_', ' ')}, ${offsetLabel(range?.start ?? Date.now(), tz)}`)}${dstNote(s.from, s.to, s.days)}</p>` +
      `</div>`
    );
  }

  #content(): string {
    const s = this.#state;
    const v = s.view;
    if (v === undefined) return s.viewError ? stateBlock(ICON_ALERT, 'The view could not be built', s.viewError, true) : contentSkeleton();
    const dim = s.viewLoading ? ' opacity-60 transition-opacity' : ' transition-opacity';
    const notices: string[] = [];
    if (v.failed.length > 0) {
      notices.push(`${v.failed.length} series could not be read and ${v.failed.length === 1 ? 'is' : 'are'} left out: ${esc(v.failed.slice(0, 3).map((f) => f.meta.key).join(', '))}${v.failed.length > 3 ? '…' : ''}`);
    }
    if (s.viewError) notices.push(esc(s.viewError));
    return (
      `<div class="${dim}">` +
      notices.map((n) => `<div class="mb-4 flex items-start gap-2 rounded-xl border px-4 py-3 text-sm" role="status" style="border-color:#f2a60066;background:#f2a6001a">${ICON_ALERT}<span class="t-1">${n}</span></div>`).join('') +
      `<div class="grid gap-4 lg:grid-cols-12">` +
      `<div class="lg:col-span-4 xl:col-span-3">${this.#mapCard(v)}</div>` +
      `<div class="flex min-w-0 flex-col gap-4 lg:col-span-8 xl:col-span-9">${this.#kpis(v)}${this.#priceCard(v)}</div>` +
      `</div>` +
      `<div class="mt-4 grid gap-4">${this.#heatCard(v)}</div>` +
      `<div class="mt-4 grid gap-4 xl:grid-cols-2">${this.#loadCard(v)}${this.#generationCard(v)}</div>` +
      `<div class="mt-4">${this.#flowsCard(v)}</div>` +
      `<div class="mt-4 grid gap-4 xl:grid-cols-5"><div class="xl:col-span-2 min-w-0">${this.#frequencyCard(v)}</div><div class="xl:col-span-3 min-w-0">${this.#coverageCard(v)}</div></div>` +
      `</div>`
    );
  }

  #mapCard(v: View): string {
    const s = this.#state;
    const unit = v.price?.unit ?? 'EUR/MWh';
    return card(
      'Overview',
      'Select a zone on the map',
      `<div class="mx-auto max-w-[18rem] lg:max-w-none">${tileMapSvg({ selected: s.zone, withData: new Set(s.zones), prices: v.zonePrices, unit, dark: s.dark })}</div><div class="mt-3">${tileLegend(v.zonePrices, unit)}</div>`,
    );
  }

  #kpis(v: View): string {
    const p = v.price;
    const l = v.load;
    const g = v.generation;
    const f = v.flows;
    const none = '–';
    const priceKpi = p && p.mean !== null ? kpi('Day-ahead price, mean', fmtNum(p.mean, 1), p.unit, `min ${fmtNum(p.min?.v ?? 0, 1)} · max ${fmtNum(p.max?.v ?? 0, 1)}`) : kpi('Day-ahead price, mean', none, '', 'no price data');
    const loadKpi = l && l.mean !== null ? kpi('Load, mean', fmtNum(l.mean / 1000, 1), 'GW', `peak ${fmtNum((l.peak?.v ?? 0) / 1000, 1)} GW`) : kpi('Load, mean', none, '', 'no load data');
    const renKpi =
      g && g.totalMWh > 0
        ? kpi('Renewable share', fmtNum((100 * g.renewableMWh) / g.totalMWh, 0), '%', `of ${fmtEnergy(g.totalMWh).value} ${fmtEnergy(g.totalMWh).unit} generated`)
        : kpi('Renewable share', none, '', 'no generation data');
    const net = f ? f.exportMWh - f.importMWh : 0;
    const netE = fmtEnergy(Math.abs(net));
    const flowKpi = f
      ? kpi(net >= 0 ? 'Net export' : 'Net import', netE.value, netE.unit, `${fmtEnergy(f.exportMWh).value} ${fmtEnergy(f.exportMWh).unit} out · ${fmtEnergy(f.importMWh).value} ${fmtEnergy(f.importMWh).unit} in`)
      : kpi('Net exchange', none, '', 'no flow data');
    return `<div class="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">${priceKpi}${loadKpi}${renKpi}${flowKpi}</div>`;
  }

  #priceCard(v: View): string {
    const p = v.price;
    if (p === undefined) return card('Day-ahead price', '', emptyBlock(`No day-ahead price for ${v.zone} in this period.`, 'h-64'));
    return card('Day-ahead price', `${esc(v.zone)} · ${esc(sourceName(p.source))} · ${esc(resolutionText(p.resolutions))} periods`, `<div class="chart" data-chart="price"></div>`);
  }

  #heatCard(v: View): string {
    const p = v.price;
    if (p === undefined) return '';
    if (v.days.length > MAX_HEAT_DAYS) return card('Price by hour', '', emptyBlock(`Pick ${MAX_HEAT_DAYS} days or fewer to see prices by hour.`, 'h-32'));
    const notes: string[] = [];
    if (p.heat.doubled.length > 0) notes.push(`On ${p.heat.doubled.map((d) => formatDeliveryDay(d, false)).join(', ')} the 02:00 hour occurs twice; its cell is the mean of both.`);
    if (p.heat.skipped.length > 0) notes.push(`On ${p.heat.skipped.map((d) => formatDeliveryDay(d, false)).join(', ')} the 02:00 hour does not exist.`);
    const height = Math.max(180, v.days.length * 26 + 80);
    return card(
      'Price by hour',
      `Hourly mean per CET delivery day${p.resolutions.includes('PT15M') ? ' (quarter-hours averaged)' : ''}`,
      `<div class="w-full" style="height:${height}px" data-chart="heat"></div>` + (notes.length ? `<p class="mt-2 text-xs t-3">${esc(notes.join(' '))}</p>` : ''),
    );
  }

  #loadCard(v: View): string {
    const l = v.load;
    if (l === undefined) return card('Load', '', emptyBlock(`No load data for ${v.zone} in this period.`, 'h-72'));
    const fc = l.forecastSource ? ` · forecast ${esc(sourceName(l.forecastSource))}` : '';
    return card('Load', `${esc(sourceName(l.source))}${fc}`, `<div class="chart" data-chart="load"></div>`);
  }

  #generationCard(v: View): string {
    const g = v.generation;
    if (g === undefined) return card('Generation by type', '', emptyBlock(`No generation data for ${v.zone} in this period.`, 'h-72'));
    const picker = g.sources.length > 1 ? seg('gen', g.sources.map((x) => ({ value: x, label: sourceName(x) })), g.source, 'Generation source') : '';
    const legend =
      `<div class="mt-3 flex flex-wrap gap-x-1 gap-y-1" role="group" aria-label="Generation types, click to hide or show">` +
      [...g.stack.layers]
        .reverse()
        .map(
          (l) =>
            `<button type="button" class="legend-item" data-layer="${esc(l.name)}" aria-pressed="true"><span class="legend-swatch" style="background:${esc(l.color)}"></span>${esc(l.name)}</button>`,
        )
        .join('') +
      `</div>`;
    return card('Generation by type', `${esc(sourceName(g.source))} · one source at a time, sources are not added`, `<div class="chart" data-chart="gen"></div>${legend}`, picker);
  }

  #flowsCard(v: View): string {
    const f = v.flows;
    if (f === undefined) return card('Cross-border flows', '', emptyBlock(`No cross-border flows for ${v.zone} in this period.`, 'h-56'));
    const sources = [...new Set(f.lines.map((l) => sourceName(l.source)))].join(', ');
    const height = Math.max(200, f.lines.length * 30 + 60);
    return card(
      'Cross-border flows',
      `Physical flows · ${esc(sources)} · positive = export from ${esc(v.zone)}`,
      `<div class="grid gap-4 lg:grid-cols-5">` +
        `<div class="lg:col-span-3 min-w-0"><h3 class="mb-1 text-xs font-medium t-2">Net position${f.net.some((p) => p.v === null) ? ' <span class="font-normal t-3">· gaps where a border has no data</span>' : ''}</h3><div class="chart" data-chart="flow"></div></div>` +
        `<div class="lg:col-span-2 min-w-0"><h3 class="mb-1 text-xs font-medium t-2">Energy per border, GWh</h3><div class="w-full" style="height:${height}px" data-chart="borders"></div></div>` +
        `</div>`,
    );
  }

  #frequencyCard(v: View): string {
    const f = v.frequency;
    if (f === undefined) return card('Grid frequency', '', emptyBlock(`No frequency data for the synchronous area of ${v.zone}.`, 'h-72'));
    const h = f.histogram;
    const stats = h.mean === null ? '' : ` · mean ${h.mean.toFixed(3)} Hz, range ${h.min!.toFixed(3)}–${h.max!.toFixed(3)} Hz`;
    return card('Grid frequency', `${esc(f.area)} synchronous area · ${esc(sourceName(f.source))}${esc(stats)}`, `<div class="chart" data-chart="freq"></div>`);
  }

  #coverageCard(v: View): string {
    const ds = this.#state.dataset!;
    const rows = v.coverage
      .map((r) => {
        const pct = Math.round(r.coverage * 100);
        const bar = `<span class="inline-block h-1.5 w-14 overflow-hidden rounded-full align-middle" style="background:var(--card-border)"><span class="block h-full rounded-full" style="width:${pct}%;background:${pct >= 95 ? '#00a888' : pct >= 50 ? '#d28e05' : '#eb6263'}"></span></span>`;
        return (
          `<tr><td class="t-1">${esc(seriesLabel(r))}</td><td class="t-2">${esc(sourceName(r.meta.source))}</td><td class="t-2">${esc(resolutionText(r.resolutions) || r.meta.resolution)}</td>` +
          `<td class="num t-2 tabular-nums">${fmtNum(r.points, 0)}</td><td class="num t-2 tabular-nums"><span class="mr-2">${pct} %</span>${bar}</td><td class="t-2">${esc(r.meta.licence.id)}</td></tr>`
        );
      })
      .join('');
    const hidden = ds.hidden.length;
    const foot =
      hidden > 0
        ? `<p class="mt-3 text-xs t-3">${hidden} series in this export ${hidden === 1 ? 'is' : 'are'} hidden: ${hidden === 1 ? 'its licence does' : 'their licences do'} not allow redistribution.</p>`
        : `<p class="mt-3 text-xs t-3">Every series in this export may be redistributed.</p>`;
    return card(
      'Data coverage',
      `Series of ${esc(v.zone)} in the selected period`,
      rows
        ? `<div class="-mx-4 overflow-x-auto sm:-mx-5"><table class="data w-full min-w-[36rem]"><thead><tr><th class="pl-4 sm:pl-5">Series</th><th>Source</th><th>Resolution</th><th class="num">Points</th><th class="num">Coverage</th><th>Licence</th></tr></thead><tbody>${rows}</tbody></table></div>${foot}`
        : emptyBlock('No series for this zone in the selected period.', 'h-40') + foot,
    );
  }

  #footer(): string {
    const s = this.#state;
    const shown = s.view?.shown ?? [];
    const items = attributions(shown)
      .map(
        (a) =>
          `<li class="flex flex-col gap-0.5 sm:flex-row sm:gap-2"><span class="t-1 font-medium">${esc(a.sources.map(sourceName).join(', '))}</span>` +
          `<span class="t-2">${esc(a.licence.attribution)} · ${a.licence.url ? `<a class="underline decoration-dotted underline-offset-2 hover:text-[var(--color-accent)]" href="${esc(a.licence.url)}" rel="noopener noreferrer" target="_blank">${esc(a.licence.id)}</a>` : esc(a.licence.id)}</span></li>`,
      )
      .join('');
    const generated = s.dataset?.manifest.generatedAt;
    return (
      `<footer class="mt-8 border-t pt-5 text-xs" style="border-color:var(--card-border)">` +
      (items
        ? `<h2 class="mb-2 font-semibold t-2 uppercase tracking-wide text-[0.6875rem]">Data sources and licences</h2><ul class="flex flex-col gap-1.5">${items}</ul>`
        : '') +
      `<p class="mt-4 t-3">gridlens reads published market and system data only. Times are stored in UTC; delivery days follow CET (Europe/Brussels).` +
      (generated ? ` Export written ${esc(new Date(generated).toISOString().slice(0, 16).replace('T', ' '))} UTC.` : '') +
      `</p></footer>`
    );
  }

  #disposeCharts(): void {
    for (const c of this.#charts.splice(0)) c.dispose();
    this.#genHost = undefined;
  }

  #renderCharts(): void {
    const s = this.#state;
    const v = s.view;
    this.#disposeCharts();
    if (v === undefined || s.status.kind !== 'ready') return;
    const ctx: ChartContext = {
      theme: readTheme(s.dark),
      timeZone: resolveTimeZone(s.tz, getZone(v.zone)?.timeZone),
      range: v.range,
      narrow: this.#narrow.matches,
    };
    const mount = (name: string, build: () => Parameters<ChartHost['set']>[0]): ChartHost | undefined => {
      const el = this.#root.querySelector<HTMLElement>(`[data-chart="${name}"]`);
      if (el === null) return undefined;
      const host = new ChartHost(el);
      host.set(build());
      this.#charts.push(host);
      return host;
    };
    if (v.price) {
      const price = v.price;
      mount('price', () => priceOption(ctx, price, v.zone));
      mount('heat', () => heatMapOption(ctx, price));
    }
    if (v.load) {
      const load = v.load;
      mount('load', () => loadOption(ctx, load));
    }
    if (v.generation) {
      const gen = v.generation;
      this.#genHost = mount('gen', () => generationOption(ctx, gen));
      // Charts are rebuilt on a width or theme change; keep the layers the user hid hidden.
      for (const b of this.#root.querySelectorAll<HTMLElement>('[data-layer][aria-pressed="false"]')) this.#genHost?.setSeriesVisible(b.dataset.layer!, false);
    }
    if (v.flows) {
      const flows = v.flows;
      mount('flow', () => flowOption(ctx, flows, v.zone));
      mount('borders', () => borderOption(ctx, flows, v.zone));
    }
    if (v.frequency) {
      const freq = v.frequency;
      mount('freq', () => frequencyOption(ctx, freq));
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------

function readSavedTheme(): string | undefined {
  try {
    return localStorage.getItem(THEME_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

/** A selector that finds the same control after a re-render. */
function focusKey(el: HTMLElement): string | undefined {
  if (el.id) return `#${CSS.escape(el.id)}`;
  for (const attr of ['data-zone', 'data-quick', 'data-tz', 'data-gen']) {
    const v = el.getAttribute(attr);
    if (v !== null) return `[${attr}="${CSS.escape(v)}"]`;
  }
  return undefined;
}

function noDataMessage(dataset: Dataset): string {
  if (dataset.manifest.series.length === 0) return 'The export holds no series. Fetch some data, then export again.';
  if (dataset.visible.length === 0) {
    return `All ${dataset.hidden.length} series in this export have licences that do not allow redistribution, so none is shown. Export with --public to include only redistributable series.`;
  }
  return 'No series of this export belongs to a known bidding zone.';
}

function dstNote(from: string, to: string, days: readonly string[]): string {
  const a = days.indexOf(from);
  const b = days.indexOf(to);
  if (a < 0 || b < 0) return '';
  const odd = days.slice(a, b + 1).filter((d) => deliveryDayHours(d) !== 24);
  if (odd.length === 0) return '';
  return esc(` · ${odd.map((d) => `${formatDeliveryDay(d, false)}`).join(', ')}`);
}

function stateBlock(iconSvg: string, title: string, message: string, retry: boolean): string {
  return (
    `<div class="card flex flex-col items-center px-6 py-16 text-center" role="${retry ? 'alert' : 'status'}">` +
    `<div class="mb-4 flex h-11 w-11 items-center justify-center rounded-full t-2" style="background:var(--app-bg)">${iconSvg}</div>` +
    `<h1 class="text-lg font-semibold t-1">${esc(title)}</h1>` +
    `<p class="mt-2 max-w-md text-sm t-2">${esc(message)}</p>` +
    `<div class="mt-6 flex gap-2">${retry ? '<button type="button" class="btn" data-action="retry">Reload</button>' : ''}<button type="button" class="btn" data-action="open">${ICON_FOLDER}Open export folder</button></div>` +
    `</div>`
  );
}

function skeleton(): string {
  return `<div class="card mb-4 flex flex-wrap gap-4 p-4"><div class="skeleton h-9 w-48"></div><div class="skeleton h-9 w-80"></div><div class="skeleton h-9 w-40"></div></div>${contentSkeleton()}`;
}

function contentSkeleton(): string {
  const box = (h: string): string => `<div class="card p-5"><div class="skeleton mb-4 h-4 w-40"></div><div class="skeleton ${h} w-full"></div></div>`;
  return (
    `<div class="grid gap-4 lg:grid-cols-12" aria-label="Loading">` +
    `<div class="lg:col-span-4 xl:col-span-3">${box('h-96')}</div>` +
    `<div class="flex flex-col gap-4 lg:col-span-8 xl:col-span-9"><div class="grid grid-cols-2 gap-4 xl:grid-cols-4">${'<div class="card p-4"><div class="skeleton h-3 w-24"></div><div class="skeleton mt-3 h-7 w-20"></div></div>'.repeat(4)}</div>${box('h-72')}</div>` +
    `</div>`
  );
}
