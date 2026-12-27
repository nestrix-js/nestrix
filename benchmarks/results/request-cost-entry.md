# CPU per request, `methods: 'entry'`

`src/request-cost.mjs --configs=off,remote,entry --runs=3 --duration=3`, once for each `--path`, on 2026-12-28 with the build of D-140, on the machine of [request-cost.md](request-cost.md). In µs, medians, with the runs in brackets. Every request is recorded and sent gzipped.

| request | off | all methods add | `'entry'` adds |
| --- | --- | --- | --- |
| `/one`: 1 method call | 23.1 (23.1, 23.0, 23.2) | 27.1 (50.3, 50.2, 50.2) | 22.1 (45.4, 45.2, 45.0) |
| `/nine`: 9 method calls | 23.2 (23.1, 23.3, 23.2) | 44.6 (67.9, 66.8, 67.8) | 22.2 (45.4, 45.4, 45.5) |
| `/work`: 30 method calls, 8 `pg` queries | 36.1 (36.1, 36.2, 35.8) | 153.4 (192.7, 184.3, 189.5) | 71.9 (109.5, 108.0, 106.1) |
