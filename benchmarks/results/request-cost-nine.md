# CPU per request

9 method calls a request, 8 callers at once (`src/request-cost.mjs`).

| configuration | CPU per request (us, median) | added | runs |
| --- | --- | --- | --- |
| off | 23.6 |  | 24, 22.8, 23.6 |
| remote | 68.6 | 45 | 68.6, 69.3, 67.8 |
| upstream | 60.4 | 36.8 | 60.5, 60.4, 60.4 |
