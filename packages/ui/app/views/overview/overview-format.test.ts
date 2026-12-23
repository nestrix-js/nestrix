import { describe, expect, it } from "vitest";

import {
  formatChange,
  formatPoints,
  formatRate,
  formatShare,
  insightHref,
  relativeChange,
  toneOf,
} from "./overview-format";

describe("formatChange", () => {
  it("signs the change and rounds it", () => {
    expect(formatChange(0.41)).toBe("+41%");
    expect(formatChange(-0.28)).toBe("−28%");
    expect(formatChange(0.062)).toBe("+6.2%");
    expect(formatChange(0.5)).toBe("+50%");
  });
  it("is a plain 0% when nothing visible changed, a dash when unknown", () => {
    expect(formatChange(0)).toBe("0%");
    expect(formatChange(0.0001)).toBe("0%");
    expect(formatChange(null)).toBe("—");
    expect(formatChange(Number.NaN)).toBe("—");
  });
});

describe("relativeChange", () => {
  it("is null without a usable before", () => {
    expect(relativeChange(5, null)).toBeNull();
    expect(relativeChange(5, 0)).toBeNull();
    expect(relativeChange(150, 100)).toBe(0.5);
  });
});

describe("formatPoints", () => {
  it("formats differences of fractions as points", () => {
    expect(formatPoints(0.007)).toBe("+0.7 pt");
    expect(formatPoints(-0.0123)).toBe("−1.2 pt");
    expect(formatPoints(0)).toBe("0 pt");
    expect(formatPoints(null)).toBe("—");
  });
});

describe("formatShare", () => {
  it("keeps two significant digits and never rounds up to 100% early", () => {
    expect(formatShare(0.964)).toBe("96%");
    expect(formatShare(0.064)).toBe("6.4%");
    expect(formatShare(0.009)).toBe("0.9%");
    expect(formatShare(0.9999)).toBe("100%");
    expect(formatShare(0.9951)).toBe("99.5%");
  });
});

describe("formatRate", () => {
  it("keeps the precision a small number needs", () => {
    expect(formatRate(1284.4)).toBe("1,284");
    expect(formatRate(12.34)).toBe("12.3");
    expect(formatRate(3.2)).toBe("3.2");
    expect(formatRate(0.25)).toBe("0.25");
    expect(formatRate(0)).toBe("0");
  });
});

describe("toneOf", () => {
  it("says which direction is bad", () => {
    expect(toneOf(0.2, "up")).toBe("worse");
    expect(toneOf(-0.2, "up")).toBe("better");
    expect(toneOf(-0.03, "down")).toBe("worse");
    expect(toneOf(0.03, "down")).toBe("better");
  });
  it("is neutral for no data, a tiny change, or a direction that is no news", () => {
    expect(toneOf(null, "up")).toBe("neutral");
    expect(toneOf(0.0001, "up")).toBe("neutral");
    expect(toneOf(0.5, "none")).toBe("neutral");
  });
});

describe("insightHref", () => {
  it("maps the target view to its path with its params", () => {
    expect(
      insightHref({
        view: "route",
        params: { method: "POST", route: "/orders" },
      }),
    ).toBe("/route?method=POST&route=%2Forders");
    expect(insightHref({ view: "errors", params: {} })).toBe("/errors");
    expect(insightHref({ view: "errors", params: { route: "/a" } })).toBe(
      "/errors?view=all&route=%2Fa",
    );
    expect(insightHref({ view: "dependencies", params: {} })).toBe(
      "/dependencies",
    );
    expect(insightHref({ view: "slos", params: {} })).toBe("/slos");
  });
});
