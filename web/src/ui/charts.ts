/**
 * ECharts setup and the option builders of every chart. Only the chart types and components in use are imported.
 *
 * Time axes: x values are true UTC instants (`useUTC: true`, so ECharts never applies the browser's zone). Ticks and
 * labels are computed in the selected display zone by `axisTicks` and passed as custom values, so a 25-hour day shows
 * 02:00 twice and a 23-hour day skips it, as the clock on the wall does.
 */
import { BarChart, HeatmapChart, LineChart } from 'echarts/charts';
import { GridComponent, LegendComponent, MarkLineComponent, TooltipComponent, VisualMapComponent } from 'echarts/components';
import * as echarts from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsCoreOption } from 'echarts/core';
import type { Interval } from '../../../src/core/time.js';
import { SEQUENTIAL_BLUE, SERIES_PALETTE } from '../data/labels.js';
import { stepPoints, type Period } from '../data/prepare.js';
import { axisTicks, formatClock, formatDateTime, formatDeliveryDay, formatDay } from '../data/time.js';
import type { FlowSummary, FrequencySummary, GenerationSummary, LoadSummary, PriceSummary } from '../data/view.js';
import { esc, fmtAxis, fmtNum } from './format.js';

echarts.use([LineChart, BarChart, HeatmapChart, GridComponent, TooltipComponent, LegendComponent, VisualMapComponent, MarkLineComponent, CanvasRenderer]);

export interface Theme {
  dark: boolean;
  text1: string;
  text2: string;
  text3: string;
  grid: string;
  axis: string;
  surface: string;
  tooltipBg: string;
  series: readonly string[];
  exportColor: string;
  importColor: string;
}

export function readTheme(dark: boolean): Theme {
  return dark
    ? {
        dark,
        text1: '#eceef2',
        text2: '#a3aab5',
        text3: '#737b87',
        grid: '#232934',
        axis: '#3a4250',
        surface: '#161a21',
        tooltipBg: '#1e232c',
        series: SERIES_PALETTE.dark,
        exportColor: SERIES_PALETTE.dark[0],
        importColor: SERIES_PALETTE.dark[7],
      }
    : {
        dark,
        text1: '#171a1f',
        text2: '#5c6470',
        text3: '#8a919c',
        grid: '#edf0f4',
        axis: '#cfd5de',
        surface: '#ffffff',
        tooltipBg: '#ffffff',
        series: SERIES_PALETTE.light,
        exportColor: SERIES_PALETTE.light[0],
        importColor: SERIES_PALETTE.light[7],
      };
}

export interface ChartContext {
  theme: Theme;
  timeZone: string;
  range: Interval;
  /** Narrow screens get fewer ticks and tighter grids. */
  narrow: boolean;
}

/** A mounted chart that follows its container's size. */
export class ChartHost {
  #chart: echarts.ECharts | undefined;
  readonly #observer: ResizeObserver;

  constructor(readonly el: HTMLElement) {
    this.#observer = new ResizeObserver(() => this.#chart?.resize());
    this.#observer.observe(el);
  }

  set(option: EChartsCoreOption): void {
    if (this.#chart === undefined) this.#chart = echarts.init(this.el, undefined, { renderer: 'canvas' });
    this.#chart.setOption(option, { notMerge: true });
  }

  /** Shows or hides one series by name, for a legend drawn outside the chart. */
  setSeriesVisible(name: string, visible: boolean): void {
    this.#chart?.dispatchAction({ type: visible ? 'legendSelect' : 'legendUnSelect', name });
  }

  dispose(): void {
    this.#observer.disconnect();
    this.#chart?.dispose();
    this.#chart = undefined;
  }
}

function baseText(ctx: ChartContext): Record<string, unknown> {
  return { fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif', color: ctx.theme.text2, fontSize: 11 };
}

function tooltipStyle(ctx: ChartContext): Record<string, unknown> {
  return {
    backgroundColor: ctx.theme.tooltipBg,
    borderColor: ctx.theme.axis,
    borderWidth: 1,
    padding: [8, 10],
    textStyle: { color: ctx.theme.text1, fontSize: 12 },
    extraCssText: 'box-shadow:0 4px 16px rgba(0,0,0,.18);border-radius:8px;',
    confine: true,
  };
}

function timeAxis(ctx: ChartContext): Record<string, unknown> {
  const ticks = axisTicks(ctx.range.start, ctx.range.end, ctx.timeZone, ctx.narrow ? 4 : 8);
  const labels = new Map(ticks.map((t) => [t.t, t]));
  const values = ticks.map((t) => t.t);
  return {
    type: 'time',
    min: ctx.range.start,
    max: ctx.range.end,
    axisLine: { lineStyle: { color: ctx.theme.axis } },
    axisTick: { show: true, customValues: values, lineStyle: { color: ctx.theme.axis } },
    splitLine: { show: true, lineStyle: { color: ctx.theme.grid } },
    axisLabel: {
      customValues: values,
      hideOverlap: true,
      color: ctx.theme.text2,
      fontSize: 11,
      formatter: (v: number) => {
        const tick = labels.get(v);
        if (tick === undefined) return formatClock(v, ctx.timeZone);
        return tick.major ? `{major|${tick.label}}` : tick.label;
      },
      rich: { major: { fontWeight: 600, color: ctx.theme.text1, fontSize: 11 } },
    },
    axisPointer: { label: { show: false } },
  };
}

function valueAxis(ctx: ChartContext, unit: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'value',
    name: unit,
    nameTextStyle: { color: ctx.theme.text3, fontSize: 11, align: 'left', padding: [0, 0, 0, -28] },
    axisLabel: { color: ctx.theme.text2, fontSize: 11, formatter: fmtAxis },
    splitLine: { lineStyle: { color: ctx.theme.grid } },
    axisLine: { show: false },
    axisTick: { show: false },
    scale: true,
    ...extra,
  };
}

function grid(ctx: ChartContext, legend: boolean): Record<string, unknown> {
  return { left: ctx.narrow ? 44 : 56, right: ctx.narrow ? 12 : 20, top: legend ? 44 : 32, bottom: 28, containLabel: false };
}

function legendStyle(ctx: ChartContext): Record<string, unknown> {
  return { top: 0, left: 0, type: 'scroll', icon: 'roundRect', itemWidth: 12, itemHeight: 8, itemGap: 14, textStyle: { color: ctx.theme.text2, fontSize: 12 }, pageTextStyle: { color: ctx.theme.text2 } };
}

/** Line series data from periods, drawn as steps: a value holds for its whole period. */
function stepSeries(periods: readonly Period[]): [number, number | null, number][] {
  return stepPoints(periods);
}

/** The period start of a hovered step point: the third field of `stepPoints`. */
function periodStart(value: unknown): number {
  return Array.isArray(value) ? Number(value[2] ?? value[0]) : Number(value);
}

function axisTooltipHeader(ctx: ChartContext, params: unknown): string {
  const first = (Array.isArray(params) ? params[0] : params) as { value?: unknown; axisValue?: number } | undefined;
  const t = first?.value !== undefined ? periodStart(first.value) : Number(first?.axisValue);
  return `<div style="color:${ctx.theme.text2};font-size:11px;margin-bottom:4px">${esc(formatDateTime(t, ctx.timeZone))}</div>`;
}

function dot(color: string): string {
  return `<span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${color};margin-right:6px"></span>`;
}

function row(color: string, name: string, value: string): string {
  return `<div style="display:flex;justify-content:space-between;gap:16px;line-height:1.6"><span>${dot(color)}${esc(name)}</span><b style="font-weight:600">${esc(value)}</b></div>`;
}

export function priceOption(ctx: ChartContext, price: PriceSummary, zone: string): EChartsCoreOption {
  const color = ctx.theme.series[0]!;
  return {
    useUTC: true,
    animation: false,
    textStyle: baseText(ctx),
    grid: grid(ctx, false),
    tooltip: {
      trigger: 'axis',
      ...tooltipStyle(ctx),
      axisPointer: { type: 'line', lineStyle: { color: ctx.theme.text3 } },
      formatter: (params: { value: [number, number | null, number] }[]) => {
        const v = params[0]?.value[1];
        return axisTooltipHeader(ctx, params) + row(color, `${zone} day-ahead`, v === null || v === undefined ? 'no data' : `${fmtNum(v, 2)} ${price.unit}`);
      },
    },
    xAxis: timeAxis(ctx),
    yAxis: valueAxis(ctx, price.unit),
    series: [
      {
        type: 'line',
        name: `${zone} day-ahead`,
        step: 'end',
        showSymbol: false,
        connectNulls: false,
        lineStyle: { width: 2, color },
        itemStyle: { color },
        areaStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: `${color}33` }, { offset: 1, color: `${color}00` }]), origin: 'start' },
        data: stepSeries(price.periods),
        markLine:
          price.mean === null
            ? undefined
            : {
                silent: true,
                symbol: 'none',
                lineStyle: { color: ctx.theme.text3, type: 'dashed', width: 1 },
                label: { formatter: `mean ${fmtNum(price.mean, 1)}`, color: ctx.theme.text2, fontSize: 11, position: 'insideEndTop' },
                data: [{ yAxis: price.mean }],
              },
      },
    ],
  };
}

export function heatMapOption(ctx: ChartContext, price: PriceSummary): EChartsCoreOption {
  const heat = price.heat;
  const hours = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0'));
  const dayLabels = heat.days.map((d) => formatDeliveryDay(d, false));
  const ramp = ctx.theme.dark ? [...SEQUENTIAL_BLUE].reverse() : [...SEQUENTIAL_BLUE];
  return {
    animation: false,
    textStyle: baseText(ctx),
    grid: { left: ctx.narrow ? 92 : 110, right: 12, top: 8, bottom: 64 },
    tooltip: {
      ...tooltipStyle(ctx),
      formatter: (p: { value: [number, number, number | null] }) => {
        const [h, r, v] = p.value;
        const day = heat.days[r]!;
        const note = h === 2 && heat.doubled.includes(day) ? '<div style="color:' + ctx.theme.text2 + ';font-size:11px">Mean of both 02:00 hours (clocks go back)</div>' : '';
        const skipped = h === 2 && heat.skipped.includes(day) ? 'hour skipped (clocks go forward)' : 'no data';
        return `<div style="color:${ctx.theme.text2};font-size:11px;margin-bottom:4px">${esc(formatDeliveryDay(day))}, ${hours[h]}:00–${String((h + 1) % 24).padStart(2, '0')}:00 CET</div>${v === null ? esc(skipped) : `<b>${fmtNum(v, 2)} ${esc(price.unit)}</b>`}${note}`;
      },
    },
    xAxis: {
      type: 'category',
      data: hours,
      splitArea: { show: false },
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: ctx.theme.text2, fontSize: 10, interval: ctx.narrow ? 3 : 1 },
    },
    yAxis: {
      type: 'category',
      data: dayLabels,
      inverse: true,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: ctx.theme.text2, fontSize: 11 },
    },
    visualMap: {
      type: 'continuous',
      min: heat.min ?? 0,
      max: heat.max ?? 1,
      calculable: false,
      orient: 'horizontal',
      left: 'center',
      bottom: 0,
      itemHeight: ctx.narrow ? 160 : 240,
      itemWidth: 10,
      precision: 0,
      text: [`${fmtNum(heat.max ?? 0, 0)} ${price.unit}`, `${fmtNum(heat.min ?? 0, 0)}`],
      textStyle: { color: ctx.theme.text2, fontSize: 11 },
      inRange: { color: ramp },
    },
    series: [
      {
        type: 'heatmap',
        data: heat.cells.map(([h, r, v]) => ({ value: [h, r, v], itemStyle: v === null ? { color: 'transparent', borderColor: ctx.theme.grid, borderWidth: 1 } : undefined })),
        itemStyle: { borderColor: ctx.theme.surface, borderWidth: 2, borderRadius: 3 },
        emphasis: { itemStyle: { borderColor: ctx.theme.text1, borderWidth: 1 } },
      },
    ],
  };
}

export function loadOption(ctx: ChartContext, load: LoadSummary): EChartsCoreOption {
  const [c1, c2] = [ctx.theme.series[0]!, ctx.theme.series[1]!];
  const series: Record<string, unknown>[] = [];
  if (load.actual.length > 0) {
    series.push({ type: 'line', name: 'Actual', step: 'end', showSymbol: false, lineStyle: { width: 2, color: c1 }, itemStyle: { color: c1 }, data: stepSeries(load.actual) });
  }
  if (load.forecast.length > 0) {
    series.push({ type: 'line', name: 'Day-ahead forecast', step: 'end', showSymbol: false, lineStyle: { width: 2, color: c2, type: [6, 4] }, itemStyle: { color: c2 }, data: stepSeries(load.forecast) });
  }
  const legend = series.length > 1;
  return {
    useUTC: true,
    animation: false,
    textStyle: baseText(ctx),
    grid: grid(ctx, legend),
    legend: legend ? legendStyle(ctx) : undefined,
    tooltip: {
      trigger: 'axis',
      ...tooltipStyle(ctx),
      axisPointer: { type: 'line', lineStyle: { color: ctx.theme.text3 } },
      formatter: (params: { seriesName: string; color: string; value: [number, number | null, number] }[]) =>
        axisTooltipHeader(ctx, params) + params.map((p) => row(p.color, p.seriesName, p.value[1] === null ? 'no data' : `${fmtNum(p.value[1], 0)} ${load.unit}`)).join(''),
    },
    xAxis: timeAxis(ctx),
    yAxis: valueAxis(ctx, load.unit),
    series,
  };
}

export function generationOption(ctx: ChartContext, gen: GenerationSummary): EChartsCoreOption {
  const { times, layers } = gen.stack;
  // Each layer holds its value until the next time; a closing point at the range end draws the last period.
  const end = Math.min(ctx.range.end, gen.stack.end ?? ctx.range.start);
  const unit = 'MW';
  return {
    useUTC: true,
    animation: false,
    textStyle: baseText(ctx),
    grid: grid(ctx, false),
    // The legend is HTML below the chart (it wraps on a phone); this hidden one only lets it toggle series.
    legend: { show: false, data: layers.map((l) => l.name) },
    tooltip: {
      trigger: 'axis',
      ...tooltipStyle(ctx),
      axisPointer: { type: 'line', lineStyle: { color: ctx.theme.text3 } },
      formatter: (params: { seriesName: string; color: string; value: [number, number | null] }[]) => {
        const items = [...params].reverse().filter((p) => p.value[1] !== null && p.value[1] !== 0);
        const total = items.reduce((s, p) => s + Math.max(0, p.value[1] ?? 0), 0);
        return (
          axisTooltipHeader(ctx, params) +
          items.map((p) => row(p.color, p.seriesName, `${fmtNum(p.value[1]!, 0)} ${unit}`)).join('') +
          `<div style="border-top:1px solid ${ctx.theme.grid};margin-top:4px;padding-top:4px">${row('transparent', 'Total', `${fmtNum(total, 0)} ${unit}`)}</div>`
        );
      },
    },
    xAxis: timeAxis(ctx),
    yAxis: valueAxis(ctx, unit, { scale: false }),
    series: layers.map((l) => ({
      type: 'line',
      name: l.name,
      stack: 'generation',
      stackStrategy: 'samesign',
      step: 'end',
      showSymbol: false,
      lineStyle: { width: 0 },
      itemStyle: { color: l.color },
      areaStyle: { color: l.color, opacity: 0.92 },
      emphasis: { focus: 'series' },
      data: [...times.map((t, i) => [t, l.values[i] ?? null]), [end, l.values[l.values.length - 1] ?? null]],
    })),
  };
}

export function flowOption(ctx: ChartContext, flows: FlowSummary, zone: string): EChartsCoreOption {
  const color = ctx.theme.series[0]!;
  return {
    useUTC: true,
    animation: false,
    textStyle: baseText(ctx),
    grid: grid(ctx, false),
    tooltip: {
      trigger: 'axis',
      ...tooltipStyle(ctx),
      axisPointer: { type: 'line', lineStyle: { color: ctx.theme.text3 } },
      formatter: (params: { value: [number, number | null, number] }[]) => {
        const p = params[0];
        if (p === undefined) return '';
        const t = p.value[2];
        const v = p.value[1];
        const lines = flows.lines
          .map((l) => ({ l, v: l.periods.find((q) => q.t <= t && t < q.end)?.v ?? null }))
          .filter((x) => x.v !== null)
          .sort((a, b) => Math.abs(b.v!) - Math.abs(a.v!))
          .map((x) => row(x.v! >= 0 ? ctx.theme.exportColor : ctx.theme.importColor, `${zone} → ${x.l.neighbour}`, `${fmtNum(x.v!, 0)} MW`))
          .join('');
        return (
          axisTooltipHeader(ctx, params) +
          row(color, 'Net position', v === null ? 'incomplete' : `${v >= 0 ? '+' : ''}${fmtNum(v, 0)} MW`) +
          `<div style="border-top:1px solid ${ctx.theme.grid};margin-top:4px;padding-top:4px;font-size:11px">${lines}</div>`
        );
      },
    },
    xAxis: timeAxis(ctx),
    yAxis: valueAxis(ctx, 'MW', { scale: false }),
    series: [
      {
        type: 'line',
        name: 'Net position',
        step: 'end',
        showSymbol: false,
        lineStyle: { width: 2, color },
        itemStyle: { color },
        areaStyle: { color: `${color}26` },
        data: stepSeries(flows.net),
        markLine: { silent: true, symbol: 'none', lineStyle: { color: ctx.theme.axis, width: 1, type: 'solid' }, label: { show: false }, data: [{ yAxis: 0 }] },
      },
    ],
  };
}

export function borderOption(ctx: ChartContext, flows: FlowSummary, zone: string): EChartsCoreOption {
  const lines = [...flows.lines].sort((a, b) => b.exportMWh - b.importMWh - (a.exportMWh - a.importMWh));
  return {
    animation: false,
    textStyle: baseText(ctx),
    grid: { left: 64, right: 16, top: 32, bottom: 24 },
    legend: { ...legendStyle(ctx), data: ['Export', 'Import'] },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow', shadowStyle: { color: ctx.theme.grid } },
      ...tooltipStyle(ctx),
      formatter: (params: { dataIndex: number }[]) => {
        const l = lines[params[0]?.dataIndex ?? 0];
        if (l === undefined) return '';
        const net = l.exportMWh - l.importMWh;
        return (
          `<div style="color:${ctx.theme.text2};font-size:11px;margin-bottom:4px">${esc(zone)} ↔ ${esc(l.neighbour)}</div>` +
          row(ctx.theme.exportColor, 'Export', `${fmtNum(l.exportMWh / 1000, 1)} GWh`) +
          row(ctx.theme.importColor, 'Import', `${fmtNum(l.importMWh / 1000, 1)} GWh`) +
          row('transparent', 'Net', `${net >= 0 ? '+' : ''}${fmtNum(net / 1000, 1)} GWh`) +
          `<div style="color:${ctx.theme.text3};font-size:11px;margin-top:4px">Mean ${fmtNum(l.meanMw ?? 0, 0)} MW${l.reversed ? ', from the reverse series' : ''}</div>`
        );
      },
    },
    xAxis: valueAxis(ctx, '', { scale: false, axisLabel: { color: ctx.theme.text2, fontSize: 11, formatter: (v: number) => `${fmtNum(v / 1000, 0)}` } }),
    yAxis: {
      type: 'category',
      data: lines.map((l) => l.neighbour),
      inverse: true,
      axisLine: { lineStyle: { color: ctx.theme.axis } },
      axisTick: { show: false },
      axisLabel: { color: ctx.theme.text1, fontSize: 12, fontWeight: 500 },
    },
    series: [
      { type: 'bar', name: 'Export', stack: 'b', barMaxWidth: 14, itemStyle: { color: ctx.theme.exportColor, borderRadius: [0, 4, 4, 0] }, data: lines.map((l) => l.exportMWh) },
      { type: 'bar', name: 'Import', stack: 'b', barMaxWidth: 14, itemStyle: { color: ctx.theme.importColor, borderRadius: [4, 0, 0, 4] }, data: lines.map((l) => -l.importMWh) },
    ],
  };
}

export function frequencyOption(ctx: ChartContext, f: FrequencySummary): EChartsCoreOption {
  const color = ctx.theme.series[0]!;
  const h = f.histogram;
  const decimals = h.width < 0.01 ? 3 : 2;
  return {
    animation: false,
    textStyle: baseText(ctx),
    grid: { left: ctx.narrow ? 44 : 56, right: 16, top: 28, bottom: 40 },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow', shadowStyle: { color: ctx.theme.grid } },
      ...tooltipStyle(ctx),
      formatter: (params: { dataIndex: number }[]) => {
        const b = h.bins[params[0]?.dataIndex ?? 0];
        if (b === undefined) return '';
        return `<div style="color:${ctx.theme.text2};font-size:11px;margin-bottom:4px">${b.from.toFixed(decimals)}–${b.to.toFixed(decimals)} Hz</div><b>${fmtNum(b.count, 0)}</b> samples (${fmtNum((100 * b.count) / h.total, 1)} %)`;
      },
    },
    xAxis: {
      type: 'category',
      data: h.bins.map((b) => b.from.toFixed(decimals)),
      name: 'Hz',
      nameLocation: 'end',
      nameTextStyle: { color: ctx.theme.text3, fontSize: 11 },
      axisLine: { lineStyle: { color: ctx.theme.axis } },
      axisTick: { show: false },
      axisLabel: { color: ctx.theme.text2, fontSize: 11, hideOverlap: true },
    },
    yAxis: valueAxis(ctx, 'samples', { scale: false }),
    series: [
      {
        type: 'bar',
        barCategoryGap: '12%',
        itemStyle: { color, borderRadius: [4, 4, 0, 0] },
        data: h.bins.map((b) => ({ value: b.count, itemStyle: { color: Math.abs((b.from + b.to) / 2 - 50) < 0.0201 ? color : `${color}99` } })),
      },
    ],
  };
}

export { formatDay };
