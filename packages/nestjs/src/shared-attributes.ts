import type { Attributes } from "@opentelemetry/api";

/** Attributes that many spans share, each with the bytes the export writer made of them. */
export const sharedAttributes = new WeakMap<
  Attributes,
  { bytes: Uint8Array | undefined }
>();

/** Freezes `attributes`, which every span of one method starts with, so they are encoded once. */
export function shareAttributes(attributes: Attributes): Attributes {
  sharedAttributes.set(attributes, { bytes: undefined });
  return Object.freeze(attributes);
}
