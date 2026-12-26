# <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nestrix-js/nestrix/main/docs/images/logo-dark.svg"><img src="https://raw.githubusercontent.com/nestrix-js/nestrix/main/docs/images/logo-light.svg" width="30" height="30" alt=""></picture> @nestrix-js/ui

The prebuilt dashboard for [`@nestrix-js/nestjs`](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/README.md): a static single-page app (React, hash routing) that shows a Nest application's overview, recent requests, route details, trace waterfalls with their log lines, error groups, per-route statistics and latency histograms, classes, the app map, dependencies, slow queries, the process runtime and an on-demand CPU profiler. The same build is served by the standalone server, which adds Logs, Metrics, SLOs, Alerts and Settings pages.

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nestrix-js/nestrix/main/docs/images/overview-dark.webp"><img src="https://raw.githubusercontent.com/nestrix-js/nestrix/main/docs/images/overview-light.webp" alt="The Overview: a failing route, a repeated query and a slow route, then where the time goes"></picture>

You do not import this package. Install it next to `@nestrix-js/nestjs`, at the same version, and `NestrixModule` finds it and serves it from inside your application:

```bash
pnpm add @nestrix-js/ui
```

How the dashboard is opened, secured and limited is documented in the [Dashboard section of the `@nestrix-js/nestjs` README](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md#dashboard).

## What is in the package

- **No runtime dependencies.** Everything the app uses (React, TanStack Router, Query, Table and Virtual, Tailwind, uPlot, the self-hosted Instrument Sans and Geist Mono fonts) is bundled at build time. `package.json` has no `dependencies`.
- **Files only.** `dist/` holds `index.html`, hashed files under `dist/assets/`, `manifest.json` (every file in `dist/`, with its path, size, SHA-256 and content type; only `index.html` and `assets/` are served) and `THIRD_PARTY_NOTICES.txt`. The Node entry (`dist/index.js`) exports two URLs, `dashboardDirectory` and `manifestUrl`, and runs no code beyond that.
- **No inline script or style.** The app runs under a strict Content-Security-Policy (`default-src 'none'; script-src 'self'; style-src 'self'; ...`) that `@nestrix-js/nestjs` sets on every dashboard response.
- **Size.** About 1.1 MB unpacked at `0.14.0` (`npm pack --dry-run`), against a budget of 1.25 MB checked by `scripts/check-size.mjs`.

## How `@nestrix-js/nestjs` uses it

`@nestrix-js/ui` is an optional peer dependency of `@nestrix-js/nestjs`. The module locates it when the Nest application is constructed, reads `manifest.json` and every listed file into memory at `onModuleInit`, and registers one exact route per file with the HTTP adapter. `index.html` is filled in per request with the dashboard's base path and a JSON config block. Source maps, type declarations, the Node entry and the notices file are not served.

The API the app reads is served by `@nestrix-js/nestjs`, not by this package. The app is built against the query-API types in the private `packages/protocol`.

## Design rules and the kit

Every page is built from the kit in `app/components/kit/` (import from `@/components/kit`, or a file in it). The Overview and the route detail page show the look. Do not write one-off cards, tiles or charts in a page: add to the kit.

### The rules

1. **One page header**: `PageHeader` with the title, one line saying what the page answers (no trailing period), the source ("counted before sampling" or "from sampled traces"), and on the right the page's controls. The header says the source once: a card or tile whose source line is the same words leaves them out (`withoutPageSource`), and one that differs ("estimated from sampled traces" on a counted page) keeps its line. The one explanatory paragraph under a header is `PageNote`, never a bordered box.
2. **A KPI strip first** where the page is about its numbers (the Requests page starts with the list and a single request with its waterfall): three to five `StatTile`s in a `KpiStrip`. Never invent a change the API does not give: omit `delta` (or pass `"—"`: nothing is drawn, and `deltaTitle` becomes the tooltip of the label). A bare dash in a tile corner or a "change" column says nothing, so a table drops the column when no row has a change.
3. **Charts before tables.** Answer the page's main question with a chart; put the table below for detail.
4. **Tables**: `BarCell` for a value with a proportional bar, `Chip` for statuses (with words), monospace for numbers, routes, statements and ids, numbers right-aligned, sticky header (`containerClassName="max-h-[70vh]"` on `DataTable`), row hover, and the whole row clickable (`onRowClick`) when it opens something, with a real link kept inside the row.
5. **Colour** only from the tokens in `app/styles.css` (add a token there with light and dark values when needed). Worse is destructive or warning, better is success, neutral is muted. An arrow follows the sign and the colour says good or bad. Text must keep 4.5:1 contrast on its background in both themes: use `text-destructive-text`, `text-warning-text` and `text-info` for text, not `--destructive` or `--warning`.
   - **Chart colours** (`--chart-1` to `--chart-5`, `--chart-neutral`) are a categorical palette with no red or green: red and green mean bad and good and are never a series colour. A series has the same colour on every page: p50 `--chart-1`, p95 `--chart-4`, p99 `--chart-5` (`PERCENTILE_COLOR` in `kit/series-colors.ts`), the previous window dashed `--muted-foreground`. An amount (a `BarCell`, a bar in `BarChart`) is `--chart-1`; it is red or green only through an explicit tone (`BarCell tone="worse"`, a `--destructive` segment). Stacked fills are opaque, so a legend swatch is the colour on the chart. What a time was spent on (database, outgoing HTTP, your code) has one label and one colour on every page: `TIME_KINDS` and `CATEGORY_BG` in `kit/category-style.ts`. Graphics keep 3:1 against the page in both themes, and the three percentile colours stay apart under simulated colour blindness (the numbers are in `styles.css`).
6. **States**: `SkeletonKpiStrip`, `SkeletonChart`, `SkeletonList` or `DataTableSkeleton` while loading (shaped like the content, no spinners); `EmptyState` says how to get data; `ErrorState` says what failed and offers "Try again".
7. **Phone width (390 px)**: no horizontal page scroll. The section menu is folded behind its button, tables scroll inside their card, KPI strips are two columns on a phone.
8. **Accessibility**: real buttons and links, a label on every icon button, `role="img"` and an `aria-label` that states the takeaway on every chart, keyboard focus visible (the base layer in `styles.css` outlines anything focusable).
9. **No new runtime dependency**, and the package stays under its 1.25 MB budget (`scripts/check-size.mjs`).
10. **Tests**: keep unit and Playwright tests passing; add a screenshot pair per page, `p14-<page>-dark.png` and `p14-<page>-light.png` (and `p14-<page>-phone.png` where phone layout matters), written to `packages/ui/test-results/` by a Playwright test (see `e2e/p14-kit.pw.ts`); run `pnpm build && pnpm --filter e2e test` as well.

### Forms, popovers and confirmations

Built from `kit/form.tsx` and `components/ui/` (round 3):

- **`FormPanel`** is the frame of a create or edit form: a real `<form noValidate>` (Enter submits, the page's CSP forbids posting, so the submit handler uses `fetch`), a title, "* required", focus on the first field when it opens, Esc cancels, and focus returns to the button that opened it (`returnFocusTo`). **`FormField`** is a label (a CSS `*` marks a required field; an optional one says "optional" in its label), a hint, and a validation message in `text-destructive-text` under the control, with `role="alert"`, `aria-invalid` and `aria-describedby`. A check that fails names the field (`toRequest` returns `field`), the message shows under it and the field takes focus; a server refusal shows in a **`FormProblem`** above the buttons. **`FormActions`**: one primary (submit) first, then Cancel.
- Put units in the label ("Threshold (ms)") and what a value means in the hint ("99.9 allows 0.1% of requests to be bad").
- **`ConfirmAction`** is every delete or revoke: the trigger names its target for a screen reader ("Delete Checkout availability"), turns into a labelled group with a red confirm button and Keep, focus goes to Keep, Esc backs out. There is no modal dialog in the dashboard.
- **`Checkbox`** (`kit/form.tsx`) is the one checkbox: a native `<input type="checkbox">` with its label (`appearance-none`, a theme border and fill, an inline-SVG tick, a focus ring); do not write a bare `<input type="checkbox">`. A note that appears after something the person did (for example the alert threshold reset when the metric changes, `thresholdForMetric` in `alerts-format.ts`) goes in `FormField`'s `hintLive`, which is `role="status"` and part of `aria-describedby`.
- **`Select`** (`components/ui/select.tsx`) is the one native select (`size="sm"` in toolbars); do not write a `<select>` with its own classes.
- **Popovers** (`PopoverContent`) are at most the viewport wide and as tall as the space left, and scroll inside. A faceted filter marks the selected option (tick, `aria-selected`, a tinted row), takes Enter on the first match and closes on choosing.

### The components

| Component | One line |
|---|---|
| `PageHeader` | `<PageHeader title="Requests" description="Every request, newest first" source="traces" controls={<SegmentedControl .../>} />` |
| `Section` | `<Section title="Latency" description="p50, p95, p99" source="from sampled traces" testId="card-latency" actions={...}>...</Section>`; `flush` lets a table touch the edges |
| `StatTile`, `KpiStrip` | `<KpiStrip columns={4}><StatTile testId="kpi-p95" label="p95" value="286" unit="ms" delta="+12%" deltaTone="worse" series={[...]} source="..." /></KpiStrip>` |
| `Delta` | `<Delta text="+12%" tone="worse" />` (the text carries the sign; "—" is unknown and draws nothing) |
| `PageNote` | `<PageNote testId="map-note">The map is built from sampled traces ...</PageNote>`: the one explanatory paragraph of a page |
| `Chip` | `<Chip tone="warn" icon={<Icon />}>404</Chip>`; tones `worse`, `better`, `neutral`, `info`, `warn`; always put words in it |
| `SourceLabel` | `<SourceLabel kind="traces" />` or `<SourceLabel>5xx or thrown</SourceLabel>`; `SOURCE_TEXT` has the standard wording |
| `Sparkline` | `<Sparkline values={[...]} label="Errors per bucket" />`: red bars, scaled to the largest |
| `TrendLine` | `<TrendLine values={[...]} color="--chart-1" label="p95 over the window" area stretch />` |
| `AreaChart` | `<AreaChart series={[{ id, label, color: "--chart-1", values }]} previous={[...]} markers={[...]} fromUnixMs toUnixMs format={formatDuration} label="..." stacked />` (SVG, lines or stacked areas, the previous window as a dashed grey line, vertical markers, two to four labelled gridlines, `integer` for counts, HH:mm ticks with dates only across midnight) |
| `BarChart` | `<BarChart items={[{ key, label, segments: [{ value }, { value: errors, color: "--destructive" }] }]} orientation="horizontal" label="..." />`; vertical for buckets over time, horizontal for rankings |
| `Donut`, `DonutLegend` | `<Donut slices={donutSlices(items, DONUT_RADIUS)} testId="donut-x" label="...">centre text</Donut>` and `<DonutLegend items={[{ key, label, color, value }]} />` |
| `Heatmap` | `<Heatmap rows={days} columns={hours} values={grid} label="..." />` (intensity from `heatLevel`) |
| `ScoreRing` | `<ScoreRing score={72} color="--warning" label="Health score 72 of 100" />`; `text` replaces the number inside |
| `BudgetRing` | `views/slos/budget-ring.tsx`: an SLO's error-budget ring on the Overview and SLOs pages; an overspent budget reads "−150%" and "over budget" in the danger colour |
| `BarCell` | `<BarCell value={ms} max={slowest} label="245 ms" />` in a table cell; `--chart-1` unless `tone="worse"` or `"better"` |
| `SegmentedControl` | `<SegmentedControl label="Window" options={[{ value: 15, label: "15 min" }]} value={w} onChange={setW} />` |
| `EmptyState`, `ErrorState` | `<EmptyState title="No requests yet.">They appear here as the app handles them.</EmptyState>`, `<ErrorState title="Could not load requests." message={e.message} onRetry={reload} />` |
| `SkeletonKpiStrip`, `SkeletonChart`, `SkeletonList` | `<SkeletonKpiStrip count={4} />` while the numbers load |
| `Chart` | uPlot line chart for time series (`xs`, `series`, `format`, `label`); used by Routes, Metrics and Runtime. uPlot's own legend is off: the kit legend under the plot names the series and reads out the time and values under the pointer. The one uPlot look (axes, `HH:mm`, zero as "0", no legend) is `kit/uplot-preset.ts`; the requests timeline and the latency histogram use it too |

Pure helpers (all unit tested in `format.test.ts`): `barPercent`, `niceMax`, `compactNumber`, `stackHeights`, `heatLevel`, `heatOpacity`, `donutSlices`, `ringDasharray`, `linePath`, `areaPath`, `cumulativeSeries`; the axis helpers in `chart-axis.test.ts` (`hhmm`, `timeAxisLabels`, `yTickLabel`, `gridTicks`, `assignLabelRows`) and `series-colors.test.ts`.

The shell (`app/components/app-shell.tsx`) is the same everywhere: the section menu on the left (the logo, `components/logo.tsx`, and the service, the pages in groups, the number of error kinds beside Errors; it folds to icons and remembers that in the browser), and a bar with the live state, the sampling chip ("traces sampled at 25%", with a tooltip; hidden on Logs, Runtime, Metrics, SLOs, Alerts and Settings), and "Pause live". `PAGE_COLUMN` is the page width and gutters (`max-w-7xl`); pages render inside `main` and use `space-y-6` between their blocks.

## Third-party notices

`dist/THIRD_PARTY_NOTICES.txt` carries the licence text of every bundled package (MIT, ISC, Apache-2.0, and OFL-1.1 for the two fonts) and of the code copied into the repository (shadcn/ui, tablecn and Dice UI components, all MIT). It ships in the package.

## Licence

[Apache-2.0](https://github.com/nestrix-js/nestrix/blob/main/LICENSE)
