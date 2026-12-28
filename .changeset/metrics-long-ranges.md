---
"@nestrix-js/nestjs": patch
---

Server: long ranges on the Metrics page are faster: the list of metrics reads the range twice instead of three times and without sorting it, and histograms are read in a cheaper form.
