/**
 * What `interceptor.ts` records, without an interceptor (D-142). One interceptor makes Nest build a
 * chain of Observables, async functions and async resources for every request: a third of what
 * Nestrix added to a request. With `NestrixInstrument` each handler has a wrapper, which says that
 * the request reached it, and an exception filter that catches nothing: Nest asks every filter
 * whether an exception is its own, and this one, asked first, takes note and says no.
 *
 * It sees every exception of the route, a guard's too. The interceptor stays where it is needed
 * (`nestrix.module.ts`), and on `@Sse()` handlers, whose stream can fail after they returned.
 */
import { Catch, UseFilters, UseInterceptors } from "@nestjs/common";
import { PATH_METADATA, SSE_METADATA } from "@nestjs/common/constants.js";
import { context } from "@opentelemetry/api";
import { handlerCalled, noteException } from "./handled.js";
import { NestrixInterceptor } from "./interceptor.js";
import { getStateFromContext } from "./request-state.js";

/** `@nestjs/microservices`' `PATTERN_METADATA`: that package is optional. */
export const PATTERN_METADATA = "microservices:pattern";

type Method = (...args: never[]) => unknown;

/** Whether Nest makes a route of the method. */
export function isHttpHandler(method: unknown): boolean {
  return (
    typeof method === "function" &&
    Reflect.getMetadata(PATH_METADATA, method) !== undefined
  );
}

/** Prepares `wrapper`, which has the handler's metadata, before Nest builds the route. */
export function watchHandler(
  prototype: object,
  method: string,
  wrapper: Method,
  name: string,
): void {
  const anyException = {
    [Symbol.hasInstance](error: unknown): boolean {
      handlerCalled(name);
      const state = getStateFromContext(context.active());
      if (state !== undefined) noteException(state, error);
      return false;
    },
  };
  class ExceptionWatcher {
    catch(): void {}
  }
  Catch(anyException as never)(ExceptionWatcher);
  const of = { value: wrapper };
  // After the handler's own, and Nest asks the last one first.
  UseFilters(new ExceptionWatcher())(prototype, method, of);
  if (Reflect.getMetadata(SSE_METADATA, wrapper) !== undefined) {
    UseInterceptors(new NestrixInterceptor())(prototype, method, of);
  }
}
