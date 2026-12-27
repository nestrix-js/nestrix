// The light context of the hot path against the API's own (D-132). No global state.
import {
  type Context,
  createContextKey,
  INVALID_SPAN_CONTEXT,
  ROOT_CONTEXT,
  trace,
} from "@opentelemetry/api";
import { expect, it } from "vitest";
import { setActiveSpan, setContextValue } from "../src/context/active-span.js";

const key = createContextKey("app");
const span = (id: string) =>
  trace.wrapSpanContext({ ...INVALID_SPAN_CONTEXT, spanId: id });

it("reads as a context made by trace.setSpan, whatever is set or deleted after", () => {
  const a = span("a");
  const b = span("b");
  const base = ROOT_CONTEXT.setValue(key, 1);
  for (const set of [setActiveSpan, trace.setSpan]) {
    const ctx = set(base, a);
    expect(trace.getSpan(ctx)).toBe(a);
    expect(ctx.getValue(key)).toBe(1);
    expect(trace.getSpan(trace.setSpan(ctx, b))).toBe(b);
    expect(trace.getSpan(set(ctx, b))).toBe(b);
    expect(trace.getSpan(ctx)).toBe(a);
    expect(trace.getSpan(trace.deleteSpan(ctx))).toBeUndefined();
    expect(trace.deleteSpan(ctx).getValue(key)).toBe(1);
    expect(trace.getSpan(ctx.setValue(key, 2))).toBe(a);
    expect(ctx.setValue(key, 2).getValue(key)).toBe(2);
    expect(ctx.deleteValue(key).getValue(key)).toBeUndefined();
    expect(trace.getSpan(ctx.deleteValue(key))).toBe(a);
  }
  expect(trace.getSpan(base)).toBeUndefined();
});

it("does not stack: a call under a call does not keep its caller's span", () => {
  const outer = span("outer");
  let ctx = setActiveSpan(ROOT_CONTEXT, outer);
  for (let i = 0; i < 5; i++) ctx = setActiveSpan(ctx, span(String(i)));
  expect(Object.values(ctx)).toEqual([ROOT_CONTEXT, trace.getSpan(ctx)]);
});

it("setContextValue reads as setValue, on any context and whatever comes after", () => {
  const other = createContextKey("other");
  const set = {
    theirs: (c: Context, v: unknown) => c.setValue(key, v),
    ours: (c: Context, v: unknown) => setContextValue(c, key, v),
  };
  for (const put of Object.values(set)) {
    for (const base of [
      ROOT_CONTEXT.setValue(other, "o"),
      setActiveSpan(ROOT_CONTEXT.setValue(other, "o"), span("s")),
    ]) {
      const ctx = put(base, 1);
      expect(ctx.getValue(key)).toBe(1);
      expect(ctx.getValue(other)).toBe("o");
      expect(trace.getSpan(ctx)).toBe(trace.getSpan(base));
      expect(base.getValue(key)).toBeUndefined();
      expect(put(ctx, 2).getValue(key)).toBe(2);
      expect(ctx.setValue(key, 3).getValue(key)).toBe(3);
      expect(ctx.getValue(key)).toBe(1);
      expect(ctx.setValue(other, "p").getValue(other)).toBe("p");
      expect(ctx.setValue(other, "p").getValue(key)).toBe(1);
      expect(ctx.deleteValue(key).getValue(key)).toBeUndefined();
      expect(ctx.deleteValue(key).getValue(other)).toBe("o");
      expect(ctx.deleteValue(other).getValue(other)).toBeUndefined();
      expect(ctx.deleteValue(other).getValue(key)).toBe(1);
    }
  }
});
