# CPU per request

30 method calls and 8 `pg` queries a request, 8 callers at once (`src/request-cost.mjs`).

| configuration | CPU per request (us, median) | added | runs |
| --- | --- | --- | --- |
| off | 36.3 |  | 36.7, 35.5, 36.3 |
| on | 163.5 | 127.2 | 160.7, 163.5, 167.8 |
| remote | 190.7 | 154.4 | 191.8, 188.1, 190.7 |
| sampled | 107.3 | 71 | 102, 113.2, 107.3 |
