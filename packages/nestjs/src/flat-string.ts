/**
 * The same text as one piece of memory. V8 keeps `a + b` as a pair of strings and `a.slice(1)` as a
 * window on `a`, from 13 characters on, and one of them in a batch of spans can make Node 26 write
 * the batch as JSON up to twice as slowly. A lone surrogate becomes U+FFFD, as it does when sent.
 */
export function flatString(text: string): string {
  return text.length < 13 ? text : Buffer.from(text).toString();
}
