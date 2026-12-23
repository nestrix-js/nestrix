import { describe, expect, it } from "vitest";

import { resultOf } from "@/lib/result";

describe("resultOf", () => {
  it.each([
    [200, false, "OK"],
    [204, false, "OK"],
    [302, false, "Redirect"],
    [401, false, "Not signed in"],
    [403, false, "Not allowed"],
    [404, false, "Not found"],
    [422, false, "Rejected"],
    [500, false, "Failed"],
    [503, true, "Failed"],
    [200, true, "Failed"],
    [undefined, true, "Failed"],
    [undefined, false, "Done"],
  ])("%s, error %s: %s", (code, error, word) => {
    expect(resultOf(code, error).word).toBe(word);
  });
  it("counts 5xx and thrown as failed, not 4xx", () => {
    expect(resultOf(500, false).failed).toBe(true);
    expect(resultOf(404, true).failed).toBe(true);
    expect(resultOf(404, false).failed).toBe(false);
  });
});
