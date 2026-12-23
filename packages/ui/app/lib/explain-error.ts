/** `"orders"` out of `relation "orders" does not exist`; the first quoted name of a message. */
const quoted = (message: string): string | undefined =>
  /["'`]([^"'`]+)["'`]/.exec(message)?.[1];

const named = (what: string, message: string, rest: string): string => {
  const name = quoted(message);
  return name ? `The ${what} ${name} ${rest}` : `A ${what} ${rest}`;
};

type Explain = (message: string) => string | undefined;

/** Postgres gives 42P01 to a missing FROM clause too; only a missing table may be called one. */
const missingTable: Explain = (m) =>
  /relation ["'].+["'] does not exist|table ["'].+["'] doesn't exist/i.test(m)
    ? named("table", m, "does not exist in the database.")
    : undefined;
const missingColumn: Explain = (m) => {
  const name = /column "?([\w.]+)"?/i.exec(m)?.[1] ?? quoted(m);
  return name
    ? `The column ${name} does not exist in the database.`
    : "A column does not exist in the database.";
};
const duplicate: Explain = () =>
  "A row with the same unique value already exists.";
const deadlock: Explain = () =>
  "Two transactions blocked each other, and the database stopped one.";
const tooMany: Explain = () => "The database has no free connection left.";
const login: Explain = () =>
  "The database refused the user name or the password.";
const address = (m: string): string =>
  /(?:ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\s+([\w.:[\]-]+)/.exec(
    m,
  )?.[1] ?? "";

/** By error code: Postgres SQLSTATE, MySQL and Node.js. Only codes with one clear meaning. */
const KNOWN: Record<string, Explain> = {
  "42P01": missingTable,
  "42703": missingColumn,
  "23505": duplicate,
  "23503": () =>
    "A row points to another row that does not exist, or is still pointed to.",
  "23502": (m) => {
    const name = quoted(m);
    return name
      ? `The column ${name} got no value, and it needs one.`
      : "A column got no value, and it needs one.";
  },
  "28P01": login,
  "3D000": (m) => named("database", m, "does not exist."),
  "40P01": deadlock,
  "53300": tooMany,
  "57014": () => "The database stopped the query, usually for taking too long.",
  ER_NO_SUCH_TABLE: missingTable,
  ER_BAD_FIELD_ERROR: missingColumn,
  ER_DUP_ENTRY: duplicate,
  ER_LOCK_DEADLOCK: deadlock,
  ER_CON_COUNT_ERROR: tooMany,
  ER_ACCESS_DENIED_ERROR: login,
  ECONNREFUSED: (m) =>
    `Nothing accepts connections at ${address(m) || "the address"}.`,
  ENOTFOUND: (m) =>
    address(m)
      ? `The host name ${address(m)} was not found.`
      : "The host name was not found.",
  ETIMEDOUT: (m) => `${address(m) || "The other side"} did not answer in time.`,
  ECONNRESET: () => "The other side closed the connection.",
};

/**
 * A known error in plain words; `undefined` for every other error, whose own message is then
 * shown. The code is the error type (as `pg` errors are recorded) or stands in the message (as
 * Node.js writes it).
 */
export function explainError(
  errorType: string | undefined,
  message: string,
): string | undefined {
  const code =
    errorType !== undefined && Object.hasOwn(KNOWN, errorType)
      ? errorType
      : /\b(?:ER_[A-Z_]+|E[A-Z]{6,})\b/.exec(message)?.[0];
  return code !== undefined && Object.hasOwn(KNOWN, code)
    ? KNOWN[code]?.(message)
    : undefined;
}
