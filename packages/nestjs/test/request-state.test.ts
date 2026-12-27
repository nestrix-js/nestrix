// The state of a request on its raw request object (D-138). No global state.
import { inspect } from "node:util";
import { expect, it } from "vitest";
import {
  getStateForRequest,
  type RequestState,
  setStateForRequest,
} from "../src/http/request-state.js";

const state = (method: string) => ({ method }) as RequestState;

it("is found on the raw request, through a wrapper's raw, and can be replaced", () => {
  const raw = {};
  expect(getStateForRequest(raw)).toBeUndefined();
  const first = state("GET");
  setStateForRequest(raw, first);
  expect(getStateForRequest(raw)).toBe(first);
  expect(getStateForRequest({ raw })).toBe(first);
  const second = state("POST");
  setStateForRequest(raw, second);
  expect(getStateForRequest(raw)).toBe(second);
  for (const none of [undefined, null, "x", {}, { raw: 1 }]) {
    expect(getStateForRequest(none)).toBeUndefined();
  }
});

it("cannot be seen by the app: no key, no symbol, not printed, not copied", () => {
  class IncomingMessage {
    url = "/a";
  }
  const raw = new IncomingMessage();
  const before = inspect(raw, { showHidden: true });
  setStateForRequest(raw, state("GET"));
  expect(Reflect.ownKeys(raw)).toEqual(["url"]);
  expect(inspect(raw, { showHidden: true })).toBe(before);
  expect(Object.getPrototypeOf(raw)).toBe(IncomingMessage.prototype);
  expect(getStateForRequest({ ...raw })).toBeUndefined();
  expect(getStateForRequest(Object.create(raw))).toBeUndefined();
});
