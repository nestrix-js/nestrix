// Reads an OTLP trace export (protobuf) into the shape OTLP/JSON has. Not a test file itself.
// Checked against OpenTelemetry's own bytes in otlp-spans.test.ts.

type Read =
  | "text"
  | "hex"
  | "bytes"
  | "int"
  | "bool"
  | "double"
  | "nanos"
  | "fixed32";
interface Field {
  name: string;
  read: Read | Message;
  many?: true;
}
type Message = { [field: number]: Field };

const ANY: Message = {};
const KEY_VALUE: Message = {
  1: { name: "key", read: "text" },
  2: { name: "value", read: ANY },
};
const VALUES: Message = { 1: { name: "values", read: ANY, many: true } };
Object.assign(ANY, {
  1: { name: "stringValue", read: "text" },
  2: { name: "boolValue", read: "bool" },
  3: { name: "intValue", read: "int" },
  4: { name: "doubleValue", read: "double" },
  5: { name: "arrayValue", read: VALUES },
  6: {
    name: "kvlistValue",
    read: { 1: { name: "values", read: KEY_VALUE, many: true } },
  },
  7: { name: "bytesValue", read: "bytes" },
} satisfies Message);
const attributes: Field = { name: "attributes", read: KEY_VALUE, many: true };
const EVENT: Message = {
  1: { name: "timeUnixNano", read: "nanos" },
  2: { name: "name", read: "text" },
  3: attributes,
  4: { name: "droppedAttributesCount", read: "int" },
};
const LINK: Message = {
  1: { name: "traceId", read: "hex" },
  2: { name: "spanId", read: "hex" },
  3: { name: "traceState", read: "text" },
  4: attributes,
  5: { name: "droppedAttributesCount", read: "int" },
  6: { name: "flags", read: "fixed32" },
};
const SPAN: Message = {
  1: { name: "traceId", read: "hex" },
  2: { name: "spanId", read: "hex" },
  3: { name: "traceState", read: "text" },
  4: { name: "parentSpanId", read: "hex" },
  5: { name: "name", read: "text" },
  6: { name: "kind", read: "int" },
  7: { name: "startTimeUnixNano", read: "nanos" },
  8: { name: "endTimeUnixNano", read: "nanos" },
  9: attributes,
  10: { name: "droppedAttributesCount", read: "int" },
  11: { name: "events", read: EVENT, many: true },
  12: { name: "droppedEventsCount", read: "int" },
  13: { name: "links", read: LINK, many: true },
  14: { name: "droppedLinksCount", read: "int" },
  15: {
    name: "status",
    read: {
      2: { name: "message", read: "text" },
      3: { name: "code", read: "int" },
    },
  },
  16: { name: "flags", read: "fixed32" },
};
const SCOPE: Message = {
  1: { name: "name", read: "text" },
  2: { name: "version", read: "text" },
  3: attributes,
  4: { name: "droppedAttributesCount", read: "int" },
};
const schemaUrl: Field = { name: "schemaUrl", read: "text" };
const REQUEST: Message = {
  1: {
    name: "resourceSpans",
    many: true,
    read: {
      1: {
        name: "resource",
        read: {
          1: attributes,
          2: { name: "droppedAttributesCount", read: "int" },
        },
      },
      2: {
        name: "scopeSpans",
        many: true,
        read: {
          1: { name: "scope", read: SCOPE },
          2: { name: "spans", read: SPAN, many: true },
          3: schemaUrl,
        },
      },
      3: schemaUrl,
    },
  },
};

function readMessage(bytes: Buffer, fields: Message): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let at = 0;
  const varint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = bytes.readUInt8(at++);
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return value;
    }
  };
  while (at < bytes.length) {
    const tag = Number(varint());
    const wire = tag & 7;
    let raw: Buffer | bigint;
    if (wire === 0) raw = varint();
    else {
      const size = wire === 1 ? 8 : wire === 5 ? 4 : Number(varint());
      if (at + size > bytes.length) throw new Error("a field passes its end");
      raw = bytes.subarray(at, at + size);
      at += size;
    }
    const field = fields[tag >> 3];
    if (!field) throw new Error(`unknown field ${tag >> 3}`);
    const value = readValue(raw, field.read);
    if (field.many) {
      const list = (out[field.name] as unknown[] | undefined) ?? [];
      list.push(value);
      out[field.name] = list;
    } else out[field.name] = value;
  }
  return out;
}

function readValue(raw: Buffer | bigint, read: Read | Message): unknown {
  if (typeof raw === "bigint") {
    return read === "bool" ? raw !== 0n : Number(BigInt.asIntN(64, raw));
  }
  if (typeof read === "object") return readMessage(raw, read);
  if (read === "hex") return raw.toString("hex");
  if (read === "bytes") return raw.toString("base64");
  if (read === "double") return raw.readDoubleLE();
  if (read === "nanos") return String(raw.readBigUInt64LE());
  if (read === "fixed32") return raw.readUInt32LE();
  return raw.toString();
}

// biome-ignore lint/suspicious/noExplicitAny: the shape of parsed JSON, as its readers expect
export function readTraceRequest(body: Buffer): any {
  return readMessage(body, REQUEST);
}
