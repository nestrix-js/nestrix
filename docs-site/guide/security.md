# Security model

This page explains who can open the dashboard, how to set up authentication, and what the dashboard can expose.

The dashboard is closed unless something positive opens it, and its API never emits CORS headers. There are two ways to open it: `ui: 'auto'` for development, and `ui: { enabled: true, auth }` for everything else.

## Local-only default (`ui: 'auto'`)

`ui` defaults to `'auto'`, so installing `@nestrix-js/ui` is enough in development. The dashboard is served only while all of these hold:

- `NODE_ENV` is `development` or unset. Any other value, an empty string included, turns it off for the whole run, and Nestrix logs one line saying so.
- The request's socket peer is loopback (`127.0.0.0/8`, `::1`, `::ffff:127.x.y.z`), its `Host` header names a loopback host, and none of `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP` and `Via` is present. Nestrix reads the raw socket and raw headers, never `req.ip` or `req.hostname`, which follow client-supplied headers when your app trusts proxies.
- The request carries the startup token cookie.

```mermaid
flowchart TD
  R[A request for the dashboard] --> E{NODE_ENV is development or unset?}
  E -->|no| X[404, nothing in it]
  E -->|yes| L{From this machine, not through a proxy?}
  L -->|no| X
  L -->|yes| T{Has the startup cookie?}
  T -->|no| P[403: open the link from the log]
  T -->|yes| D[Dashboard]
```

A request that fails any other check gets a bare `404` with an empty body. A loopback request without the cookie gets a `403` page telling you to open the link from the log.

## Startup token

When the app starts listening, Nestrix logs a link with a fresh random token. Opening it (from loopback only) sets an `HttpOnly`, `SameSite=Strict` session cookie scoped to the dashboard path, named `nestrix_session_<port>`, and redirects without the token in the address bar. Each start makes a new token.

**Why it exists.** The loopback checks cannot tell a browser on your machine from a reverse proxy on the same host. nginx's usual `proxy_pass http://127.0.0.1:3000` adds no forwarding header and rewrites `Host`, so every request through it looks local. With `NODE_ENV` unset, that would put the dashboard on the internet. The proxy's visitors do not have the token, so with it the dashboard stays closed. Set `NODE_ENV` in deployed environments anyway.

`ui: { startupToken: false }` drops the check. Use it only when the app is never behind a proxy on its own host, or when `NODE_ENV` is always set.

## Authentication for everything else

```ts
NestrixModule.forRoot({
  ui: {
    enabled: true,
    auth: { token: process.env.NESTRIX_UI_TOKEN ?? "" }, // at least 32 characters
  },
});
```

With `enabled: true` the dashboard is served in any environment to requests that pass `auth`, and to nobody else. There is no loopback or `NODE_ENV` check. `enabled: true` without `auth` leaves the dashboard off, logs an error and starts the app. So does any invalid `ui` value: unlike other options, `ui` never throws at startup.

**`auth: { token }`.** At least 32 characters (`openssl rand -hex 32`), compared in constant time. Tools send `Authorization: Bearer <token>`. Browsers open `https://your-host/_nestrix/auth?token=<token>` once and get a session cookie (`HttpOnly`, `SameSite=Strict`, `Secure` unless the request came from loopback). That link puts the token in the URL, so it lands in proxy logs and browser history: prefer the header for tools, and rotate the token if it leaked.

**`auth: { authorize(request) }`.** Called for every dashboard request with the raw adapter request, **before any Nest guard has run**, so `request.user` is not populated: read the headers or cookies yourself. Only `true` allows. A throw, a rejection, any other value or no answer within 10 seconds denies.

```ts
auth: {
  authorize: async (request) => {
    const { headers } = request as { headers: IncomingHttpHeaders };
    return isOperator(headers.authorization);
  },
},
```

With `enabled: 'auto'` and an `auth`, both apply: the local-only rules, the startup token and `auth`.

Every mode that serves the dashboard also rejects requests with `Sec-Fetch-Site: cross-site`. A denied request always gets the bare `404`.

## No CORS

The dashboard never sends CORS allow headers, whatever your CORS setup, and removes any `Access-Control-*` header a host layer added. Preflight requests are answered by your CORS layer, not Nestrix. A page on another origin could send a request but could not read the answer, and in `'auto'` mode the cookie is `SameSite=Strict`. For the read-only routes this is a known limit and not a hole; the one route that changes state has its own protection, below.

## Starting a CPU capture

Starting a [profiler](./dashboard#profiler) capture (`POST <path>/api/v1/profiles`) is the dashboard's only request that changes anything. The [MCP server](./mcp) can start one too: it sends the same-origin headers itself, alongside the token. It must first pass the same access rules as every other dashboard request (a refusal there is the bare `404`), and then all of these, or it is refused before any capture starts:

- `Sec-Fetch-Site: same-origin`, sent exactly once. Browsers set this header and pages cannot; a page on another port of the same host is `same-site` and is refused. Browsers send it only to HTTPS or localhost origins, so **starting a capture needs HTTPS or localhost**: over plain HTTP to another host every start gets `403` although the dashboard shows the button (the dashboard explains this). Use HTTPS, `localhost` or an SSH tunnel.
- Exactly one `Origin` header, equal to the server's own origin: the request's `Host` with `http` or `https` (on a TLS socket, `https` only). Behind a reverse proxy, pass the original `Host` (nginx: `proxy_set_header Host $host;`), or starts are refused.
- `Content-Type: application/json`, which a cross-site form or a plain `fetch` cannot send without a preflight.
- A `Content-Length` of at most 1,024 bytes (no chunked body), holding a JSON object with only `durationSeconds`.

Refusals are `403`, `415`, `411`, `413` or `400` with a JSON error, never with CORS headers. A start within 10 seconds of the previous capture's end is refused with `429`, a `Retry-After` header and `retryAfterSeconds` in the body.

One exception to "never with CORS headers": a body parser of your host can answer first. Express, Fastify and `@nestjs/platform-node` answer malformed JSON, and Fastify answers an unsupported content type (`415`), on the start route with your CORS headers before the dashboard's access check runs. The body is the host's generic parser message, and a path that is not registered at all answers identically, so nothing about the dashboard leaks. The profiler is only offered where the dashboard is authenticated (`enabled: true` with `auth`, or `'auto'` with the startup token or `auth`), and `ui.profiler: false` removes the route.

## Standalone server API tokens

The [standalone server](./standalone-server#api-tokens) can issue named API tokens for tools such as the [MCP server](./mcp). A token is **read-only**: it works as `Authorization: Bearer nxt_...` on `GET` and `HEAD` of the query API's read routes (`/api/v1/meta`, `traces`, `traces/timeline`, `trace`, `trace/logs`, `errors`, `errors/groups`, `errors/insights`, `routes`, `routes/histogram`, `routes/compare`, `routes/explain`, `overview`, `classes`, `queries`, `map`, `dependencies`, `logs`, `metrics/catalog`, `metrics/series`, and the profiler's `instances` and `remote-profiles`) and is refused (401) on everything else: the dashboard pages, token management, alert and SLO routes (reads too, because alert rules hold webhook URLs), every write, and ingest. Ingest keys and API tokens never stand in for each other. Only the SHA-256 hash is stored, the secret is shown once, revoking takes effect on the next request, and tokens are never logged or accepted in a URL or cookie. Refused tokens count toward the login's failed-attempt budget, but each client may use only 5 of those a minute, so one client guessing tokens cannot lock out the others. Send tokens over HTTPS.

In an embedded dashboard the equivalent for tools is `ui.auth.token` sent as a bearer header.

## Where it sits

The dashboard's routes are registered with the HTTP adapter's own `get`, so they sit **outside the global prefix, URI versioning, guards, pipes and interceptors**. Host middleware, `helmet`, `compression` and `enableCors()` still apply. The dashboard sets its own `Content-Security-Policy` and other security headers, replacing the host's values.

## What the dashboard exposes

Only what is stored, after redaction: no request or response bodies, no bind parameters, no unlisted headers. See [Privacy](../faq#privacy).

**Log lines are free text.** The [logs shown next to a trace](./dashboard#logs-next-to-the-trace) are what your code logged, after the logger's `redact` option and without stack traces. Nestrix cannot know which words in a message are secret, so do not log secrets, and use `redact` for structured values. In the standalone server, only records that carry a trace id are kept unless you set `NESTRIX_LOGS=all`. Each is kept with its body cut to 8,192 characters and every attribute except `nestrix.log.context` dropped. `ui: { logs: false }` keeps no lines in an embedded dashboard.

**The profiler and the runtime view.** A CPU profile contains function names and file paths of your running code, not request data. The runtime view is served wherever the dashboard is. The profiler is offered only where the dashboard is authenticated, and not with `ui.profiler: false`.
