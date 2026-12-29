import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { TimeStrip, timeParts } from "@/components/kit/time-strip";

it("orders the kinds, leaves out empty ones and gives shares of the sum", () => {
  expect(timeParts({ other: 10, db: 60, app: 30, redis: 0 })).toEqual([
    { category: "database", share: 0.6 },
    { category: "code", share: 0.3 },
    { category: "other", share: 0.1 },
  ]);
  expect(timeParts({})).toEqual([]);
  expect(timeParts(undefined)).toEqual([]);
});

it("says that a bar without a split has none", () => {
  const html = renderToStaticMarkup(
    createElement(TimeStrip, { times: undefined, value: 1, max: 2 }),
  );
  expect(html).toContain('title="Time by kind of work not available"');
  expect(html).toContain("sr-only");
});
