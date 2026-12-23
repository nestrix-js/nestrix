---
"@nestrix-js/nestjs": minor
---

Below `sampleRate` 1, a request the ratio leaves out costs less CPU and memory ([#98](https://github.com/nestrix-js/nestrix/issues/98), D-120). A method call in it that did not fail and whose span nothing used is held as a small record and becomes a span only if the trace is kept, for example because the request failed. Kept traces are exported whole, as before. Past `maxSpansPerTrace`, a trace kept this way now drops such method spans before its other spans.
