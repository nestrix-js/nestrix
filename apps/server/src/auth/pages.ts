/**
 * The server-rendered pages of the admin login: the form, and the page shown while no admin
 * password is configured. No script but `reopenPage()`, no inline style (CSP `LOGIN_CSP`); one stylesheet at
 * `LOGIN_CSS_PATH`. Every dynamic string is a constant chosen here, never request input.
 *
 * The look follows the dashboard's tokens (`packages/ui/app/styles.css`): a card in
 * the same dark frame, blue for the action, red for errors and amber for cautions, light and dark
 * by `prefers-color-scheme`. The CSP allows no images or fonts, so the mark is inline SVG and the
 * text is in the system's font.
 */
import { createHash } from "node:crypto";

export const LOGIN_PATH = "/login";
export const LOGOUT_PATH = "/logout";
export const LOGIN_CSS_PATH = "/login.css";
/** Starts an OIDC sign-in (issue #34); also the pending cookie's `Path`. */
export const OIDC_START_PATH = "/login/oidc";

export const PASSWORD_NOT_SET_MESSAGE =
  "The Nestrix dashboard and query API are disabled because NESTRIX_ADMIN_PASSWORD is not set. Set it (at least 12 characters), or configure single sign-on (NESTRIX_OIDC_ISSUER), and restart the server. Trace ingest at /v1/traces is not affected.";

export const LOGIN_CSS = `:root{color-scheme:light dark;--frame:oklch(.235 .058 262);--background:oklch(1 0 0);--foreground:oklch(.21 .035 262);--card:oklch(1 0 0);--muted-foreground:oklch(.47 .03 260);--border:oklch(.87 .015 258);--primary:#1d6fe0;--primary-foreground:oklch(1 0 0);--destructive:oklch(.577 .245 27.325);--destructive-text:oklch(.5 .21 27);--warning:oklch(.7 .16 70);--warning-text:oklch(.5 .12 65);--focus:oklch(.55 .2 260);--info:oklch(.5 .17 260);font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
@media (prefers-color-scheme:dark){:root{--frame:oklch(.135 .022 262);--background:oklch(.175 .024 262);--foreground:oklch(.965 .008 258);--card:oklch(.21 .027 262);--muted-foreground:oklch(.74 .025 258);--border:oklch(.8 .06 258 / 24%);--primary:#5aa2ff;--primary-foreground:oklch(.17 .03 262);--destructive-text:oklch(.7 .19 25);--warning:oklch(.8 .15 80);--warning-text:oklch(.8 .15 80);--focus:oklch(.72 .15 255);--info:oklch(.76 .12 255)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;gap:1.5rem;align-items:center;justify-content:center;padding:1rem;background:var(--frame);color:var(--foreground);-webkit-font-smoothing:antialiased}
main{width:min(24rem,100%);background:var(--card);border-radius:1rem;padding:2rem}
.brand{display:flex;align-items:center;gap:.6rem;color:#fff}
.mark{width:1.75rem;height:1.75rem;flex:none}
.mark .inner{fill:#5aa2ff}
h1{font-size:1.25rem;font-weight:600;letter-spacing:-.01em;margin:0}
h2{font-size:1.25rem;font-weight:600;letter-spacing:-.01em;margin:0 0 .25rem}
.lead{margin:0 0 1.25rem;color:var(--muted-foreground)}
form{display:flex;flex-direction:column;gap:.75rem}
label{font-size:.8125rem;font-weight:500}
input{font:inherit;font-size:.875rem;width:100%;height:2.25rem;padding:0 .75rem;border:1px solid var(--border);border-radius:.5rem;background:var(--background);color:var(--foreground)}
input:focus-visible,button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
button{font:inherit;font-size:.875rem;font-weight:500;height:2.25rem;padding:0 .75rem;border:1px solid var(--primary);border-radius:.5rem;background:var(--primary);color:var(--primary-foreground);cursor:pointer}
button:hover,a.button:hover{opacity:.9}
a.button{display:flex;align-items:center;justify-content:center;font-size:.875rem;font-weight:500;height:2.25rem;padding:0 .75rem;border:1px solid var(--primary);border-radius:.5rem;background:var(--primary);color:var(--primary-foreground);text-decoration:none}
a.button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.or{display:flex;align-items:center;gap:.5rem;margin:1rem 0;font-size:.75rem;color:var(--muted-foreground)}
.or::before,.or::after{content:"";flex:1;border-top:1px solid var(--border)}
.secondary{background:transparent;color:var(--foreground);border-color:var(--border)}
p{font-size:.875rem;line-height:1.5;margin:0}
.notice{display:flex;gap:.5rem;align-items:flex-start;padding:.625rem .75rem;border-radius:.5rem;border:1px solid var(--destructive);background:oklch(.577 .245 27.325 / 8%);color:var(--destructive-text)}
.notice.caution{border-color:var(--warning);background:oklch(.7 .16 70 / 10%);color:var(--foreground)}
.notice+a.button,.notice+.or{margin-top:.75rem}
.notice svg{width:1rem;height:1rem;flex:none;margin-top:.15rem}
.notice.caution svg{color:var(--warning-text)}
.hint{margin-top:1.25rem;font-size:.75rem;color:var(--muted-foreground)}
`;

// The dashboard's mark (`packages/ui/app/components/logo.tsx`), inline because the CSP allows no images.
const MARK = `<svg class="mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false"><path d="M5.5 28V15.5a10.5 10.5 0 0 1 21 0V28" fill="none" stroke="currentColor" stroke-width="5"/><path class="inner" d="M11.5 28V16a4.5 4.5 0 0 1 9 0v12z"/></svg>`;

const ALERT_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`;

function page(title: string, body: string, head = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<link rel="stylesheet" href="${LOGIN_CSS_PATH}">
${head}</head>
<body>
<div class="brand">${MARK}<h1>Nestrix</h1></div>
<main>
${body}
</main>
</body>
</html>
`;
}

/** Messages the login form can show. A closed set: nothing from the request is echoed. */
export type LoginNotice =
  | "wrong-password"
  | "password-disabled"
  | "sso-failed"
  | "sso-not-allowed"
  | "sso-unavailable"
  | "rate-limited"
  | "bad-origin"
  | "unavailable"
  | undefined;

const NOTICES: Readonly<Record<Exclude<LoginNotice, undefined>, string>> = {
  "wrong-password": "Incorrect password.",
  "password-disabled":
    "Signing in with the admin password is turned off on this server. Use single sign-on.",
  "sso-failed":
    "Single sign-on did not complete. Start again; if it keeps failing, ask the server's operator to check its log.",
  "sso-not-allowed":
    "Your account signed in, but it is not in a group that may open this dashboard. Ask an admin.",
  "sso-unavailable":
    "Single sign-on is unavailable: the identity provider cannot be reached. Try again shortly.",
  "rate-limited": "Too many attempts. Wait a minute and try again.",
  unavailable:
    "Signing in is unavailable: the server cannot reach its database. Try again shortly.",
  "bad-origin":
    "This sign-in request did not come from this server's own page. Reload the page and try again.",
};

/** Which ways of signing in the form offers. */
export interface LoginOptions {
  /** The admin password (break-glass when OIDC is on). */
  readonly password: boolean;
  /** Single sign-on: a link to `/login/oidc` (a link, not a form: the CSP's `form-action` would
   * block the redirect to the identity provider). */
  readonly oidc: boolean;
}

export function loginPage(
  notice: LoginNotice = undefined,
  options: LoginOptions = { password: true, oidc: false },
): string {
  const message =
    notice === undefined
      ? ""
      : `<p class="notice" role="alert">${ALERT_ICON}<span>${NOTICES[notice]}</span></p>\n`;
  const sso = options.oidc
    ? `<a class="button" href="${OIDC_START_PATH}">Sign in with single sign-on</a>\n`
    : "";
  const password = options.password
    ? `<form method="post" action="${LOGIN_PATH}">
<label for="password">${options.oidc ? "Break-glass admin password" : "Admin password"}</label>
<input id="password" name="password" type="password" autocomplete="current-password" required${options.oidc ? "" : " autofocus"}>
${options.oidc ? "" : message}<button type="submit"${options.oidc ? ' class="secondary"' : ""}>Sign in${options.oidc ? " with the password" : ""}</button>
</form>`
    : "";
  const lead = options.oidc
    ? "Sign in with your organisation's account to open the dashboard."
    : "Enter the admin password to open the dashboard.";
  return page(
    "Sign in · Nestrix",
    `<h2>Sign in</h2>
<p class="lead">${lead}</p>
${options.oidc ? message : ""}${sso}${options.oidc && options.password ? '<p class="or">or</p>\n' : ""}${password}${!options.oidc && !options.password ? message : ""}`,
  );
}

/**
 * Shown after a successful single sign-on: continues to `/` with a same-origin navigation (meta
 * refresh), so the browser sends the new `SameSite=Strict` cookie; a redirect from the callback
 * would still count as the identity provider's cross-site navigation.
 */
export function signedInPage(): string {
  return page(
    "Signed in · Nestrix",
    `<h2>Signed in</h2>
<p class="lead">Opening the dashboard…</p>
<a class="button" href="/">Continue</a>`,
    '<meta http-equiv="refresh" content="0;url=/">\n',
  );
}

/** Opens this address again from here. The other address in between makes it a new request, not a jump to its `#`. */
const REOPEN =
  'const to = location.href; history.replaceState(null, "", "/login"); location.replace(to);';

export const REOPEN_CSP = `default-src 'none'; style-src 'self'; script-src 'sha256-${createHash("sha256").update(REOPEN).digest("base64")}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

/**
 * The answer to a link on another site (an alert opened from web mail, a trace shared in a chat).
 * That request is refused what it asks for: it carries no `SameSite=Strict` cookie, and another
 * site made it. This page then opens the same address as the server's own, `#` included.
 */
export function reopenPage(): string {
  return page(
    "Nestrix",
    `<p class="lead">Opening the dashboard…</p>
<a class="button" href="/">Continue</a>`,
    `<script>${REOPEN}</script>\n`,
  );
}

export function passwordNotSetPage(): string {
  return page(
    "Dashboard disabled · Nestrix",
    `<h2>Dashboard disabled</h2>
<p class="notice caution">${ALERT_ICON}<span>${PASSWORD_NOT_SET_MESSAGE}</span></p>`,
  );
}
