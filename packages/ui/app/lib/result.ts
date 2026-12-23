// The plain word for how a request ended. No React.

export interface Result {
  word: string;
  code: number | undefined;
  /** 5xx or thrown: drawn in the error colour and bold. */
  failed: boolean;
}

const WORDS: Record<number, string> = {
  401: "Not signed in",
  403: "Not allowed",
  404: "Not found",
};

export function resultOf(code: number | undefined, error: boolean): Result {
  const failed = error || (code ?? 0) >= 500;
  let word: string;
  if (code === undefined) word = failed ? "Failed" : "Done";
  else if (code >= 500) word = "Failed";
  else if (code >= 400) word = WORDS[code] ?? "Rejected";
  // A thrown error behind a success code (a stream that broke) is not "OK".
  else if (failed) word = "Failed";
  else word = code >= 300 ? "Redirect" : "OK";
  return { word, code, failed };
}
