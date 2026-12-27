# CPU per request

1 method call a request, 8 callers at once (`src/request-cost.mjs`).

| configuration | CPU per request (us, median) | added | runs |
| --- | --- | --- | --- |
| off | 22.9 |  | 23.6, 22.9, 22.8 |
| remote | 49.6 | 26.7 | 49.4, 49.6, 49.7 |
| upstream | 59.4 | 36.5 | 59.4, 59.9, 59.4 |
