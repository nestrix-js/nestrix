// The span of one delivery to an `@OnOutboxMessage()` handler of `@nestjs/outbox` (D-133).
//
// The package is optional and not imported: the handler's second argument is read structurally.
// The payload (first argument, and `message.payload`) and the headers are never read.
import type { Attributes } from "@opentelemetry/api";
import {
  ATTR_MESSAGING_DESTINATION_NAME,
  ATTR_MESSAGING_OPERATION_TYPE,
  ATTR_MESSAGING_SYSTEM,
  MESSAGING_OPERATION_PROCESS,
  normalizePattern,
} from "../microservices/shared.js";

export interface OutboxDelivery {
  readonly name: string;
  readonly attributes: Attributes;
}

/**
 * Name and messaging attributes of the delivery, or `undefined` when `context` is not the outbox's:
 * the application called its handler itself, which is an ordinary call. May throw on a hostile
 * object; the caller catches.
 */
export function outboxDelivery(context: unknown): OutboxDelivery | undefined {
  if (context === null || typeof context !== "object") return undefined;
  const { message, consumer, attempt } = context as {
    message?: { topic?: unknown; id?: unknown } | null;
    consumer?: unknown;
    attempt?: unknown;
  };
  if (typeof message?.topic !== "string" || typeof consumer !== "string") {
    return undefined;
  }
  const topic = normalizePattern(message.topic);
  const group = normalizePattern(consumer);
  const attributes: Attributes = {
    "nestrix.entry": "message",
    [ATTR_MESSAGING_SYSTEM]: "nestjs_outbox",
    [ATTR_MESSAGING_DESTINATION_NAME]: topic,
    [ATTR_MESSAGING_OPERATION_TYPE]: MESSAGING_OPERATION_PROCESS,
    "messaging.consumer.group.name": group,
  };
  if (typeof message.id === "string") {
    attributes["messaging.message.id"] = normalizePattern(message.id);
  }
  // The conventions have no name for it.
  if (typeof attempt === "number") {
    attributes["nestrix.messaging.attempt"] = attempt;
  }
  return { name: `outbox ${topic} (${group})`, attributes };
}
