# CPU per request

30 method calls and 8 `pg` queries a request, 8 callers at once (`src/request-cost.mjs`).

| configuration | CPU per request (us, median) | added | runs |
| --- | --- | --- | --- |
| off | 38.9 |  | 39, 38.9, 38.7 |
| on | 266.6 | 227.7 | 266.6, 262.8, 270 |
| sampled | 141.2 | 102.3 | 143, 141.2, 141.1 |
