# CPU per request, 0.17.0 and D-141 to D-143

`src/request-cost.mjs --configs=off,remote,entry --runs=3 --duration=1.5`, once for each `--path`, on 2026-12-28 on the machine of [request-cost.md](request-cost.md): first with the build of D-143, then with 0.17.0 from npm. In µs added to the app without Nestrix, medians, with the three runs of the whole request in brackets; each build is compared with the runs without Nestrix made beside it. Every request is recorded and sent gzipped.

| request | without Nestrix | setting | 0.17.0 adds | now adds | change |
| --- | --- | --- | --- | --- | --- |
| `/one`: 1 method call | 24.1 (24.1, 24.2, 24.0) | default | 25.6 (50.1, 50.6, 50.6) | 12.3 (37.1, 36.4, 36.3) | -52% |
| | | `'entry'` | 21.4 (46.4, 46.6, 45.4) | 9.2 (33.2, 33.3, 33.4) | -57% |
| `/nine`: 9 method calls | 24.1 (24.3, 24.0, 24.1) | default | 45.9 (70.4, 69.4, 70.0) | 29.6 (53.7, 54.3, 53.6) | -36% |
| | | `'entry'` | 24.7 (48.8, 46.3, 49.7) | 9.0 (33.0, 33.1, 33.7) | -64% |
| `/work`: 30 method calls, 8 `pg` queries | 37.0 (38.1, 36.4, 37.0) | default | 163.7 (203.8, 202.3, 192.8) | 127.9 (168.6, 164.9, 164.3) | -22% |
| | | `'entry'` | 68.8 (110.7, 107.4, 105.4) | 43.9 (79.8, 80.9, 83.7) | -36% |

The runs without Nestrix beside 0.17.0: 25.0 (25.0, 26.1, 24.2), 24.1 (24.3, 24.1, 24.1) and 38.6 (40.0, 37.8, 38.6).

`/work` at `sampleRate: 0.1`, all method calls: 47.6 (89.8, 85.3, 86.0, beside 38.4, 36.8, 38.5 without).

What is left of the 9 µs, from runs with one part switched off at a time: some 4 to 5 for the export (encoding, the batch, gzip, the request to the collector), some 2 for the span itself, the rest for the headers, the metric and the context.
