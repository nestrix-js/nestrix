/**
 * What Nestrix records of a request that reached a handler: which one, and the exception that ended
 * it. Called by the global interceptor (`interceptor.ts`) or by the handler's own wrapper
 * (`handlers.ts`). Nothing here throws.
 */
import { context } from "@opentelemetry/api";
import { ATTR_CODE_FUNCTION_NAME } from "@opentelemetry/semantic-conventions";
import { diagnostics } from "../diagnostics.js";
import {
  exceptionStatus,
  exceptionType,
  recordExceptionEvent,
} from "../errors/exception.js";
import {
  getStateFromContext,
  maybeFault,
  type RequestState,
} from "./request-state.js";

/** `name`: `Controller.handler`. The mark is what the 404 rule in `server.ts` reads. */
export function noteHandler(state: RequestState, name: string | undefined) {
  state.reached = true;
  if (name !== undefined) {
    state.span.setAttribute(ATTR_CODE_FUNCTION_NAME, name);
  }
}

/** The request in the active context reached the handler `name`. */
export function handlerCalled(name: string): void {
  try {
    maybeFault("interceptor");
    const state = getStateFromContext(context.active());
    if (state !== undefined) noteHandler(state, name);
  } catch (error) {
    diagnostics.countFailure("http.interceptor", error);
  }
}

/** The first exception wins; one per request. */
export function noteException(state: RequestState, error: unknown): void {
  try {
    maybeFault("interceptor-error");
    if (state.exception !== undefined) return;
    state.exception = {
      status: exceptionStatus(error),
      type: exceptionType(error),
    };
    // Marked propagated when a method span below already recorded the same error (D-93).
    recordExceptionEvent(state.span, error, { root: true });
  } catch (failure) {
    diagnostics.countFailure("http.interceptor-error", failure);
  }
}
