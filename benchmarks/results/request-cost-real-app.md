# CPU per request, a real app

Measured by hand on 2026-12-27, beside the benchmark in [request-cost.md](request-cost.md) (D-132).

The app is a NestJS business API with sign-in, tenants, permissions, PostgreSQL and Redis, in Docker on a Linux server, one API process, Node 26.15. Nestrix records every request, with `methods.minDurationMs: 0.05`, a `redact` hook and logs and metrics exported to a local sink. Each figure is the process's CPU time divided by its requests, in ms: 12 s of warm-up, then 6 s. The versions ran in turn, three rounds; medians, with the three runs in brackets.

| route | off | 0.15.1 | D-132 | added before | added after | change |
| --- | --- | --- | --- | --- | --- | --- |
| features | 1.08 (1.08 1.08 1.07) | 1.81 (1.98 1.73 1.81) | 1.57 (1.80 1.57 1.51) | 0.73 | 0.49 | -33% |
| signed-in user | 2.64 (2.70 2.64 2.56) | 4.16 (4.21 4.16 3.93) | 3.74 (3.85 3.65 3.74) | 1.52 | 1.10 | -28% |
| settings | 2.05 (2.03 2.05 2.07) | 2.87 (2.89 2.87 2.72) | 2.51 (2.60 2.51 2.37) | 0.81 | 0.46 | -44% |
| a list of 20 orders | 2.49 (2.64 2.47 2.49) | 3.90 (4.29 3.83 3.90) | 3.38 (3.74 3.37 3.38) | 1.41 | 0.89 | -36% |
| a list of 20 invoices | 6.99 (6.99 7.07 6.77) | 8.58 (8.65 8.58 8.38) | 8.24 (8.24 8.19 8.24) | 1.60 | 1.26 | -21% |

- **Warm-up matters.** After only 3 s the same comparison showed no clear gain on any route. A process that restarts often is nearer to that.
- **Leaving classes out did not help.** The signed-in user route makes about 500 wrapped method calls and records 27. With 13 small classes in `methods.exclude`, the five routes cost 1.54, 3.84, 2.56, 3.54 and 8.00 ms: no clear difference.
- Differences under about 0.1 ms are within the noise of these runs.

## D-138

Measured by hand on 2026-12-28 on an Apple Silicon Mac, Node 26.13: a NestJS business API with sign-in, tenants, permissions, PostgreSQL and Redis on the same machine, one API process, 8 callers at once, every request recorded and sent gzipped to a local sink, with `methods.minDurationMs: 0.05`, a `redact` hook and logs and metrics exported. CPU time of the process per request, in µs, medians of three rounds: 4 s of warm-up and 3 s of load per route.

| route | off | 0.16.1 adds | D-138 adds | change | added to the app's own CPU |
| --- | --- | --- | --- | --- | --- |
| features | 416 | 215 | 132 | -38% | 52% before, 32% now |
| signed-in user | 949 | 618 | 299 | -52% | 65% before, 32% now |
| settings | 628 | 237 | 194 | -18% | 38% before, 31% now |
| a list of users | 1030 | 437 | 249 | -43% | 42% before, 24% now |
| a list of audit events | 813 | 299 | 249 | -17% | 37% before, 31% now |

## D-139

The same app and Mac, with this build, in a run of its own: medians of two rounds, 3 s of warm-up and 3 s of load per route, in µs. The first column is the setting of the table above (all the app's methods).

| route | off | all methods add | `methods: 'entry'` adds | and `sampleRate: 0.1` |
| --- | --- | --- | --- | --- |
| features | 400 | 218 (55%) | 122 (30%) | 108 (27%) |
| signed-in user | 936 | 419 (45%) | 273 (29%) | 220 (24%) |
| settings | 651 | 158 (24%) | 112 (17%) | 132 (20%) |
| a list of users | 1021 | 246 (24%) | 172 (17%) | 156 (15%) |
| a list of audit events | 867 | 184 (21%) | 124 (14%) | 106 (12%) |

- **Compare within a table only.** With a second less of warm-up, the first column is up to 120 µs from the one above.
- **Sampling saves the server's disk, hardly the app's CPU:** a request is recorded until it ends, in case it fails.

## D-140

The same app and Mac, the build before D-140 beside the one with it, in turn: medians of three rounds, 3 s of warm-up and 3 s of load per route, in µs added to the first column.

| route | off | all methods, before | all methods, D-140 | `'entry'`, before | `'entry'`, D-140 |
| --- | --- | --- | --- | --- | --- |
| features | 399 | 250 | 206 (52%) | 133 | 103 (26%) |
| signed-in user | 1005 | 266 | 301 (30%) | 134 | 102 (10%) |
| settings | 630 | 187 | 159 (25%) | 147 | 172 (27%) |
| a list of users | 1026 | 264 | 231 (23%) | 223 | 180 (17%) |
| a list of audit events | 900 | 293 | 213 (24%) | 168 | 156 (17%) |
| all five | 3960 | 1260 | 1110 (28%) | 805 | 713 (18%) |

- **Read the last row.** In each pair one route went the other way: differences under some 50 µs are within the noise of these runs.
- A CPU profile of the signed-in user route had 54 µs per request in wrappers that recorded nothing. The profiler makes small functions look dearer than they are.

## D-141 to D-143

The same app and Mac, 0.17.0 from npm beside the build of D-143, in turn, with a new demo database: medians of three rounds, 1.5 s of warm-up and 2 s of load per route, in µs added to the first column.

| route | off | all methods, 0.17.0 | all methods, D-143 | `'entry'`, 0.17.0 | `'entry'`, D-143 |
| --- | --- | --- | --- | --- | --- |
| features | 465 | 218 | 191 (41%) | 163 | 84 (18%) |
| signed-in user | 1030 | 294 | 276 (27%) | 188 | 108 (10%) |
| settings | 731 | 150 | 78 (11%) | 65 | 70 (10%) |
| a list of users | 1114 | 249 | 351 (31%) | 297 | 354 (32%) |
| a list of audit events | 819 | 375 | 304 (37%) | 172 | 132 (16%) |
| all five | 4159 | 1286 | 1200 (29%) | 885 | 748 (18%) |

- **Read the last row:** 17 µs less per request with all methods, 27 with `'entry'`. The list of users went the other way: single routes are within the noise.
- **An app with global interceptors of its own, as this one, gains less from D-142:** Nest builds the interceptor chain for those anyway.
- This run found what the package's tests had not: with the first form of D-142 the app did not start (decisions.md).
