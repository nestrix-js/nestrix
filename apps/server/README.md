# @nestrix-js/server

The standalone Nestrix server. One process, one port (default `4318`), backed by PostgreSQL 18:

| Path | What |
|---|---|
| `POST /v1/traces`, `/v1/logs` | OTLP/HTTP receiver (protobuf or JSON, optional gzip) |
| `POST /v1/metrics` | The same for metrics, only with `NESTRIX_METRICS=on` or `all` |
| `GET /livez`, `/readyz` | Health probes |
| `POST /v1/nestrix/*` | Remote CPU profiling, instance side: check-in and profile upload (ingest key) |
| `GET /api/v1/*` | Query API, the same shapes as the embedded dashboard, plus alert rules and remote profiles |
| `/` | The dashboard (the `@nestrix-js/ui` build) |
| `/login`, `/logout` | Admin sign-in |

Use it when you want history beyond one process's memory, several services in one place, or a dashboard that is not inside your app. It is private (not on npm) and distributed as a Docker image on GHCR (`linux/amd64` and `linux/arm64`, with build provenance and an SBOM). Tags are `<version>` (for example `0.18.7`) and `latest`, the newest stable release.

## Run with Docker

Without cloning the repository:

```bash
docker pull ghcr.io/nestrix-js/nestrix-server:0.18.8@sha256:adc0daed30807399fbfeeecd341b5b92f86b89e35b0433e395c375db5f9dc601
docker run -p 4318:4318 -e DATABASE_URL=postgres://… -e NESTRIX_INGEST_KEYS=… -e NESTRIX_ADMIN_PASSWORD=… ghcr.io/nestrix-js/nestrix-server:0.18.8@sha256:adc0daed30807399fbfeeecd341b5b92f86b89e35b0433e395c375db5f9dc601
```

The image is pinned by version and digest so a re-pushed tag cannot change what runs; `:latest` also exists but moves. How to read the digest of a release, sizing, storage growth, backup and restore, upgrades and TLS are in [docs-site/guide/production.md](../../docs-site/guide/production.md); a Docker Swarm stack is in [`deploy/swarm/`](../../deploy/swarm/README.md) and a Helm chart in [`deploy/helm/nestrix-server/`](../../deploy/helm/nestrix-server/README.md).

`examples/standalone/` has a compose file with PostgreSQL, this image and two services (one with two replicas), and a snippet for adding the server to an existing compose project.

### Several services and replicas

Point every service at the server with `OTEL_EXPORTER_OTLP_ENDPOINT` (and the ingest key in `OTEL_EXPORTER_OTLP_HEADERS`). Services are grouped by `service.name`, so replicas of one service show up as one service. Nestrix gives each process a random `service.instance.id` resource attribute, visible in the trace's resource; set it yourself (for example `OTEL_RESOURCE_ATTRIBUTES=service.instance.id=$HOSTNAME`) for stable names.

### Build from source

`docker-compose.yml` in this directory builds the image and starts it with PostgreSQL 18:

```bash
cd apps/server
cp example.env .env        # then set NESTRIX_ADMIN_PASSWORD (at least 12 characters)
docker compose up --build
```

The dashboard is at <http://localhost:4318>; sign in at `/login` with the admin password. `docker compose down -v` removes the stack and its data.

**The compose file is a demo.** It sets `NESTRIX_INGEST_AUTH=none`, so any client that can reach the port may send spans without a key, and its database trusts connections inside the compose network (no password; no published port). For anything shared, remove the opt-out, set `NESTRIX_INGEST_KEYS` and give the database a password.

To build the image alone (from the repository root; it runs as the unprivileged `node` user and exposes 4318):

```bash
docker build -f apps/server/Dockerfile -t nestrix-server .
docker run -p 4318:4318 -e DATABASE_URL=postgres://… -e NESTRIX_INGEST_KEYS=… -e NESTRIX_ADMIN_PASSWORD=… nestrix-server
```

The image's health check requests `/readyz` (below) and passes only on 200.

### Health probes

Two routes answer without a login or an API key, are never redirected to `/login`, are not counted by the login or ingest rate limits, are not traced, and carry no data:

| Route | Answers |
|---|---|
| `GET /livez` | `200 {"status":"ok"}` while the process serves HTTP. Does not look at the database. |
| `GET /readyz` | `200 {"status":"ok"}` when `SELECT 1` succeeds within 2 seconds, every migration file is recorded as applied and a partition exists for today in every table. Otherwise `503 {"status":"unavailable","reason":"…"}` with `database` (unreachable, refused or too slow), `migrations` or `partitions`; and `503` with `shutting-down` from the moment shutdown begins, so an orchestrator stops sending traffic first. |

Stopping PostgreSQL turns `/readyz` to 503 on the next probe and back to 200 within a probe or two after it returns (a pooled connection that died with the database is discarded first); `/livez` stays 200. The database check has a connection of its own, so neither a busy ingest nor slow dashboard pages read as not ready. Concurrent probes share one check.

Docker Compose (the image already has this check; the form is for another image or for tuning):

```yaml
services:
  nestrix:
    image: ghcr.io/nestrix-js/nestrix-server:0.18.8@sha256:adc0daed30807399fbfeeecd341b5b92f86b89e35b0433e395c375db5f9dc601
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:4318/readyz').then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))"]
      interval: 5s
      timeout: 3s
      start_period: 10s
      retries: 3
```

Docker Swarm takes the same `healthcheck` in the stack file, under the service.

Kubernetes:

```yaml
livenessProbe:
  httpGet: { path: /livez, port: 4318 }
  periodSeconds: 10
  failureThreshold: 3
readinessProbe:
  httpGet: { path: /readyz, port: 4318 }
  periodSeconds: 5
  timeoutSeconds: 3
  failureThreshold: 2
startupProbe:
  httpGet: { path: /readyz, port: 4318 }
  periodSeconds: 2
  failureThreshold: 30
```

Use `/livez` for liveness: a database outage should take the instance out of the Service, not restart it. A load balancer takes `/readyz`.

### Secrets from files

Docker Swarm secrets and Kubernetes secret volumes arrive as files. For `DATABASE_URL`, `NESTRIX_INGEST_KEYS`, `NESTRIX_ADMIN_PASSWORD` and `NESTRIX_SESSION_SECRET`, set `<NAME>_FILE` to the file's path instead (for example `NESTRIX_ADMIN_PASSWORD_FILE=/run/secrets/nestrix_admin_password`). The file is read once at start and one trailing line break (`\n` or `\r\n`) is removed. Setting both `X` and `X_FILE`, a missing or unreadable file and an empty file are configuration errors; the message names the variable and the path, never the content. The value is then checked like any other (lengths, URL form).

`DATABASE_PASSWORD_FILE` keeps the password out of the URL: set `DATABASE_URL` (or `DATABASE_URL_FILE`) to `postgres://user@host:5432/db` and the file's content becomes that user's password (percent-encoded for you). It is an error if the URL already has a password (in the user information or as `?password=`) or has no user name; there is no precedence rule to remember.

```yaml
services:
  nestrix:
    image: ghcr.io/nestrix-js/nestrix-server:0.18.8@sha256:adc0daed30807399fbfeeecd341b5b92f86b89e35b0433e395c375db5f9dc601
    environment:
      DATABASE_URL: postgres://nestrix@postgres:5432/nestrix
      DATABASE_PASSWORD_FILE: /run/secrets/db_password
      NESTRIX_INGEST_KEYS_FILE: /run/secrets/nestrix_ingest_keys
      NESTRIX_ADMIN_PASSWORD_FILE: /run/secrets/nestrix_admin_password
    secrets: [db_password, nestrix_ingest_keys, nestrix_admin_password]
```

## Point your apps at it

Set the standard OpenTelemetry variables in each service. With a Nestrix-instrumented Nest app or any OTLP/HTTP trace exporter:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://nestrix.internal:4318
# when ingest keys are set:
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer <one of NESTRIX_INGEST_KEYS>
```

The key may instead be sent as `x-nestrix-key: <key>`. Keys are compared in constant time. With neither `NESTRIX_INGEST_KEYS` nor `NESTRIX_INGEST_AUTH=none`, ingest answers 401 to everything and a start-up log line says how to configure it.

**`/v1/traces` and `/v1/logs` are accepted.** Logs are kept only as context for a trace: a log record that carries a trace id is stored next to its trace (at most 200 per trace) and shown in the trace view; a record without one is accepted and discarded. Set `NESTRIX_LOGS=all` to keep every record and search them (see "Log search" below); by default the server is not a log backend. `/v1/metrics` is off unless `NESTRIX_METRICS=on` (the runtime metrics) or `all` (the application's own too; see "Historical metrics (optional)" below); for more than that, send metrics to an OpenTelemetry Collector.

## Configuration

Read once from the environment at start and validated. A bad value exits with one message listing every problem; secret values are never echoed. The secrets (`DATABASE_URL`, `NESTRIX_INGEST_KEYS`, `NESTRIX_ADMIN_PASSWORD`, `NESTRIX_SESSION_SECRET`, `NESTRIX_OIDC_CLIENT_SECRET`) also accept a `_FILE` form.

| Variable | Default | Validation and meaning |
|---|---|---|
| `DATABASE_URL` | required | A `postgres://` or `postgresql://` URL. Or `DATABASE_URL_FILE`; see "Secrets from files". |
| `DATABASE_PASSWORD_FILE` | unset | Path of a file holding the database password, added to the user of `DATABASE_URL`. An error if the URL already has a password or no user name. |
| `NESTRIX_LOG_FORMAT` | `json` when `NODE_ENV=production` (the image sets it), else `text` | `json`: one JSON object per line (`level`, `timestamp`, `pid`, `context`, `message`), no colours. `text`: Nest's text lines. |
| `NESTRIX_LOG_LEVEL` | `info` | `verbose`, `debug`, `info`, `warn`, `error` or `fatal` (`log` is accepted for `info`). At `info` and above the lines that list every mapped route are not written; `debug` and `verbose` show them. |
| `PORT` | `4318` | Whole number, 1 to 65535. |
| `NESTRIX_INGEST_KEYS` | none | Comma-separated keys, each at least 32 characters, optionally bound to an environment as `<environment>:<key>` (see "Environments"). Or `NESTRIX_INGEST_KEYS_FILE`. |
| `NESTRIX_INGEST_AUTH` | unset | Only `none` is accepted: an explicit opt-out of ingest authentication, logged as a warning on every start. Setting it together with `NESTRIX_INGEST_KEYS` is an error. |
| `NESTRIX_ADMIN_PASSWORD` | none | At least 12 characters. Or `NESTRIX_ADMIN_PASSWORD_FILE`. Without it (and without single sign-on) the UI, `/login` and the query API answer 503 and a log line says why; ingest still works. With single sign-on it is the break-glass admin login. |
| `NESTRIX_ADMIN_PASSWORD_LOGIN` | `true` | `true` or `false`. `false` turns the admin password off as a way to sign in (existing password sessions are refused too); accepted only with `NESTRIX_OIDC_ISSUER`. |
| `NESTRIX_SESSION_SECRET` | random per start | At least 32 characters. Or `NESTRIX_SESSION_SECRET_FILE`. With the admin password, the session signing key. Set it (the same value on every instance) so sessions survive restarts and work on every instance; unset, sessions end at restart and work only on the instance that issued them. See "Admin login". |
| `NESTRIX_TRUSTED_PROXIES` | unset | Comma-separated IPv4 and IPv6 CIDRs or single addresses (`10.0.0.0/8, 2001:db8::/32, 192.168.1.7`) of your reverse proxies or load balancers. Only a connection from one of them may name the client in `X-Forwarded-For`, which the login limit then keys on. An invalid entry is a configuration error. See "Admin login". |
| `NESTRIX_OIDC_ISSUER` | unset | Turns on single sign-on (see "Users, roles and single sign-on"). The identity provider's issuer URL exactly as it appears in its ID tokens' `iss`: `https://`, or `http://` to `localhost`/`127.x`/`[::1]` only, without credentials, query or fragment. Every other `NESTRIX_OIDC_*` variable is an error without it. |
| `NESTRIX_OIDC_CLIENT_ID` | required with the issuer | The client (application) id registered at the provider; at most 512 characters. |
| `NESTRIX_OIDC_CLIENT_SECRET` | required with the issuer | The client secret. Or `NESTRIX_OIDC_CLIENT_SECRET_FILE`. Sent to the token endpoint only (HTTP Basic, or in the form when the provider lists only `client_secret_post`); never logged. |
| `NESTRIX_OIDC_REDIRECT_URL` | `NESTRIX_PUBLIC_URL` + `/login/oidc/callback` | The callback URL registered at the provider. One of the two is required with the issuer; never taken from the request's `Host`. |
| `NESTRIX_OIDC_SCOPES` | `openid email profile` | Space- or comma-separated; must include `openid`. Add the scope your provider needs for the role claim (for example `groups`). |
| `NESTRIX_OIDC_ROLE_CLAIM` | `groups` | The top-level ID-token claim whose values (a string or an array of strings) decide the role. Matched exactly. |
| `NESTRIX_OIDC_ADMIN_GROUPS` | empty | Comma-separated claim values that make a user an admin. `*` is refused. |
| `NESTRIX_OIDC_ALLOWED_GROUPS` | empty | Comma-separated claim values that let a user in as a viewer; `*` lets in every user the provider signs in for this client. At least one of the two lists is required. |
| `NESTRIX_OIDC_SESSION_SECONDS` | `3600` | Whole number, 300 to 28 800. How long a single sign-on session lasts (absolute); after it the user signs in again, and the role is mapped again. |
| `NESTRIX_RETENTION_DAYS` | `7` | Whole number, 1 to 3650. Also how long the audit log is kept. |
| `NESTRIX_LOGS` | `trace` | `trace` keeps only log records that carry a trace id (200 per trace); `all` keeps every record and enables log search over them (D-106). |
| `NESTRIX_LOG_RETENTION_DAYS` | `NESTRIX_RETENTION_DAYS` | Days of log lines kept; 1 to `NESTRIX_RETENTION_DAYS`. |
| `NESTRIX_LOGS_MAX_PER_TRACE` | `1000` | `all` only: lines kept per trace, 200 to 100000. |
| `NESTRIX_LOGS_MAX_PER_MINUTE` | `30000` | `all` only: lines this process stores per minute; more are dropped and counted. |
| `NESTRIX_LOG_SEARCH_CONCURRENCY` | `2` | Whole number, 1 to 16. Log searches this process runs at once; more answer `503` with `Retry-After: 1`. |
| `NESTRIX_METRICS` | `off` | `on`, `all` or `off`. `on` accepts Nestrix's runtime metrics on `POST /v1/metrics` and serves them from `GET /api/v1/metrics/*`; `all` also keeps the application's own metrics of any name; see "Historical metrics (optional)". |
| `NESTRIX_METRICS_MAX_SERIES_PER_SERVICE` | `2000` | Whole number, 10 to 1 000 000. Active metric series per service, per server process. |
| `NESTRIX_METRICS_MAX_SERIES` | `20000` | Whole number, 10 to 10 000 000. Active metric series in all, per server process. |
| `NESTRIX_METRICS_MAX_NAMES_PER_SERVICE` | `200` | Whole number, 1 to 100 000. With `NESTRIX_METRICS=all`: application metric names active per service, per server process (the runtime catalog's names do not count). |
| `NESTRIX_INDEXED_ATTRIBUTES` | unset (nothing indexed) | Comma-separated span attribute keys (`tenant.id,app.client_id`), at most 16, each a letter then letters, digits, `_`, `.` or `-`. Their values are stored per trace at ingest and can then filter the trace list, the timeline, the errors and the error groups with `attr.<key>=<value>` (dashboard, query API, MCP tools). A key not listed is a `400`. Only spans ingested while a key is listed are indexed: adding a key later does not backfill. An invalid entry is a configuration error. See "Attribute filters". |
| `NESTRIX_MAX_SPANS_PER_TRACE` | `50000` | Whole number, 1 000 to 10 000 000. Spans stored per trace; see "Span limit per trace". |
| `NESTRIX_INGEST_MEMORY_BUDGET_MB` | unset (320) | Whole number, 32 to 1024, in MiB (1 MiB = 1 048 576 bytes). Memory for ingest requests in flight, whole server. Below 320 the per-request limits shrink in proportion, so one request at every limit still fits: 20 MiB body, 100 000 spans, 400 000 messages and 1 200 000 JSON values at 320 become 2 MiB, 10 000, 40 000 and 120 000 at 32. Above 320 they stay at the default and more requests are in flight at once. Size the container from it: see "Memory budget" under "Ingest". The effective limits are logged at start when it is set. |
| `NESTRIX_QUERY_TIMEOUT_MS` | `30000` | 1000 to 600000. The longest one of the dashboard's database statements may run; the page then answers `503` `query_timeout`. See "Database connections" below. |
| `NESTRIX_MAX_CONNECTIONS` | `1024` | Whole number, 1 to 1 000 000. Node's `server.maxConnections`. |
| `NESTRIX_WEBHOOK_ALLOWED_HOSTS` | empty | Comma-separated host names or IP addresses (no scheme, port or path) that alert webhooks may reach although they resolve to private addresses. |
| `NESTRIX_PUBLIC_URL` | unset | `http://` or `https://` address of the dashboard, without credentials, query or fragment. Put in alert notifications as a link. |

Not configurable by environment: the ingest rate limit, the ingest limits below other than through `NESTRIX_INGEST_MEMORY_BUDGET_MB`, and the HTTP timeouts (`requestTimeout` 60 s, `headersTimeout` 10 s, both checked every 2 s).

## Environments

Send staging and production (and several products) to one server and look at each separately. The environment of a record is the resource's `deployment.environment.name` (else the deprecated `deployment.environment`); the dashboard shows an Environment selector when the server holds more than one, every query takes `environment` beside `service`, and the MCP tools take it too. Without it every environment is shown together. The value `unset` selects the data without an environment, which includes everything stored before the upgrade. Alert rules and SLOs have an `environment` field (`null` watches every environment, as before).

An app's resource attribute is only a claim. To make "a staging key cannot write production data" true, bind each key to an environment:

```
NESTRIX_INGEST_KEYS=production:<key-1>,staging:<key-2>,<key-3-unbound>
```

Anything sent with a bound key is stored under that environment, whatever its resource says, and so is that app's remote-profiling check-in. An entry with a `:` is always read as `<environment>:<key>` (1 to 64 letters, digits, `.`, `_` or `-`; `unset` is refused), so a key that contains a `:` cannot be used. Not available yet: keys managed in the dashboard, and retention per environment.

## Attribute filters

Apps set attributes such as a tenant id with the `context` option or `setTraceAttributes()` of `@nestrix-js/nestjs` (its README, "Tenants, request ids and other attributes"). The server stores nothing extra for them unless `NESTRIX_INDEXED_ATTRIBUTES` lists the key: then each trace's value (its root span's, else the first span's that has the key, as text) goes into `traces.indexed_attributes`, and `attr.<key>=<value>` matches it exactly. `meta.attributeFilters` lists the indexed keys, and the dashboard offers them as a filter. Up to 4 filters per request; values up to 256 characters.

Request ids: the recorded `x-request-id` request and response header values of a trace's spans (the app's default header allowlist records them) are kept in `traces.request_ids`, at most 16 per trace, so the trace list's `search` finds a trace by the exact id a customer quotes. This is a copy of a value already stored on the span, not a new one.

## Admin login

- `POST /login` checks the password in constant time and sets an `HttpOnly`, `SameSite=Strict` cookie, valid for 8 hours from sign-in (absolute, not extended). The cookie is `Secure` unless the request is plain HTTP to a loopback host.
- **Sessions survive restarts and work on every instance** when `NESTRIX_SESSION_SECRET` is set: the cookie is signed with a key derived from that secret and the admin password only. Without the variable a random secret is drawn at each start, so a restart signs everyone out and a cookie works only on the instance that issued it (a log line at start says so). Changing the admin password ends every session.
- **Sign-out** (`POST /logout`) is stored in PostgreSQL until the session would have expired, and every request with a session cookie is checked against it, so a sign-out on one instance is refused by the next request on any other, with no delay. Requests without a validly signed cookie never reach the database. The same check refuses a cookie past its expiry on the database's clock, so an instance whose clock runs behind cannot accept an expired or signed-out cookie.
- **If the database cannot answer**, the server refuses rather than guesses: a request with a session cookie answers 503 (`Retry-After: 5`), `POST /login` answers 503 without checking the password, and `POST /logout` answers 503 and keeps the cookie, so you can retry instead of believing a cookie is dead while it still works.
- The cookie name includes the port the server listens on (`nestrix_admin_<port>`), because browsers share cookies across ports on one host.
- Rate limits: 5 login attempts per minute per client address (IPv6 by /64), counted on every attempt, and a global budget of 60 failed logins a minute across all clients; once it is spent every `POST /login` answers 429 until the oldest failure leaves the minute. Both are kept in PostgreSQL and shared by every instance, using the database's clock. An attempt that the client's own limit admits takes a slot of the global budget before the password is checked, in one atomic step across all instances, and gives it back if the password is right; so even a burst of simultaneous attempts from many addresses gets at most 60 a minute to the password check, and the rest answer 429. One address flooding the login holds at most its own 5 slots, so it cannot lock out admins at other addresses. Each instance also keeps the same per-client window in memory and checks it first, so a flood's excess is refused (429) without touching the database; and at most 2 login-limit transactions use database connections at once per instance (the pool has 10, shared with ingest and the dashboard). Further attempts wait in memory, holding no connection, up to 500 for up to 5 seconds, and beyond that answer 429 with `Retry-After: 1`.
- **Client address.** By default the limit keys on the connection's address and `X-Forwarded-For` is ignored, so behind a proxy all visitors share one limit. Set `NESTRIX_TRUSTED_PROXIES` to your proxies' addresses to key on the real client: only when the connection comes from one of them, `X-Forwarded-For` is read from right to left (every line, in order), trusted proxies are skipped, and the first address that is not one of them is the client. An entry that is not an IP address stops the walk at the last trusted hop. `Forwarded` and `X-Real-IP` are not read. List only proxies that overwrite or append to `X-Forwarded-For`: a trusted proxy that passes on a client's header unchanged lets that client choose its key (the global budget still applies). Trusting everything (`0.0.0.0/0, ::/0`) lets any client pick its key.
- Every request except the ingest routes (`/v1/traces`, `/v1/logs`, `/v1/nestrix/check-in`, `/v1/nestrix/profiles/…`), `/login` and `/logout` needs a session, including paths added later; the query API's read routes also accept an API token (below). A state-changing request needs a same-origin `Origin` header. The API never emits CORS headers, so a browser page on another origin cannot read it.
- **Behind a reverse proxy:** pass the `Host` header through (`proxy_set_header Host $host;` in nginx), or the `Origin` check fails and login answers 403. Serve it over HTTPS: on a non-loopback host the cookie is `Secure`, so a browser will not send it over plain HTTP. Set `NESTRIX_TRUSTED_PROXIES` to the proxy's address so each visitor gets its own login limit (above).

## Users, roles and single sign-on

With `NESTRIX_OIDC_ISSUER` set, each person signs in with your identity provider (OpenID Connect: authorization code flow with PKCE). The admin password stays as a break-glass admin login unless `NESTRIX_ADMIN_PASSWORD_LOGIN=false`.

- **Register the server at your provider** as a confidential web client with the redirect URL `https://<your dashboard>/login/oidc/callback` (or `NESTRIX_OIDC_REDIRECT_URL`), and have the provider put the user's groups (or roles) in the ID token under the claim named by `NESTRIX_OIDC_ROLE_CLAIM`.
- **Two roles.** `admin`: everything, as the password login always could. `viewer`: every page and every read of the query API; no change to alert rules or SLOs, no test webhook, no API tokens (not even the list), no remote CPU capture, no audit log. A viewer sees alert rules with the webhook URL cut to its scheme and host (`https://hooks.slack.com/…`), because such a URL is often the credential to post to the channel. A member of a group in `NESTRIX_OIDC_ADMIN_GROUPS` is an admin; otherwise a member of a group in `NESTRIX_OIDC_ALLOWED_GROUPS` (or anyone, with `*`) is a viewer; anyone else is refused (403, "not in a group that may open this dashboard").
- **What a viewer is refused:** any request with a method other than `GET`/`HEAD` answers 403 (`{"error":{"code":"forbidden"}}`) before it reaches a route, and the admin-only reads (`/api/v1/tokens`, `/api/v1/audit`) answer 403 too. The dashboard learns the role from `GET /api/v1/meta` (`access.role`), so it can hide what a viewer cannot do; the server decides either way.
- **Users** are created at their first sign-in (table `dashboard_users`: issuer, subject, email and name as the provider sent them, role, last sign-in). There is nothing to create beforehand. Email and name are shown, never used to decide access: the user is the (issuer, subject) pair.
- **Ending access.** The role is read from the table on every request, so a change applies to open sessions at their next request. A single sign-on session lasts `NESTRIX_OIDC_SESSION_SECONDS` (default 1 hour); then the browser goes through the provider again. A person removed at the provider cannot sign in again, and a person moved out of every allowed group is refused at that sign-in, which also ends their other open sessions at once. So access ends at most one session length after the change at the provider. To end it at once, delete the user's row: `DELETE FROM dashboard_users WHERE email = '...';`, which refuses every open session of theirs at the next request (a later sign-in creates the row again if the provider still allows it). A user the mapping refused stays cut off from the sessions they had before: if they are added back to a group, they sign in again and only the new session works.
- **`NESTRIX_OIDC_ALLOWED_GROUPS="*"` admits everyone the provider signs in.** With a public provider (for example `accounts.google.com` with an external consent screen) that is every account of the provider, as a viewer: they can read every trace, error and log line. Restrict by a claim instead. For Google Workspace, `NESTRIX_OIDC_ROLE_CLAIM=hd` and `NESTRIX_OIDC_ALLOWED_GROUPS=example.com` admit only accounts whose ID token carries `hd: "example.com"` (a string claim is read as one value, matched exactly; accounts without the claim, such as personal ones, are refused). Use `*` only with a provider that signs in your own people.
- **Sign-in checks.** The provider's metadata comes from `<issuer>/.well-known/openid-configuration` and must name the same issuer; its endpoints must be `https://`. The `state` (in a signed, `HttpOnly`, `SameSite=Lax` cookie on `/login/oidc`, 10 minutes), the PKCE verifier and the `nonce` are 32 random bytes each, per sign-in. The ID token must be signed (RS256/384/512, PS256/384/512 or ES256/384/512, by a key from the provider's JWKS; `none` and HMAC are refused, RSA keys under 2048 bits are ignored) and carry the configured issuer, the client id in `aud` (and in `azp` when there are several audiences), an unexpired `exp`, a recent `iat` and the `nonce` sent, with 60 seconds of clock skew. Any failure refuses the sign-in (401) with a reason code in the audit log and in one throttled log line; nothing the provider sent is echoed. Metadata and keys are cached for an hour; an unknown key id refetches the keys at most once a minute. The callback counts against the login rate limit like `POST /login`, but only once its `state` matched the pending cookie: requests with a missing or wrong state answer 401 at no cost to the shared failed-login budget. The per-client sign-in window is 5 a minute: behind a reverse proxy without `NESTRIX_TRUSTED_PROXIES`, every user shares one client key, so five sign-ins a minute for everyone together. Set `NESTRIX_TRUSTED_PROXIES` to your proxy's address.
- **Sessions** use the same cookie as the password login (`nestrix_admin_<port>`, `HttpOnly`, `SameSite=Strict`), signed with a key derived from `NESTRIX_SESSION_SECRET`, the issuer and the client id. Set `NESTRIX_SESSION_SECRET` when you run several instances: the sign-in may start on one and come back to another. `POST /logout` ends a single sign-on session the same way as a password session (it does not sign the user out of the provider).
- **Audit log.** Sign-ins (and failed ones, with the reason), sign-outs, every change to alert rules, SLOs and API tokens, test webhooks and remote CPU captures are recorded with who, when and the client address (table `audit_log`, kept for `NESTRIX_RETENTION_DAYS`). Admins read it at `GET /api/v1/audit?limit=<1..200>&before=<id>` (newest first). Passwords, guesses, tokens and request bodies are never recorded. If an entry cannot be written the action still completes, and a warning is logged.

## API tokens

Read-only, revocable tokens let tools such as the Nestrix MCP server (`@nestrix-js/mcp`) read the query API without a browser session.

- **Create, list and revoke** them on the dashboard's **Settings** page, or with the API from a signed-in session: `POST /api/v1/tokens` with `{"name": "..."}` (answers the token once), `GET /api/v1/tokens` (names, display prefixes, created and last-used times; no secrets), `DELETE /api/v1/tokens/:id` (revoke). A token can never manage tokens. Writes need a same-origin `Origin`, like every write.
- A token looks like `nxt_` followed by 43 characters. The server stores only its SHA-256 hash and its first 8 characters for display, so a lost token cannot be shown again: revoke it and create another. At most 100 tokens can be active.
- **Use:** `Authorization: Bearer nxt_...`. Never in a query string or a cookie; those are ignored.
- **What a token reads:** `GET` and `HEAD` on every read route of the query API: `/api/v1/meta`, `/api/v1/traces` (and `/traces/timeline`), `/api/v1/trace` (and `/trace/logs`), `/api/v1/logs`, `/api/v1/errors` (and `/errors/groups`, `/errors/insights`), `/api/v1/routes` (and `/routes/histogram`, `/routes/compare`, `/routes/explain`), `/api/v1/classes`, `/api/v1/queries`, `/api/v1/map`, `/api/v1/dependencies`, `/api/v1/overview`, `/api/v1/metrics/catalog`, `/api/v1/metrics/series`, and the remote-profiling reads `/api/v1/instances`, `/api/v1/remote-profiles` (and `/:id`, `/:id/download`). Nothing else: a request with a token on the dashboard, `/login`, `/logout`, the token routes, alerts or SLOs (reads included: alert rules hold webhook URLs) or any write, starting a remote capture included, answers 401, even if it also carries a session cookie. The ingest routes (`/v1/traces`, `/v1/logs`, `/v1/nestrix/…`) take only ingest keys; an API token is not an ingest key and an ingest key is not an API token.
- **Revocation is immediate:** every request looks the token up in the database, so the next request after a revoke is refused.
- **Failures share the login's budget, within a per-client allowance:** a refused token counts toward the global budget of 60 failed logins a minute, but each client (by client address, as for the login limit) may count only 5 refused tokens a minute (kept in PostgreSQL like the login limit, so shared by every instance); beyond that its bad tokens answer 429 with `Retry-After` and are not counted. While the global budget is spent, further bad tokens answer 429 too, as `POST /login` does. A valid token is checked first and is never refused by either limit, so one client guessing tokens cannot lock out the others' tokens.
- Tokens work only while some sign-in is configured (`NESTRIX_ADMIN_PASSWORD` or single sign-on; otherwise the API answers 503). A token is always a viewer: it never reaches an admin route, and `GET /api/v1/meta` reports it as `access: { role: "viewer", kind: "token" }`. `last_used_at` is updated at most once a minute. Tokens are never logged.
- Only send tokens over HTTPS: on plain HTTP they cross the network in clear text.

```bash
curl -H "Authorization: Bearer $NESTRIX_TOKEN" https://nestrix.example.com/api/v1/routes
```

## Ingest

`POST /v1/traces` and `POST /v1/logs`. Accepted: `application/x-protobuf` and `application/json`, `Content-Encoding: gzip` or none. Responses use the request's content type. Spans that fail validation (bad ids, end before start, times far in the future) are rejected individually and reported through OTLP `partial_success`; so are log records (bad trace or span id, no time, a time far in the future). Both paths share the key, the limits below, the memory budget and the rate limit (one budget per key across both).

| Limit | Value |
|---|---|
| Request body | 20 MiB, applied to the compressed bytes and, separately, to the inflated size |
| Spans (or log records) per request | 100 000 |
| Protobuf submessages (or JSON objects) per request | 400 000 |
| JSON values (`{`, `[`, `,`) per request | 1 200 000 |
| Memory for requests in flight, whole server | 320 MiB (`NESTRIX_INGEST_MEMORY_BUDGET_MB`; below 320 the four limits above scale down with it, rounded down: the budget / 16 for the body) |
| Rate limit | 100 requests per second per key, burst 200 (per client address with `NESTRIX_INGEST_AUTH=none`) |

What the answers mean:

| Status | Meaning | Client should |
|---|---|---|
| 400 | Malformed body, bad gzip, or invalid UTF-8 | Not retry. |
| 401 | Missing or wrong key, or auth not configured | Fix the key. |
| 404 | A `/v1/…` path that is not an ingest route, such as `/v1/metrics` while `NESTRIX_METRICS` is `off` (no key needed) | Do not send that signal here. |
| 413 | Body or inflated body over 20 MiB (less with a smaller budget), or over a count cap, or a request too large for the memory budget | Send smaller batches; do not retry as is. |
| 415 | Unsupported `Content-Type` or `Content-Encoding` | Send protobuf or JSON, gzip or none. |
| 429 | Over the rate limit; has `Retry-After` | Retry after that many seconds. |
| 503 | Memory budget full (`Retry-After: 1`), the write queue is full, or the database is unavailable (`Retry-After: 5`) | Retry; OTLP exporters do. |

**Memory budget, what it counts and what it does not** (D-116). The 320 MiB budget is charged, per request, with each chunk of the body as it arrives (inflated bytes for gzip), the joined copy of a body that came in several chunks (so such a body is charged twice), and an estimate of what decoding allocates (per message, plus the bytes of every string; for JSON, twice the body). When a charge does not fit the answer is 503 with `Retry-After: 1`; a request that could never fit is 413. The budget bounds what requests in flight hold, not the process: buffers and objects of finished requests stay until the garbage collector frees them. Measured with 16 slow clients sending 19 MiB bodies (`benchmarks/results/ingest-memory.md`): peak resident memory 632 MiB in a Linux container with a 768 MiB limit (idle 133 MiB), killed for memory at 512 MiB. The 768 MiB limit in the Helm chart and the Swarm stack holds it.

**Choosing a budget** (`NESTRIX_INGEST_MEMORY_BUDGET_MB`, D-117). A smaller budget lets the container run in less memory; the cost is fewer large exports in flight at once (more 503s, which exporters retry) and smaller per-request limits (an exporter whose batches exceed them gets 413 and must send smaller batches: lower the SDK's or the Collector's batch size). Give the container at least **200 MiB + 1.6 × the budget**. The garbage left by finished requests is close to a fixed amount, not a share of the budget, so the 1.6 × alone is not enough at small budgets. Measured (`benchmarks/results/ingest-memory.md`, Linux container, memory sink, 16 slow clients sending bodies near the limit for 20 s, idle about 125 MiB):

| Budget | Limits per request | Peak resident memory, worst profile | Formula | Result |
|---|---|---|---|---|
| 32 MiB | 2 MiB, 10 000 spans | 227 MiB | 252 MiB | lived at 251 MiB (peak 217 MiB there) |
| 64 MiB | 4 MiB, 20 000 spans | 285 MiB | 303 MiB | lived at 302 MiB (peak 285 MiB there) |
| 128 MiB | 8 MiB, 40 000 spans | 373 MiB | 405 MiB | lived at 416 MiB; **killed for memory at 352 MiB** (what 135 MiB + 1.6 × 128 gives) |
| 320 MiB (default) | 20 MiB, 100 000 spans | 632 MiB (with PostgreSQL) | 712 MiB | lived at 768 MiB, killed at 512 MiB |

The small budgets were measured with the in-memory sink; the PostgreSQL driver and pool add some memory that was not measured there (the margin at 64 MiB was 17 MiB), so round the limit up.

The maximum is 1024 MiB: Node's default heap limit is about half of the container's memory and at most about 2 GiB (measured in the image: 408 MiB at a 768 MiB limit, 2 144 MiB at 4 and 8 GiB), and requests made of many small spans reached about 1.25 × the budget in heap use on a host, mostly garbage not yet collected (in a 768 MiB container at the default budget the heap peaked at 126 MiB). For more ingest, run more replicas. At small budgets, metric exports made mostly of exponential histograms are the first to hit the limits: their bucket counts are charged about 32 bytes per byte sent, so such an export above about budget / 32 (1 MiB at a 32 MiB budget) is refused with 413, which exporters do not retry. Export metrics more often, or lower the histogram's maximum size, when you set a small budget. At budgets under about 96 MiB, a 120-second remote CPU profile can exceed the JSON value limit (about two values per sample) and its upload is refused with 413 (the capture is shown as failed); the default 30-second capture fits at every budget.

The 20 MiB limit matches the OpenTelemetry Collector's OTLP receiver. A batch of 2 048 spans, as the SDK's batch processor sends them, is far below every cap.

### Log search

`GET /api/v1/logs` (also readable with an API token and through the MCP tool `search_logs`) and the dashboard's Logs page exist in every mode. With the default `NESTRIX_LOGS=trace` they search the lines the server stores under the behaviour below (only those with a trace id, 200 per trace); with `NESTRIX_LOGS=all` the server stores every log record it receives, with or without a trace id, up to `NESTRIX_LOGS_MAX_PER_TRACE` per trace. At most `NESTRIX_LOG_SEARCH_CONCURRENCY` searches run at once per process; more answer 503 with `Retry-After: 1`. Filters: service, [environment](#environments), minimum severity, text, trace id and a time range (default last 24 hours); results are newest first and paged with a cursor. `text` matches whole words by default (PostgreSQL full text search; quotes, `or` and `-word` work); `match=substring` is a case-insensitive scan of the time range, so narrow the range first (a scan over 15 seconds answers 503). Lines are cut to 8,192 characters and marked truncated; lines not stored because of the per-trace cap, the per-minute cap or the retention window are counted and shown next to the results. A line with a trace id links to the trace when that trace is stored. Storage is bounded by `NESTRIX_LOG_RETENTION_DAYS` and the two caps.

Upgrade note: migration `0021_logs_search.sql` adds `logs.truncated` and the `log_drops` table. The `ADD COLUMN` takes an `ACCESS EXCLUSIVE` lock on `logs` and its partitions, but rewrites nothing and commits at once (it waits for queries already running on `logs`, and new ones queue behind it for that moment). Migration `0022_logs_search_indexes.sql`, a separate transaction, builds four indexes on `logs`. A partitioned table's indexes cannot be built `CONCURRENTLY`, so it takes a `SHARE` lock on `logs` and each partition while they build: reads (search, trace view) and span ingest go on, log writes wait (a log export waits or answers 503 and is retried). On a large install pre-build the indexes first, without blocking writes; the migration then finds them and does nothing. The names must be exactly these, per partition `logs_pYYYYMMDD` (list them with `\d+ logs`), outside a transaction:

```sql
-- for each partition, the four indexes (outside a transaction):
CREATE INDEX CONCURRENTLY logs_pYYYYMMDD_time_idx ON logs_pYYYYMMDD (time_ns DESC, trace_id DESC, record_hash DESC);
CREATE INDEX CONCURRENTLY logs_pYYYYMMDD_service_time_idx ON logs_pYYYYMMDD (service_name, time_ns DESC, trace_id DESC, record_hash DESC);
CREATE INDEX CONCURRENTLY logs_pYYYYMMDD_errors_time_idx ON logs_pYYYYMMDD (time_ns DESC, trace_id DESC, record_hash DESC) WHERE severity_number >= 17;
CREATE INDEX CONCURRENTLY logs_pYYYYMMDD_body_fts_idx ON logs_pYYYYMMDD USING gin (to_tsvector('simple', body));
-- once each, on the parent without touching the partitions:
CREATE INDEX logs_time_idx ON ONLY logs (time_ns DESC, trace_id DESC, record_hash DESC);
CREATE INDEX logs_service_time_idx ON ONLY logs (service_name, time_ns DESC, trace_id DESC, record_hash DESC);
CREATE INDEX logs_errors_time_idx ON ONLY logs (time_ns DESC, trace_id DESC, record_hash DESC) WHERE severity_number >= 17;
CREATE INDEX logs_body_fts_idx ON ONLY logs USING gin (to_tsvector('simple', body));
-- for each partition and index:
ALTER INDEX logs_time_idx ATTACH PARTITION logs_pYYYYMMDD_time_idx;
ALTER INDEX logs_service_time_idx ATTACH PARTITION logs_pYYYYMMDD_service_time_idx;
ALTER INDEX logs_errors_time_idx ATTACH PARTITION logs_pYYYYMMDD_errors_time_idx;
ALTER INDEX logs_body_fts_idx ATTACH PARTITION logs_pYYYYMMDD_body_fts_idx;
```

Partitions created afterwards inherit the indexes.

#### An index for parts of words (optional)

`match=substring` reads every line of its time range, about 0.7 s for a million lines. PostgreSQL's `pg_trgm` extension has an index for it. Nestrix does not create it, because every stored line pays for it. If you search for parts of ids or file names often, create it yourself; the search then uses it, and new days get it too:

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX logs_body_trgm_idx ON logs USING gin (body COLLATE "C" gin_trgm_ops);
```

Keep `COLLATE "C"`: without it the search cannot use the index. The owner of the database can run both, where the server has the extension (the official images and most managed databases do).

Measured with a million lines of 120 characters over 7 days, on 1 CPU and 1 GB:

| | without | with |
| --- | --- | --- |
| A part of an id, 7 days, nothing cached / cached | 751 / 651 ms | 51 / 7 ms |
| Storing 500 lines | 50 to 55 ms | 78 to 87 ms |
| Write-ahead log for them | 1.5 to 1.7 MB | 2.9 to 4.2 MB |
| Disk for a line, with all its indexes | 1,357 bytes | 1,584 bytes |

- **Building it blocks log writes,** for about 30 s for each million lines stored: a log export waits, or answers 503 and is retried. Searches and span ingest go on. To build it without that, make it for each partition as above, with `CREATE INDEX CONCURRENTLY logs_pYYYYMMDD_body_trgm_idx ON logs_pYYYYMMDD USING gin (body COLLATE "C" gin_trgm_ops)`, then the index `ON ONLY logs`, then `ATTACH PARTITION` for each.
- **It helps** a text with three letters or digits in a row and no letter outside ASCII. Others read every line, as without it.
- **To remove it:** `DROP INDEX logs_body_trgm_idx;`, and `DROP EXTENSION pg_trgm;` if nothing else uses it.

### Traces and trace logs only

Log records sent to `/v1/logs` are kept only when they carry a trace id, in the `logs` table: time, severity, the body as text (cut to 8,192 characters), the `nestrix.log.context` attribute, the span id and the resource's `service.name`. Other attributes are not stored. At most 200 lines are kept per trace (later ones are dropped), and they are partitioned by day and removed by the same retention as spans. The trace view lists them next to the waterfall (`GET /api/v1/trace/logs?id=`). A Nestrix app sends them with `logs.export` (and `NestrixLogger`) and the same endpoint as its traces:

```ts
NestrixModule.forRoot({ logs: { export: true } }) // OTEL_EXPORTER_OTLP_ENDPOINT=http://nestrix.internal:4318
```

Unless `NESTRIX_METRICS` is `on` or `all`, there is no `/v1/metrics`. It, and any other `/v1/…` path that is not an ingest route, answers `404` with a `google.rpc.Status` body (protobuf or JSON, as the request's `Content-Type`), before the admin login and without a key (`src/ingest/unknown-path.ts`; paths with `.`/`..` segments or percent-escapes are left to the admin login). OTLP exporters do not retry a 404. A Nestrix app that exports metrics to the same base endpoint logs one line saying metrics are not accepted there and stops exporting them; traces and logs continue. Point metrics at a collector (`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`) or turn their export off (`metrics: { export: false }`).

### Historical metrics (optional)

`NESTRIX_METRICS=on` (issue #18, D-105) stores the runtime metrics Nestrix itself records and serves them as charts data, so a latency or error spike can be read next to CPU, RSS, heap and event-loop delay without a Collector. It is off by default: tracing-only installs see no change, and `/v1/metrics` answers `404` as above.

- **Accepted** (`POST /v1/metrics`, OTLP/HTTP, protobuf or JSON, the ingest key, the same size and rate limits): Gauge, Sum (monotonic cumulative or delta; non-monotonic cumulative, kept as a level) and Histogram with explicit buckets, for `process.cpu.time`, `process.memory.usage`, `v8js.memory.heap.used`, `v8js.memory.heap.space.size`, `nodejs.eventloop.delay.p50`, `.p99`, `.max` and `http.server.request.duration`, with the unit Nestrix sends (`s`, `By`). Anything else (other names, another type or unit, ExponentialHistogram, Summary) is counted and discarded: the export answers `200` with a `partialSuccess.errorMessage` and no rejected points, so exporters do not retry, and `GET /api/v1/metrics/catalog` shows the counts under `ingest.dropped`. Invalid points (no time, NaN or infinite, a value or histogram sum beyond 1e100 in magnitude, malformed or unsorted buckets) are rejected one by one as OTLP partial success. Only the `cpu.mode` attribute is kept.
- **Storage and retention:** one row per series and minute in `metric_minutes`, partitioned by day and removed with the spans (`NESTRIX_RETENTION_DAYS`, the same setting and the same days as traces, so a chart never reaches further back than the traces it is read next to). Point out the service and instance with `service.name` (cut to 256 characters) and `service.instance.id` on the resource; the environment is `deployment.environment.name`, or the bound key's environment (see "Environments"). Without `service.instance.id`, the instance is a short stable hash of the resource's attributes (`attrs-<12 hex>`), so replicas that differ in any resource attribute (host, pid) stay separate series; replicas with identical resources cannot be told apart, so set `service.instance.id`. A point older than two hours is dropped and counted (`ingest.outOfRange`), so the table holds at most about the series cap times the retention in minutes rows. Packed number runs in a protobuf body are charged against the memory budget by their decoded size (a varint run 32 bytes per wire byte), so a small compressed body that would inflate into a very large array is refused with `413`.
- **Cardinality:** `NESTRIX_METRICS_MAX_SERIES_PER_SERVICE` and `NESTRIX_METRICS_MAX_SERIES` cap the series active in the last hour (a series is instance x metric x attribute set). Further points are dropped and counted (`ingest.overSeriesCap`). The cap is per server process; several server instances behind one address each count their own.
- **Backpressure:** at most 50 000 points are written at once; beyond that the export gets `503` with `Retry-After: 5`, as for spans.
- **Query** (`/api/v1/metrics/catalog`, `/api/v1/metrics/series`, behind the same admin login or API token as the rest of the query API; types in `@nestrix-js/protocol`'s `metrics.ts`): `series` takes `metric`, `service`, `environment`, `instance`, `fromUnixMs`, `toUnixMs`, `stepMs` (whole minutes, at most 1 440 buckets; without it the smallest that gives at most 360, above 15 minutes whole hours, so 7 days have a point an hour), `aggregation` (`sum`, `avg`, `max`, `min`) and `by=instance`. A counter (`process.cpu.time`) is a rate per second, CPU seconds per second (1 is one core), summed over cpu modes and instances; a gauge is the mean per instance and bucket, averaged across instances by default; a histogram gives p50, p95 and p99. A bucket without data is `null` and a gap longer than 10 minutes is never filled in. The time range is Unix ms, the same as `GET /api/v1/traces?fromUnixMs=&toUnixMs=`, so a chart and a trace list can share a window.
- **Dashboard:** with `NESTRIX_METRICS=on` the dashboard gets a **Metrics** page (in the menu only then; `meta.metrics.available`), one chart per catalog metric (CPU as a share of one core, memory in bytes, event-loop delay in seconds, request duration p50/p95/p99), over the shared time windows or an exact range, narrowed by service, environment and instance, with the aggregation across replicas chosen on the page or one line per instance (at most 20, the page says when more exist). Missing minutes are gaps, a metric without data shows an empty state, and data that stopped before the end of the range is marked stale. Clicking a chart, or dragging across it, opens the request list for those minutes in the same service and environment; a trace page links to the metrics 15 minutes either side of it.
- **Not included** with `on`: alerts on metrics, other metrics or attributes, per-route metrics.

#### Application metrics (`NESTRIX_METRICS=all`)

`NESTRIX_METRICS=all` (issue #87, D-118) does everything `on` does and also keeps the metrics the application records itself on the OpenTelemetry API, of any name, from the same export and with the same ingest key, rate limit, memory budget and size caps. The app needs no change: what its meter provider exports to the server is kept. With `on` or `off` nothing below applies.

- **Accepted:** Gauge, Sum (monotonic, cumulative or delta; non-monotonic cumulative, kept as a level) and Histogram with explicit buckets, with the unit the metric declares (stored with it; up to 63 characters). Names up to 255 characters. ExponentialHistogram, Summary and non-monotonic delta Sums are counted and discarded, as with `on`. A runtime catalog name keeps the catalog's type and unit checks.
- **Attributes:** at most 16 per point, the first 16 keys in sorted order; a key over 128 characters, or a value that is not a string, bool or number, is dropped; a value is cut to 256 characters. Dropped attributes are counted (`ingest.droppedAttributes` in the catalog) and named in the export's `partialSuccess.errorMessage`; points that then become alike merge (counters and histograms add up, gauges keep the largest).
- **Series and names:** a series is metric x instance x attribute set (a change of type or unit starts a new one). The series caps above apply. In addition, `NESTRIX_METRICS_MAX_NAMES_PER_SERVICE` (200) caps the application metric names active per service in the last hour, so one deploy that puts an id in a metric name cannot fill the catalog; points of further names are dropped and counted (`ingest.overNameCap`). Both caps are per server process.
- **Storage:** the same `metric_minutes` rows, with the metric's `unit` (migration `0025`, an added nullable column; rows of the runtime catalog keep it NULL). Same retention as the spans.
- **Query:** the catalog lists them after the runtime metrics with `app: true`, their type, unit, `valueUnit` and the attribute keys seen in the range (at most 1 000 names, most recently seen first; `appMetricsTruncated` says when cut). `series` serves any stored name with the type and unit of its newest row, and takes `attr.<key>=<value>` filters (at most 4, all must match; keys `^[A-Za-z][A-Za-z0-9_.-]{0,127}$`, values up to 256 characters) and `by=attr.<key>` beside `by=instance`: one series per value (at most 20, most data first, `groupCount` gives the number of values; a point without the key is the value `""`, labelled `(none)`), not for histograms. A counter is a rate per second in `<unit>/s` (`1/s` for a count without a unit); the series of one instance are added, for gauges too (group by an attribute to see them apart). With `on`, these parameters stay unknown (`400`).
- **Dashboard:** the Metrics page lists them under "Application metrics" after the runtime charts: a counter as a rate, a gauge as its level, a histogram as p50/p95/p99, each with a "group by" choice of its attributes. With more than 6 metrics a search narrows them by name; at most 12 charts are drawn at once.
- **Cost:** a catalog request scans the range's rows to list names and attribute keys, bounded by the series caps x hours (x minutes for the ends of the range).
- **Not included:** alerts on metrics (a possible follow-up), grouping a histogram by an attribute, metric descriptions.

To try it, `examples/standalone` has a compose override that starts this server with `NESTRIX_METRICS=on` next to two example services that export their metrics (see its README).

To send them, point the app's export endpoint at the server as for traces; Nestrix's metrics exporter then reaches `/v1/metrics` of the same endpoint with the same key.

## Remote CPU profiling

The server can take a CPU profile of one instance of an app, from the dashboard. The server never connects to an instance: an app that opts in checks in with the server every 15 s over its export endpoint, with its ingest key, and picks up a capture order there. Opting in is per app and off by default, because a capture briefly pauses the instance's main thread when it starts (tens of milliseconds, more for apps with much compiled code):

```ts
NestrixModule.forRoot({
  export: { profiler: true, otlp: { endpoint: "http://nestrix.internal:4318", headers: { authorization: "Bearer <ingest key>" } } },
})
```

What happens:

1. The instance checks in (`POST /v1/nestrix/check-in`). It appears in `GET /api/v1/instances` while its last check-in is less than 2 minutes old. The ingest key of an instance's first check-in owns it (by a fingerprint of the key, so reordering or rotating `NESTRIX_INGEST_KEYS` keeps it): a check-in for the same instance id with another key answers 409.
2. An admin starts a capture for that instance, 1 to 120 s, default 30 (`POST /api/v1/remote-profiles` with `{"service", "instanceId", "durationSeconds"}`; admin session only, from the dashboard page: it needs `Sec-Fetch-Site: same-origin` and a same-origin `Origin`, so a browser sends it only over HTTPS or to localhost). It is `pending`; 404 if the instance has not checked in for 2 minutes, 409 while one is pending or running for it, 429 with `Retry-After` within 10 s of its previous capture.
3. The instance's next check-in receives it (`running`), captures with the same limits as the embedded profiler, and uploads the `.cpuprofile` (`POST /v1/nestrix/profiles/:id`, gzip allowed, at most 20 MiB) or reports why it could not (`POST /v1/nestrix/profiles/:id/failed`). Only the key that received the order may do either.
4. `GET /api/v1/remote-profiles` lists captures (newest 50); `GET /api/v1/remote-profiles/:id` shows one, with its top functions and flame graph once `done`; `/download` returns the `.cpuprofile` for Chrome DevTools or speedscope.

**Runtime figures per instance.** Each check-in from a current `@nestrix-js/nestjs` also carries `runtimeSample`: CPU since the previous check-in (percent of one core), heap used, RSS and, when that process also runs the embedded dashboard, the event-loop delay p99. The server keeps the latest per instance (columns on `instances`, migration `0011_instance_runtime.sql`) and returns it in `GET /api/v1/instances` as `runtimeSample`, stamped with the server's time of that check-in (`null` when the latest check-in had none). Each figure must be a finite number from 0 to a bound (CPU 100,000 %, loop p99 one hour, bytes 2^50). A figure outside that is dropped, and so is the whole sample when its timestamp is not a positive whole number. A bad sample never fails the check-in. A check-in without the field, from an older SDK, clears the figures, so a stale number is never shown. The Profiler page shows CPU and loop p99 with bars, heap and RSS as numbers, and "—" for a missing figure. It marks one instance per service **Suggested** when at least two of that service's instances report the figure and the top one is clearly higher than the next: CPU at least 1.5 times as high and at least 10 points above it, or else loop p99 at least 1.5 times as high and at least 20 ms above it. The rule is in `packages/ui/app/views/profiler/instance-runtime.ts`.

A capture not picked up within 60 s, or not uploaded within its duration plus 60 s, becomes `expired`. The newest 20 finished captures per service are kept, nothing older than `NESTRIX_RETENTION_DAYS`; instances not seen for a day are forgotten. Profiles are stored gzipped in the `remote_profiles` table. Uploads are checked field by field, and only the fields of the `.cpuprofile` format are kept.

With `NESTRIX_INGEST_AUTH=none` there is no key to tell instances apart, so any client that can reach the port can check in as any instance and upload its profile; use keys for anything shared.

## The measured envelope

Preliminary, from one run (`benchmarks/results/server-ingest.md`): on a laptop (Apple silicon, Docker in a VM with 7.7 GiB, load generator, server and Postgres on the same host, default Postgres settings), the server accepted and stored **about 20 000 spans per second** for 45 seconds with nothing refused, and about 22 000 spans per second when offered 80 000, refusing the rest with back-pressure rather than growing memory. Every accepted span was stored. The server process used 250 to 310 MiB.

**This is not a guarantee.** The paced run met its target, so 20 000 is a lower bound for that machine, not a ceiling; a different machine, network, span size or concurrent dashboard use will differ. The full benchmark is deferred. Beyond what you measure on your own hardware, send OTLP to a dedicated backend.

## Span limit per trace

One job that fans out can put millions of spans in a single trace. The server stores at most `NESTRIX_MAX_SPANS_PER_TRACE` spans per trace (default 50 000, from 1 000 to 10 000 000). Spans past the limit are not stored; the earliest-starting spans of a batch are the ones kept. Two kinds of span are never dropped and do not count against the others (they do count in the trace's span total): spans with no parent, and spans that carry the app's own drop counts (`nestrix.trace.spans_dropped*`). A trace's local root ends last, so it is exported after the trace is at the limit, and it is the span that carries those counts. The server counts them per trace (`traces.dropped_spans`) and answers the export with OTLP partial success: `rejected_spans` includes them, and the message says they were not stored because of the per-trace limit. The `trace` query reports them as `droppedSpans.byServer`, added to what the apps themselves counted but did not record (their `maxSpansPerTrace`, read from the spans' `nestrix.trace.spans_dropped*` attributes). A retried export of spans that were already stored counts again as dropped once the trace is at the limit. Existing traces start at 0 dropped (migration `0010_traces_dropped_spans.sql`).

## Sampled apps

Route counts, error rates, SLOs and alert rules come from per-minute rollups written at ingest from the stored server spans. An app where Nestrix owns the sampler writes `nestrix.sampling.probability` on every local root it exports (the sample rate, or `1` for a request it kept because it failed or was slow), and the server counts such a request as `1 / probability` requests, rounded per span to a whole number without bias. So at `sampleRate: 0.1`, 1,000 requests count about 1,000 (the standard deviation of the estimate is about `sqrt(n * (1 - p) / p)` requests: about 95 for 1,000 requests at 0.1), failed requests count exactly, and an alert's `minRequests` sees the real traffic. A span without the attribute (your own SDK's sampler, another SDK, or a request whose sampling an upstream service decided) counts once, and the dashboard's note that statistics reflect the services' sampling still applies. Class statistics are not weighted.

## Database connections

One replica opens up to 15 connections: 10 for ingest, sign-in, alerts and other writes and background work, 4 for the dashboard's pages (and the API and MCP reads behind them), and 1 for `/readyz`.

The 4 are limited so that reading can never take ingest's connections or the database's memory:

- A statement that runs past `NESTRIX_QUERY_TIMEOUT_MS` (30 s) is cancelled and the page gets `503` with the code `query_timeout`, as it does when no connection became free in that time. A statement keeps running up to then when the browser has already left.
- They use no parallel workers, so one statement uses one `work_mem` per sort or hash, not one per worker.

Every connection sets `jit = off`: compiling the queries over many partitions took seconds each. Both are set on the connection, so they hold whatever the database's settings are. A connection pooler has to keep the session (`pool_mode = session` in PgBouncer).

## Retention and partitions

`spans`, `traces`, the per-minute rollups and the trace logs (`logs`) are partitioned by UTC day. At start and then every hour the server creates partitions for today and the next two days and drops partitions older than `NESTRIX_RETENTION_DAYS`. A run waits at most 5 s for a table a long query holds, and is retried an hour later; at start it stops the server only when today has no partition. With 7 and today 2026-11-11, 2026-11-04 is the oldest day kept: at least 7 days of data, up to nearly 8. Retention is by dropping partitions, so it is instant and leaves no dead rows. Per-route and per-class statistics are rolled up per minute at ingest; a retried export is not counted twice. What the Overview, Map, Dependencies and Classes pages read of the stored spans (own time, calls between services and to databases, outcomes) is rolled up per minute by PostgreSQL, a few seconds after ingest and before such a page is read (D-136; the new spans of a trace with more than 500 spans that still grows after 10 minutes, such as a job with a timer in it, up to a few minutes later, D-145), and dropped with the spans; so are the database and cache calls per statement of the Queries page (D-144), at most 500 statements per minute, service and environment. The minutes of the methods and the metrics are also added up by the hour, 10 minutes after its end, and again when a late minute changes it: Classes, the metrics catalog and charts with a point an hour or more read those hours, and the minutes of the rest of their range, so the numbers are the same (D-147). Class counts are post-sampling, because the server sees only what services chose to export.

## Error triage

The server stores a triage state per error group (`open`, `resolved`, `regressed`, `ignored`), kept apart from the computed new, ongoing and quiet states and independent of span retention. A background sync (every 30 s, one instance at a time) records each group from the stored error spans, with its first and last seen and its counts per release. It reads spans in the order they were stored, so an error from a long job or a late export is counted once like any other (D-114).

- `POST /api/v1/errors/groups/resolve`, `/ignore` and `/reopen` with `{"key": "<ErrorGroup.key>", "service": "<optional>", "environment": "<optional>"}` (admin session and a same-origin `Origin`, like the alert routes; an API token never reaches them). Without `service` the action applies to the group in every service, without `environment` in every environment (`unset`: the copy without one).
- Groups are kept per service and [environment](#environments): resolving a group in staging leaves production's copy open, and a regression in one environment changes only that one. The dashboard acts in the selected environment. A list over several environments shows the most urgent state of the copies it covers.
- Resolving remembers the release of the group's latest occurrence. If the group is seen again in another release (or in any release when one is unknown), it becomes `regressed` and stays so until you resolve, ignore or reopen it. The same release after the resolution does not regress it.
- Ignored groups are left out of `GET /api/v1/errors/groups` (`ignoredCount` says how many), of counts and of alerts until reopened. `?triage=all|open|resolved|regressed|ignored` lists other views.
- The `new_error_group` alert rule (above) notifies about new and regressed groups.

## Alerting

Alert rules are managed on the dashboard's **Alerts** page or through the API (`/api/v1/alerts`, admin session required). The page lists each rule with its service and route, metric, threshold, window, pending duration, minimum requests and state (firing, pending, resolved, no data, disabled); creates, edits and deletes rules (a burn-rate rule picks its SLO from a list); sends a test notification; and shows each rule's delivery history (status, HTTP status, error category, time, never a secret). The signing secret of a new rule is shown once, when it is created; the list shows only the origin of a webhook URL, because the path of such a URL is often a secret. A rule watches one service, optionally one route, over a window of 5 to 60 minutes:

- `metric`: `error_rate` (a fraction; 0.05 is 5%), `p95_ms`, or `slo_burn_rate` (give `sloId`; the rule takes its service and route from that [SLO](#slos) and fires when the SLO's burn rate over the rule's window is above `threshold`), compared with `>` to a `threshold`.
- `new_error_group` (issue #26): no `threshold`, `windowMinutes`, `forMinutes` or `minRequests` (they are refused); `service`, `environment` and `route` are optional filters. One webhook is sent for each error group seen for the first time after the rule was created, and one for each regression of a resolved group (`errorGroup.reason` is `new` or `regressed` in the payload). Each is sent once, across instances and restarts. Ignored groups never alert.
- `forMinutes` (0 to 60, default 2): how long the condition must hold before the alert fires.
- `minRequests` (default 10): fewer requests in the window is "no data", which changes nothing, so a dead service does not resolve a firing alert. Requests from a sampled Nestrix app are weighted ([Sampled apps](#sampled-apps)).
- States: `ok`, `pending`, `firing`. A notification is sent when a rule starts firing and when it resolves. Rules are evaluated every 60 seconds by one instance at a time.

Create a rule (sign in first, send `Origin` for a state-changing call):

```bash
curl -X POST https://nestrix.example.com/api/v1/alerts \
  -H 'Origin: https://nestrix.example.com' -b cookies.txt \
  -H 'content-type: application/json' \
  -d '{"name":"checkout errors","service":"checkout","metric":"error_rate","threshold":0.05,"windowMinutes":5,"webhookUrl":"https://hooks.example.com/nestrix"}'
```

The response includes the signing `secret` (`whsec_…`) **once**; store it. `POST /api/v1/alerts/:id/test` sends a test notification (state `test`, one attempt, same signature and destination checks, recorded in the history), and `GET /api/v1/alerts/events` lists deliveries.

**No data and sampling.** A rule's value comes from the per-minute route rollups, counted from the stored spans, so it reflects the sampling of the services that send them. A window with fewer than `minRequests` requests is no data: the state does not change, and the page says so beside the rules.

**Webhooks.** The server sends a `POST` with a JSON body (state `firing`, `resolved` or `test`, the rule, value, threshold, service, route, times and a dashboard `url` when `NESTRIX_PUBLIC_URL` is set) and two headers: `x-nestrix-timestamp` (Unix seconds) and `x-nestrix-signature: sha256=<hex>`, the HMAC-SHA256 of `<timestamp>.<raw body>` with the rule's secret. Each attempt has a 5 s limit; up to 3 attempts, retried on network errors, timeouts, 408, 429 and 5xx; redirects are never followed. Delivery is at most once across a server crash. Every notification has an `eventId` (also the `x-nestrix-delivery` header), the same on every retry of that notification. A receiver should:

- **dedupe on `eventId`**: a retry after a slow or lost answer delivers the same event again, and a receiver that pages someone must not page twice;
- **order by `sentAt`, not by arrival**: retries and parallel deliveries can arrive out of order, so a late `firing` must not overwrite a newer `resolved`;
- **check the timestamp** is within 5 minutes of now, to reject replays;
- **verify the signature over the raw body** (not a re-serialised parse), comparing with `crypto.timingSafeEqual`.

The example below does the timestamp and signature checks (`test/alerts/webhook.test.ts` runs this exact code against a real delivery):

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret, headers, rawBody) {
  const timestamp = headers["x-nestrix-timestamp"];
  const signature = headers["x-nestrix-signature"];
  if (!timestamp || !signature) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false; // replay window
  const expected = `sha256=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

**Private addresses are refused.** The server resolves the webhook host and refuses the delivery if any address is loopback, private, link-local or otherwise not public (this also covers IPv4 addresses embedded in IPv6). To send to an internal receiver, list its host name in `NESTRIX_WEBHOOK_ALLOWED_HOSTS` (exact host names or IP addresses, no ports). Only hosts you trust belong there, because the check is the protection against a rule being used to reach internal services. Alert events are deleted after `NESTRIX_RETENTION_DAYS`.

## SLOs

Service level objectives are managed on the dashboard's **SLOs** page or through the API (`/api/v1/slos`: `GET`, `POST`, `GET/PATCH/DELETE /:id`; admin session required, a write needs a same-origin `Origin`; an API token cannot reach them). An SLO watches one service, optionally one route:

- `kind`: `availability` (the share of requests that are not errors) or `latency` (the share faster than `latencyThresholdMs`, up to one hour).
- `objective`: the target share of good requests, strictly between 0 and 1 (`0.999`); `windowDays`: 7 or 30.
- Its status, computed from the per-minute rollups (counted at the server from the stored spans; a request from an app where Nestrix samples counts as `1 / nestrix.sampling.probability` requests, others once, so a host-owned sampler of unknown rate still undercounts): attainment, the error budget (allowed, remaining requests, remaining fraction), burn rates over the last 1 and 6 hours, and whether it is breached. A 30-day SLO reads up to 43,200 minute rows per query.
- An alert rule with `metric: "slo_burn_rate"` takes its service and route from an SLO and fires on its burn rate (see Alerting).

## Upgrading

Migrations follow expand/contract: they only add or relax, so the previous release keeps working while replicas are replaced one at a time. A migration that cannot (it removes, renames, retypes or re-keys something the previous release uses) is listed in `migrations/coordinated-stop.json` and its release says to stop every replica first; `scripts/check-old-writer.mjs` (`pnpm check:old-writer`, run in CI) checks the previous release's inserts and upserts against the current schema and fails on an unlisted break. Currently listed: `0016_environments.sql`, see "Upgrading to environments" below.

Pull or rebuild the image and restart (see also [Upgrades in the production guide](../../docs-site/guide/production.md#upgrades) for the rolling-upgrade policy). Migrations are applied at start, in order, under a PostgreSQL advisory lock, so several instances starting together are safe; each runs in a transaction, and a migration file changed after it was applied stops the start. There is no downgrade: back up the database before upgrading. With `NESTRIX_SESSION_SECRET` set, admins stay signed in across the restart (see "Admin login").

### Upgrading to the page of the unmatched requests

Rolling upgrade, no coordinated stop. Migration `0035_unmatched_requests.sql` builds a small partial index on `traces`, of the requests that no route took. Ingest waits while it builds (exports wait, or are answered 503 and retried), and the build reads `traces` once, not `spans`. On a large install build it first, as described for `0013` below, with the name and the condition of this file.

### Upgrading to the filters of the request list

Rolling upgrade, no coordinated stop. Migration `0032_trace_facts.sql` creates empty tables and adds two triggers to `traces`. It rewrites nothing, so it commits at once; the triggers need a lock for which it waits until the running ingest transaction ends. The traces stored before are added after the start, in the background, newest first (1,000 a step, for which ingest waits about a tenth of a second on a small server; the pauses are those described under [the rollups of the stored spans](#upgrading-to-the-rollups-of-the-stored-spans-d-136)). Until then the filters of the request list and the timeline read `traces` for them, with the same answers and as slowly as before. Measured with PostgreSQL and the server on 1 CPU: 1.1 million traces in 6 minutes, for 300 MB beside 20 GB. `SELECT from_trace FROM trace_facts_state` shows how far it is: 0 at the end.

### Upgrading to the hours of methods and metrics

Rolling upgrade, no coordinated stop. Migration `0031_hours.sql` creates empty tables and adds triggers to `class_minutes`, `class_own_minutes` and `metric_minutes`. It reads and rewrites nothing, so it commits at once; the triggers need a lock for which it waits until the running ingest transaction ends. The hours stored before are added up after the start, in the background, newest first; until then Classes and the Metrics page read the minutes, with the same answers. Measured with PostgreSQL on 1 core: 4.4 million minutes (7 days) in one minute, for 15 MB. `SELECT source, count(*) FROM hour_queue GROUP BY 1` shows how many hours are left; the last two and those to come stay in it.

Migration `0033_histogram_hours.sql` adds two empty columns to `metric_hours`, for the charts of histogram metrics (D-151), and has the hours that hold one added up again in the same way. It rewrites nothing and ingest does not use that table, so nothing waits. Measured on 20 GB: 53 hours in 31 seconds, for 0.5 MB.

### Upgrading to the statements per minute

Rolling upgrade, no coordinated stop. Migration `0030_statement_minutes.sql` creates empty tables and replaces the function of the triggers of `0027`, so it is quick and ingest does not wait. The calls stored before are added after the start, in the background, newest first (1,000 traces a step, with the pauses described under [the rollups of the stored spans](#upgrading-to-the-rollups-of-the-stored-spans-d-136)); until that reaches a page's window, the Queries page reads the spans as before. Measured: 21 million spans in 13 minutes on 4 cores, for 102 MB of statistics. `SELECT from_trace, covered_from FROM statement_state` shows how far it is: `from_trace` is 0 at the end.

### Upgrading to the table of error occurrences

Rolling upgrade, no coordinated stop. Migration `0029_error_occurrences.sql` creates empty tables and replaces the function of the triggers of `0027`, so it is quick and ingest does not wait. The occurrences stored before are copied after the start, in the background, newest first (about 5,000 a step); until the copy reaches a page's window, that page reads the spans as before. `SELECT complete_from FROM error_occurrence_state` is `1970-01-01` when it is done.

Migration `0034_error_attributes.sql` adds a column to that table for the filter by an attribute (D-152) and empties it, so that the same copy fills it again. It is quick too, and ingest does not use that table. Until the copy is done the error pages read the spans, which can take some seconds the first time. Measured with PostgreSQL and the server on 1 CPU: 10,700 errors in 74 seconds.

### Upgrading to the index of error occurrences

Rolling upgrade, no coordinated stop. Migration `0028_spans_occurrence_index.sql` builds the partial index `spans_occurrences_idx`, so that the Overview and the error pages read the errors they show, not every span an error passed through. As with `0024` below, span ingest waits while it builds (exports wait, or are answered 503 and retried), and the build reads every partition. On a large install build it first, without blocking ingest; the migration then does nothing:

```sql
-- for each partition spans_pYYYYMMDD (list them with \d+ spans), outside a transaction:
CREATE INDEX CONCURRENTLY spans_pYYYYMMDD_occurrences_idx ON spans_pYYYYMMDD (start_time DESC, trace_id DESC, span_id DESC) WHERE is_error AND is_occurrence IS NOT FALSE;
-- once, on the parent without touching the partitions:
CREATE INDEX spans_occurrences_idx ON ONLY spans (start_time DESC, trace_id DESC, span_id DESC) WHERE is_error AND is_occurrence IS NOT FALSE;
-- for each partition:
ALTER INDEX spans_occurrences_idx ATTACH PARTITION spans_pYYYYMMDD_occurrences_idx;
```

### Upgrading to users and roles (issue #34)

Migration `0019_dashboard_users.sql` adds the `dashboard_users` and `audit_log` tables. Nothing changes until you set `NESTRIX_OIDC_ISSUER`: the admin password signs in as before, as an admin, and existing sessions stay valid.

### Upgrading to ingest order on `spans` (D-114)

Rolling upgrade, no coordinated stop. Migration `0023_spans_ingest_seq.sql` adds `spans.ingest_seq` (nullable, then given the default `nextval('spans_ingest_seq')`, so it rewrites nothing; the previous release's span INSERT does not name the column and gets a value) and four nullable columns on `error_group_sync`. Each `ALTER TABLE` takes an `ACCESS EXCLUSIVE` lock on `spans` and its partitions for a catalog change only, so it commits at once; it waits for queries and ingest transactions already running on `spans`, and new ones queue behind it for that moment. Spans stored before the upgrade keep `NULL`: a live poll of the error list never returns them (a reload and "load older" do), and the error-group sync reads them by start time as before until it is past them.

What changes: the error-group sync and the live error list (`GET /api/v1/errors?after=`) follow the order spans were stored in, so an error from a job that ran for minutes, a late export or a host with a slow clock now gets its group, its count and its `new_error_group` alert, and shows up in an open error list. The error list's `head` is now an ingest-order cursor (`es…`); a `head` from an earlier server (`e.…`) is still accepted by `after` and read as before. While a replica of the previous release is still running, its error-group sync finds nothing to count (this release keeps that release's watermark an hour ahead of the clock); if you roll back, the previous release resumes within that hour and does not count the errors stored in between. Rolling back for longer than that hour and then upgrading again counts the occurrences the previous release counted after the hour a second time (the ingest-order read resumes from its old position): keep a rollback under an hour, or restore the database backup. During a rolling upgrade, a live error list whose poll lands on a previous-release replica gets `reset: true` and reloads its first page (the `es…` head is new to it); nothing is lost, and it stops once the old replicas are gone.

Migration `0024_spans_ingest_seq_index.sql`, a separate transaction, builds the partial index `spans_errors_ingest_seq_idx` on `spans (ingest_seq) WHERE is_error`. A partitioned table's index cannot be built `CONCURRENTLY`, so it takes a `SHARE` lock on `spans` and each partition while it builds: reads go on, span ingest waits (exports wait, or are answered 503 and retried). The build reads every partition: measured 56 ms per million stored spans on a local PostgreSQL 18.6, so about a minute per hundred million, more on slower disks. On a large install add the column and build the index first, without blocking ingest; the migrations then find both and do nothing that takes long:

```sql
-- the column and its default (0023's statements; IF NOT EXISTS, so 0023 then changes nothing):
CREATE SEQUENCE IF NOT EXISTS spans_ingest_seq AS bigint CACHE 1;
ALTER TABLE spans ADD COLUMN IF NOT EXISTS ingest_seq bigint;
ALTER TABLE spans ALTER COLUMN ingest_seq SET DEFAULT nextval('spans_ingest_seq');
-- for each partition spans_pYYYYMMDD (list them with \d+ spans), outside a transaction:
CREATE INDEX CONCURRENTLY spans_pYYYYMMDD_errors_ingest_seq_idx ON spans_pYYYYMMDD (ingest_seq) WHERE is_error;
-- once, on the parent without touching the partitions:
CREATE INDEX spans_errors_ingest_seq_idx ON ONLY spans (ingest_seq) WHERE is_error;
-- for each partition:
ALTER INDEX spans_errors_ingest_seq_idx ATTACH PARTITION spans_pYYYYMMDD_errors_ingest_seq_idx;
```

Partitions created afterwards inherit the index and the default.

### Upgrading to the rollups of the stored spans (D-136)

`0027_span_rollups.sql` creates five tables and two triggers on `traces`. It reads and rewrites nothing, so it commits at once; the triggers need a lock for which it waits until the running ingest transaction ends. No replica has to stop.

The rollups are then filled from the spans already stored, in the background, the newest first, in steps of 1,000 traces with pauses as long as the steps, and four times as long while someone looks at the pages. Measured, with nobody looking: 30 to 50 seconds per million spans (22 million on 4 cores in 19 minutes; 4 million with PostgreSQL on 1 core and 800 MB in 2 minutes). Until that is done:

- **Map** and **Dependencies** count the part of a range that is filled; the API's answer has `truncated: true`. **Classes** does so for own time only (`ownTimeTruncated: true`); calls, errors and total time are complete.
- **Overview** counts the time per kind, the outcomes and the dependencies the same way, and has no comparison with the window before (`previousCovered: false`) and no new releases until its two windows are filled.

After a few seconds the last minutes are filled, so the default window is soon complete. A restart goes on where the fill stopped. `SELECT from_trace, covered_from FROM rollup_state` shows how far it is: `covered_from` goes back in time, and `from_trace` is 0 at the end.

### Upgrading to shared sessions (issue #31)

Migration `0014_admin_sessions.sql` adds the tables for sign-outs and the login limit. Session cookies issued by earlier versions were signed with a per-process key and are refused after the upgrade: every admin signs in once more. From then on a restart keeps sessions, as long as `NESTRIX_SESSION_SECRET` and `NESTRIX_ADMIN_PASSWORD` stay the same.

## Running several instances

Several server instances can share one PostgreSQL database behind a load balancer, for availability and ingest throughput, and be restarted one at a time without signing anyone out. Example with two replicas:

```yaml
# docker-compose.yml (excerpt): two replicas behind one proxy, one database
services:
  nestrix-a: &nestrix
    image: ghcr.io/nestrix-js/nestrix-server:0.18.8@sha256:adc0daed30807399fbfeeecd341b5b92f86b89e35b0433e395c375db5f9dc601
    environment:
      DATABASE_URL: postgres://nestrix:${PGPASSWORD}@postgres:5432/nestrix
      NESTRIX_INGEST_KEYS: ${NESTRIX_INGEST_KEYS}
      NESTRIX_ADMIN_PASSWORD: ${NESTRIX_ADMIN_PASSWORD}
      NESTRIX_SESSION_SECRET: ${NESTRIX_SESSION_SECRET}  # the same on every replica
      NESTRIX_TRUSTED_PROXIES: 172.30.0.10               # the proxy below
      PORT: "4318"                                       # the same on every replica
  nestrix-b: *nestrix
  proxy:
    image: nginx:stable
    networks: { default: { ipv4_address: 172.30.0.10 } }
    # upstream nestrix { server nestrix-a:4318; server nestrix-b:4318; }
    # location / { proxy_pass http://nestrix;
    #   proxy_set_header Host $host;
    #   proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; }
networks:
  default: { ipam: { config: [{ subnet: 172.30.0.0/24 }] } }
```

What every replica needs:

- **The same `NESTRIX_SESSION_SECRET` and `NESTRIX_ADMIN_PASSWORD`.** A session from one replica is then accepted by the others and after restarts. Without a configured secret each replica draws its own, and a request routed to another replica is sent to `/login`.
- **The same `PORT`.** The session cookie's name carries the port the server listens on, so replicas listening on different ports would each look for a different cookie.
- **`NESTRIX_TRUSTED_PROXIES` set to the load balancer's address** (or range), so the login limit keys on each visitor; without it every visitor shares the balancer's limit.
- **Pass `Host` through** (`proxy_set_header Host $host;`), as for one instance.

What is shared and what is not:

- Shared through the database: sign-outs (honoured by every replica on the next request), the login limit per client and the global budget of failed logins, migrations (applied once, under an advisory lock, even when replicas start together), partition maintenance and alert evaluation (one replica at a time, under advisory locks), API tokens and their revocation.
- Per replica: the ingest limits (rate limit per key, memory budget for requests in flight, connections). With two replicas, an ingest key can send up to twice the per-key rate in all.
- No sticky sessions are needed for the admin login.

### Upgrading to 0.2.0: the `spans` index

Migration `0009_spans_parent_idx.sql` adds an index on `spans (trace_id, parent_span_id)`, which the own-time queries (Overview, Classes) need. PostgreSQL cannot build an index on a partitioned table `CONCURRENTLY`, so the migration builds it on every daily partition in turn, and ingest into a partition waits while its index builds. On a small install this takes seconds. On a large one (many millions of spans) build the indexes yourself first, without blocking writes, then upgrade; the migration then finds the index and does nothing:

```sql
-- for each partition spans_pYYYYMMDD (list them with \d+ spans), outside a transaction:
CREATE INDEX CONCURRENTLY spans_pYYYYMMDD_parent_idx ON spans_pYYYYMMDD (trace_id, parent_span_id);
-- once, on the parent without touching the partitions:
CREATE INDEX spans_parent_idx ON ONLY spans (trace_id, parent_span_id);
-- for each partition:
ALTER INDEX spans_parent_idx ATTACH PARTITION spans_pYYYYMMDD_parent_idx;
```

Partitions created after that inherit the index.

### Upgrading to environments (issue #28)

**This release cannot be upgraded with a rolling update: stop every server replica first.** `0016` replaces the primary keys of `route_minutes` and `class_minutes` with unique keys that include `environment`. The 0.6.0 server upserts those tables with `ON CONFLICT (minute, service_name, method, route)` (and `(minute, service_name, class_name, method_name)`); once `0016` has run PostgreSQL rejects both (`there is no unique or exclusion constraint matching the ON CONFLICT specification`), so a 0.6.0 replica that is still taking traffic fails its ingest transactions and loses those batches. No key serves both writers (a unique index on the old columns would forbid the same route in two environments). `test/storage/old-writer-compat.test.ts` pins this, and `migrations/coordinated-stop.json` lists `0016` so that the CI check of the previous release's writes allows it. Every other statement of the 0.6.0 server still works on the new schema.

Steps:

1. Back up: `pg_dump --format=custom` as in the production guide, "Backup and restore". This is your way back.
2. Stop all replicas. Plain Docker or compose: `docker compose stop nestrix`. Swarm: `docker service scale nestrix_server=0`. Helm: `kubectl -n nestrix scale deploy/nestrix-server --replicas=0`. Wait until no old container or pod is running.
3. Start the new version. The chart's default `RollingUpdate` strategy is harmless once nothing runs, but start one replica first so the migration runs on its own: Swarm, change the tag and digest in `stack.yml`, `docker stack deploy` and then `docker service scale nestrix_server=1`; Helm, `helm upgrade --set replicaCount=1 ...` with the new `image.tag` and `image.digest`. Wait for `/readyz` (503 until every migration is applied).
4. Scale back up: Swarm `docker service scale nestrix_server=2`; Helm `helm upgrade` again without the `replicaCount` override. Rolling updates are safe again for the next release unless its notes say otherwise.

Ingest is down for the duration; SDKs buffer and retry within their own limits. To roll back, stop the new replicas, restore the backup into the database and start the previous version: it cannot run on the migrated schema, so deploying the previous tag over it is not a rollback.

`0016_environments.sql` adds a nullable `environment` column to `spans`, `traces`, `route_minutes`, `class_minutes`, `logs`, `instances`, `alert_rules` and `slos` (catalog changes, no rewrite; each takes a brief `ACCESS EXCLUSIVE` lock), then builds a new unique key on `route_minutes` and `class_minutes` and drops their old primary keys. Those two tables hold one row per minute, service and route (or class method), far fewer than `spans`, so the build is normally seconds. It needs PostgreSQL 15 or later (`NULLS NOT DISTINCT`). A partitioned table's index cannot be built `CONCURRENTLY`, so the migration's build takes a `SHARE` lock on both tables and their partitions (reads go on, ingest's rollup writes wait). On a large install build the keys first without blocking writes, then upgrade; the migration finds the indexes by name (`CREATE UNIQUE INDEX IF NOT EXISTS`) and only drops the old primary keys. The pattern is the one of the `spans` and `traces` indexes above: one index per partition, `CONCURRENTLY`, then the parent's index `ON ONLY`, then attach each partition's:

```sql
-- the columns first (catalog changes; 0016's ADD COLUMN IF NOT EXISTS then skips them):
ALTER TABLE route_minutes ADD COLUMN IF NOT EXISTS environment text;
ALTER TABLE class_minutes ADD COLUMN IF NOT EXISTS environment text;
-- for each partition route_minutes_pYYYYMMDD and class_minutes_pYYYYMMDD (list them with
-- \d+ route_minutes), outside a transaction:
CREATE UNIQUE INDEX CONCURRENTLY route_minutes_pYYYYMMDD_env_key
  ON route_minutes_pYYYYMMDD (minute, service_name, environment, method, route) NULLS NOT DISTINCT;
CREATE UNIQUE INDEX CONCURRENTLY class_minutes_pYYYYMMDD_env_key
  ON class_minutes_pYYYYMMDD (minute, service_name, environment, class_name, method_name) NULLS NOT DISTINCT;
-- once each, on the parents without touching the partitions:
CREATE UNIQUE INDEX route_minutes_env_key
  ON ONLY route_minutes (minute, service_name, environment, method, route) NULLS NOT DISTINCT;
CREATE UNIQUE INDEX class_minutes_env_key
  ON ONLY class_minutes (minute, service_name, environment, class_name, method_name) NULLS NOT DISTINCT;
-- for each partition:
ALTER INDEX route_minutes_env_key ATTACH PARTITION route_minutes_pYYYYMMDD_env_key;
ALTER INDEX class_minutes_env_key ATTACH PARTITION class_minutes_pYYYYMMDD_env_key;
```

Attach every existing partition: the parent's index stays invalid until the last one is attached, and ingest's `ON CONFLICT` needs it valid. Partitions created afterwards inherit the index. The first batches written after the upgrade by an older server replica would fail on the new key, so upgrade every replica together.

### Environments and ingest keys (issue #28)

A record's environment is its resource's `deployment.environment.name`, which is only a claim: any key can send any environment. To make an environment mean something, bind each key to one: `NESTRIX_INGEST_KEYS=production:<key>,staging:<key>`. Records sent with a bound key are stored under its environment, whatever the resource says.

- **An unbound key can write into any environment**, including one that has bound keys. So can `NESTRIX_INGEST_AUTH=none`. The server logs one warning at start when `NESTRIX_INGEST_KEYS` mixes bound and unbound keys. Bind every key if the environments must be kept apart.
- A span from another environment never replaces the root of a trace that is already stored (so a staging key cannot move a production trace by sending an earlier, parentless span with a known trace id); its spans are still stored and counted under that trace.
- Trace ids are not scoped to an environment. A trace that spans two environments is one trace, shown under the environment of its root.

### Upgrading to the `hasErrors` filter: the `traces` index

Two migrations, each in its own transaction:

- `0012_traces_has_errors.sql` adds three nullable columns with no default: `traces.has_errors`, `spans.is_occurrence` and `spans.error_key`. Each `ADD COLUMN` takes an `ACCESS EXCLUSIVE` lock on its table and partitions, but rewrites nothing, so the transaction is a catalog change and commits at once; it waits for queries already running on `traces` and `spans` to finish, and new ones wait behind it for that moment.
- `0013_traces_has_errors_index.sql` builds the partial index for `traces?hasErrors=true`. A partitioned table's index cannot be built `CONCURRENTLY`, so it takes a `SHARE` lock on `traces` and each partition while it builds: reads go on, ingest's trace writes wait. `spans` is not locked. On a small install this takes seconds. On a large one, build the index first without blocking writes, then upgrade; the migration then finds it and does nothing:

```sql
-- the column first (a catalog change; 0012's ADD COLUMN IF NOT EXISTS then skips it):
ALTER TABLE traces ADD COLUMN IF NOT EXISTS has_errors boolean;
-- for each partition traces_pYYYYMMDD (list them with \d+ traces), outside a transaction:
CREATE INDEX CONCURRENTLY traces_pYYYYMMDD_has_errors_idx ON traces_pYYYYMMDD (seq DESC)
  WHERE (coalesce(has_errors, error_count > 0) OR is_error);
-- once, on the parent without touching the partitions:
CREATE INDEX traces_has_errors_seq_idx ON ONLY traces (seq DESC)
  WHERE (coalesce(has_errors, error_count > 0) OR is_error);
-- for each partition:
ALTER INDEX traces_has_errors_seq_idx ATTACH PARTITION traces_pYYYYMMDD_has_errors_idx;
```

### Upgrading to attribute filters (issue #27)

`0017_traces_attributes.sql` adds two nullable columns with no default, `traces.indexed_attributes` and `traces.request_ids`, and a partial GIN index on each, in one transaction. The `ACCESS EXCLUSIVE` lock of the `ADD COLUMN`s is held while the indexes build, so the trace list and ingest's trace writes wait until they are built. Every existing row is `NULL` in both columns and the indexes are partial, so the build is one scan of `traces` (a row per trace, not per span) that adds no entries: seconds on a small install. On a large one, create the columns and indexes first as for `0013` above (the columns, then per partition `CREATE INDEX CONCURRENTLY ... USING gin (indexed_attributes jsonb_path_ops) WHERE indexed_attributes IS NOT NULL` and the same `USING gin (request_ids) WHERE request_ids IS NOT NULL`, then `traces_indexed_attributes_idx` and `traces_request_ids_idx` `ON ONLY traces` and `ATTACH PARTITION`); every statement in the migration is `IF NOT EXISTS`. Traces stored before the upgrade have no indexed attributes and no request ids, so the filters and the request-id search do not find them.

## Security notes

- **The ingest port is the admin port.** Ingest, the login form, the dashboard and the API all share one port, so exposing it to your services exposes `/login` to them too. Login is rate limited and the password needs 12 characters, but put the server behind a TLS-terminating proxy and, where you can, restrict who can reach it.
- Without TLS, ingest keys, API tokens, session cookies and the admin password cross the network in clear text.
- With single sign-on, keep the break-glass password long and stored offline, or turn it off with `NESTRIX_ADMIN_PASSWORD_LOGIN=false` once single sign-on works; every use of it is in the audit log.
- `NESTRIX_INGEST_AUTH=none` is for local demos. Anyone who can reach the port can write spans.
- The server stores the span attributes services send it; it does not scrub them. Redaction happens in each service's `@nestrix-js/nestjs` configuration before export.
- The alert signing secret is stored in clear in the database, because the server signs with it. Protect the database.

## Checks

End-to-end test (builds the image, runs two example services against it): `NESTRIX_E2E_DOCKER=1 pnpm exec vitest run --project @nestrix-js/server test/e2e`.
