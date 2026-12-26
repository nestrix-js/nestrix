/**
 * The same text as one piece of memory. V8 keeps `a + b` as a pair of strings, and Node 26 writes a
 * batch of spans as JSON about twice as fast when their names are not such pairs. For strings that go
 * on many spans: using one as a property key makes V8 store it whole.
 */
export function flatString(text: string): string {
  return Object.keys({ [text]: 0 })[0] as string;
}
