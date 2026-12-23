import { describe, expect, it } from "vitest";

import { type RequestFilters, requestFilterParsers } from "@/lib/params";
import { panelFilterCount } from "@/views/requests/panel-filters";

const none = Object.fromEntries(
  Object.keys(requestFilterParsers).map((key) => [key, null]),
) as RequestFilters;
const count = (set: Partial<RequestFilters>) =>
  panelFilterCount({ ...none, ...set });

describe("panelFilterCount", () => {
  it("leaves out the search box and Failed only", () => {
    expect(count({})).toBe(0);
    expect(count({ search: "x", hasErrors: "true" })).toBe(0);
    expect(count({ hasErrors: "false" })).toBe(1);
  });
  it("counts each filter; a time range and an attribute once, when complete", () => {
    expect(count({ fromUnixMs: 1, toUnixMs: 2 })).toBe(1);
    expect(count({ attrKey: "a" })).toBe(0);
    expect(count({ attrKey: "a", attrValue: "b" })).toBe(1);
    expect(
      count({ route: "/a", minDurationMs: 0, maxDurationMs: 5, user: "u" }),
    ).toBe(4);
  });
});
