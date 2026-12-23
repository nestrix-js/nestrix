import { describe, expect, it } from "vitest";

import { explainError } from "@/lib/explain-error";

describe("explainError", () => {
  it.each([
    [
      "42P01",
      'relation "archived_orders" does not exist',
      "The table archived_orders does not exist in the database.",
    ],
    [
      "42703",
      'column "totl" does not exist',
      "The column totl does not exist in the database.",
    ],
    [
      "ER_BAD_FIELD_ERROR",
      "Unknown column 'o.totl' in 'field list'",
      "The column o.totl does not exist in the database.",
    ],
    [
      "Error",
      "connect ECONNREFUSED 127.0.0.1:5432",
      "Nothing accepts connections at 127.0.0.1:5432.",
    ],
    [
      "Error",
      "getaddrinfo ENOTFOUND db.internal",
      "The host name db.internal was not found.",
    ],
    ["42P01", "", "A table does not exist in the database."],
  ])("%s: %s", (type, message, expected) => {
    expect(explainError(type, message)).toBe(expected);
  });

  it("leaves every other error to its own message", () => {
    expect(explainError("TypeError", "x is not a function")).toBeUndefined();
    expect(explainError("constructor", "boom")).toBeUndefined();
    expect(explainError(undefined, "EVERYTHING failed")).toBeUndefined();
  });
});
