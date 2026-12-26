// The light context of the hot path against the API's own (D-131). No global state.
import {
  createContextKey,
  INVALID_SPAN_CONTEXT,
  ROOT_CONTEXT,
  trace,
} from "@opentelemetry/api";
import { expect, it } from "vitest";
import { setActiveSpan } from "../src/context/active-span.js";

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
