# Exporter outage

darwin-arm64, Node v26.13.0. 600 s of load at 3000 requests/s (open rate, 64 connections) over /hello, /users/42, /spans, /spans. Queue defaults: maxQueueSize 2048, maxExportBatchSize 512. The app runs with `--expose-gc` and a forced GC precedes every heap sample (every 5 s); medians and slopes use the samples from 60 s to the end.

| config | req/s | p50 ms | p99 ms | median heap after GC MB | heap slope MB/min | median RSS MB | RSS slope MB/min | max client connections | max connections at sink | spans exported / failed / dropped |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| sink | 2994.9 | 4.25 | 15.18 | 38.2 | -0.08 | 240 | -2.27 | 2 | 2 | 4499968 / 0 / 0 |
| unreachable | 2993.6 | 3.69 | 14.44 | 40.5 | 0.11 | 255.8 | 0.95 | 2 | n/a | 0 / 38912 / 4451521 |
| blackhole | 2994.1 | 3.68 | 15.86 | 40.4 | 0.02 | 256.7 | 1.42 | 4 | 5 | 0 / 32256 / 4458185 |

## Allowance

`(maxQueueSize + 5 * maxExportBatchSize) * B_span + 4 * maxExportBatchSize * B_wire + 5 MB` = 9.49 MB.

- B_span = 865 B retained heap per queued span (measured earlier (865 B)).
- B_wire = 355 B of OTLP/JSON per span (fixed; this run's control measured 635.8 B).
- Client connections are counted inside the app from the `net.client.socket` diagnostics channel (created until `close`, idle keep-alive sockets included). For `unreachable` there is no server, so this is the only count; a refused attempt lives for well under a millisecond, so the sampling is exact (every socket is observed) but the maximum is of sockets alive at once, not of attempts per second.

## Verdict

### unreachable: **FAIL**

1. Heap plateau: median heap-after-GC is 2.3 MB above the control's 38.2 MB; allowance 9.49 MB. pass
2. Heap trend: slope 0.11 MB/min; limit < 0.5. pass
3. RSS trend: slope 0.95 MB/min against the control's -2.27 + 1 = -1.27. FAIL
4. Connections: at most 2 open at once before shutdown (430 created in total; the sink saw at most n/a at once); limit 5. pass
5. p99 14.44 ms is 0.951x the control's 15.18 ms; limit 1.05. pass

### blackhole: **FAIL**

1. Heap plateau: median heap-after-GC is 2.2 MB above the control's 38.2 MB; allowance 9.49 MB. pass
2. Heap trend: slope 0.02 MB/min; limit < 0.5. pass
3. RSS trend: slope 1.42 MB/min against the control's -2.27 + 1 = -1.27. FAIL
4. Connections: at most 4 open at once before shutdown (74 created in total; the sink saw at most 5 at once); limit 5. pass
5. p99 15.86 ms is 1.045x the control's 15.18 ms; limit 1.05. pass

## Informational: the old metric (not a criterion)

Peak RSS after 60 s minus RSS at 60 s. Allocator steps dominate it; the control has no outage and scores on it too.

| config | RSS at 60 s MB | RSS peak after MB | growth MB | last third - first third MB |
| --- | --- | --- | --- | --- |
| sink | 230.7 | 272 | 41.3 | -12.6 |
| unreachable | 255 | 275.1 | 20.1 | 5.3 |
| blackhole | 238.2 | 276.3 | 38.1 | 5.9 |

Notes: latency is recorded per response at 10 us resolution; with a fixed request rate it is not corrected for coordinated omission. The forced GC every 5 s is the same in every run, so it does not bias the p99 comparison.
