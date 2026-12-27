# CPU per request, 0.17.0 and D-141 to D-143

`src/request-cost.mjs --configs=off,remote,entry --runs=3 --duration=1.5`, once for each `--path`, on 2026-12-28 on the machine of [request-cost.md](request-cost.md): first with the build of D-143, then with 0.17.0. In µs added to the app without Nestrix, medians, with the three runs of the whole request in brackets. Every request is recorded and sent gzipped.

| request | without Nestrix | setting | 0.17.0 adds | now adds | change |
| --- | --- | --- | --- | --- | --- |
| `/one`: 1 method call | 24.1 (24.1, 24.2, 24.0) | default | 27.0 (50.5, 51.3, 51.1) | 12.3 (37.1, 36.4, 36.3) | -54% |
| | | `'entry'` | 22.3 (45.7, 46.4, 46.6) | 9.2 (33.2, 33.3, 33.4) | -59% |
| `/nine`: 9 method calls | 24.1 (24.3, 24.0, 24.1) | default | 43.9 (68.0, 68.7, 67.8) | 29.6 (53.7, 54.3, 53.6) | -33% |
| | | `'entry'` | 21.6 (46.2, 45.7, 45.4) | 9.0 (33.0, 33.1, 33.7) | -58% |
| `/work`: 30 method calls, 8 `pg` queries | 37.0 (38.1, 36.4, 37.0) | default | 157.6 (186.9, 198.5, 195.4) | 127.9 (168.6, 164.9, 164.3) | -19% |
| | | `'entry'` | 69.4 (107.2, 110.0, 105.7) | 43.9 (79.8, 80.9, 83.7) | -37% |

`/work` at `sampleRate: 0.1`, all method calls: 47.6 (89.8, 85.3, 86.0, beside 38.4, 36.8, 38.5 without).

What is left of the 9 µs, from runs with one part switched off at a time: some 4 to 5 for the export (encoding, the batch, gzip, the request to the collector), some 2 for the span itself, the rest for the headers, the metric and the context.
