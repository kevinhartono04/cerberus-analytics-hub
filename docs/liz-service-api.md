# Liz service API

Status: implemented; disabled unless the server token hash is configured. Merging this code does not generate a credential or configure the server hash.

Liz has a dedicated service identity (`service:liz`) and access to all games and
all saved specs through `/api/service`. This includes editing specs owned by
humans. It can also create games. It has no delete, game-editing, user-administration, code-editing, or
deployment capability. These explicit bot permissions are separate from human
editor ownership rules; Google sign-in and human routes remain unchanged.
The service uses the existing spec schema and storage functions.

## Activate

1. Run `node scripts/create-liz-token.mjs` in a private terminal.
2. Put the printed `CEREBRAL_LIZ_TOKEN_SHA256` value in Cerebral's server environment
   for the intended deployment. Never use a `NEXT_PUBLIC_` variable.
3. Store the raw `liz_...` token in Liz's secret manager. Configure its HTTP tool to
   send `Authorization: Bearer <token>` to your Cerebral HTTPS domain. Keep secrets
   out of prompts, URLs, source code, and logs.
4. Deploy this code with that environment variable. No database migration is needed.
5. Verify `GET /api/service/games` succeeds with the token and returns 401 without
   it. Verify `DELETE /api/service/specs/example` returns 403 with a valid token.
   Test writes against a disposable spec in a staging environment before production.

Missing, malformed, or incorrect token configuration fails closed, including in
development. Human cookies and test-user headers cannot authenticate these routes.
The bot token does not authenticate the existing human `/api/specs` endpoints.

## HTTP contract

All calls require the bearer token. Responses have `Cache-Control: no-store` and
an `X-Request-Id`. There are no additional allowed service operations.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/service/games` | `{ games, canManage: true, canCreate: true, canEdit: false, canDelete: false }` |
| POST | `/api/service/games` | Create a game; returns `{ game }` with HTTP 201 |
| GET | `/api/service/specs` | Array of spec summaries; `canEdit: true`, `canDelete: false` |
| GET | `/api/service/specs/{id}` | Full saved spec |
| POST | `/api/service/specs` | Create a spec; returns summary with HTTP 201 |
| PUT | `/api/service/specs/{id}` | Replace an existing spec; returns summary |

Spec POST and PUT accept the full `GeneratedSpec` JSON described by
`generatedSpecSchema` in `lib/types.ts`, not partial patches or natural-language
instructions. POST assigns a new ID, ignoring any submitted ID. PUT requires its
body ID to match the URL and returns 404 when the spec does not exist. Use GET to
retrieve a spec, modify the desired fields, and PUT the entire object back.
Writes follow existing last-write-wins behavior: coordinate concurrent edits.
POST is not idempotent; reconcile the returned ID/list before retrying after an
ambiguous network failure to avoid duplicates.

Invalid credentials return 401, unsupported operations 403, missing specs 404,
invalid JSON/specs 400, and storage failures 500.

## Attribution, rotation, and revocation

New specs record Liz as owner. Editing existing specs preserves their owner.
Every handled request emits a structured `cerebral.service_access` server log
with actor, action, spec ID when available, timestamp, request ID, and outcome.
It excludes tokens and spec contents. These are operational audit logs, not an
atomic database audit trail: retention depends on deployment logging, and a
process crash can interrupt logging. Configure retained logs before production
if long-term edit attribution is required.

Rotate by generating a new token, replacing the server hash, redeploying/restarting
the server, and updating Liz's secret. Only one token is accepted at a time.
Revoke by removing the hash and redeploying/restarting all serving instances.
Ensure obsolete deployments are no longer reachable when revoking a token.

## Ludios Sense reporting with the same token

The existing Liz bearer token also authenticates the following **POST** endpoints
on the Cerebral host. These paths are `/api/ludios-sense/...`, not beneath
`/api/service`. Send `Content-Type: application/json` and the same Authorization
header. No additional token or environment variable is required.

| Path | JSON body | Purpose |
| --- | --- | --- |
| `/api/ludios-sense/usage` | `{ "date": "2026-11-09", "countries": ["US"] }` | Read allowance and whether a saved report exists |
| `/api/ludios-sense/cache` | Same date/countries | Retrieve/recalculate saved results without starting upstream collection |
| `/api/ludios-sense` | Same date/countries | Start or reuse a report |
| `/api/ludios-sense/status` | `{ "jobKey": "<returned jobKey>" }` | Poll progress without advancing collection |
| `/api/ludios-sense/continue` | `{ "jobKey": "<returned jobKey>" }` | Continue a running queue job when its worker is inactive |
| `/api/ludios-sense/report` | `{ "jobKey": "...", "generatedAt": "<result.generatedAt>", "revision": "<reportRevision>", "page": 0 }` | Read report rows in bounded pages |
| `/api/ludios-sense/recent` | `{ "jobKey": "..." }` | Read the saved watchlist |
| `/api/ludios-sense/game` | `{ "jobKey": "...", "generatedAt": "...", "store": "ios", "appId": "..." }` | Read chart history for a reported game |
| `/api/ludios-sense/icons` | `{ "jobKey": "...", "store": "ios", "appIds": ["..."] }` | Read icons for games in the saved report |

To attach a store icon to a Slack recommendation, call the existing
`sense_icons` tool with the saved `jobKey`, `store`, a single listing ID in
`appIds`, and `"format":"bytes"`. Decode `image.data` from base64 and use
the resulting JPEG in the report. `image.byteLength` and `image.sha256` let
the consumer verify the file. This works through the Cerebral connection.
The same POST endpoint accepts `Accept: image/jpeg` with that body for a raw
JPEG. Cerebral caches each thumbnail for 30 days by source artwork URL.
If the icon is missing or unsupported, keep the recommendation and store link.

Every saved report row includes `listingKey` and `gameKey`. The default
metadata response from `sense_icons` also returns both under `identities[appId]`.
After a confirmed Slack delivery, retain both keys for each published pick.
An equal listing key identifies the same store listing. Equal non-null game keys
identify the same Sensor Tower game, including across stores. For older picks,
look up the listing in its original saved report. When one side lacks a game key
and the listings differ, verify the possible match before suppressing a pick.
Only confirmed Slack deliveries establish which games Liz already recommended.

Dates must be valid ISO dates no later than today in Jakarta. Supported countries:
US, JP, CA, RU, DE, AU, GB. Supply at least one. Store is `ios` or `android`.

Suggested workflow: check usage/cache, start if needed, then poll status every
10–15 seconds. Stop polling on completion or error. A running, unpaused queue job
with `workerActive: false` can be continued explicitly; do not call continue on
every poll. Status also supports `action: "pause"` or `"resume"` for operator-directed
control. Do not automatically resume a budget-paused job.

When `reportLoaded` is false and a completed/paused result is available, use its
`result.generatedAt` and `reportRevision` to fetch report pages 0 through
`pageCount - 1`. Omit `revision` if absent. Combine each page's `result.games`.
On HTTP 409, refresh status and restart paging for the new revision rather than
mixing versions. A completed report may still have partial coverage: retain its
errors, coverage flags and reporting dates in Liz's summary.

Liz shares the UI's caches, job controls, request allowance, collection admission
and durable budgets. Access does not raise limits or bypass a disabled collector.
It does not grant cron, configuration, admin or deletion access. The authorization
log records `actor: "service:liz"` and `action: "sense.<operation>"`; authorization
is not a guarantee that the scan completed successfully. Existing human Google
session access remains supported, while an invalid supplied token fails closed.

## Deployment regression protection

Deploy the current `main` branch. Keep ongoing production branches up to date
with it before releasing; do not deploy an older local checkout.

Both `npm run build` and the Vercel project Build Command run
`node scripts/check-liz-access.mjs` before Next.js builds. The gate requires the
authentication modules and all four regression test files, runs the actual API
handler tests, and fails production builds if the token hash is missing or
malformed. An older checkout without the gate fails the project Build Command.
Tests cover the existing service API, Sense reporting, invalid/revoked tokens,
human session access, and denied operations; they use test credentials and mocked
backends without starting paid scans.

Keep the project Build Command as:

```sh
node scripts/check-liz-access.mjs && npx vitest run tests/liz-game-registration.test.ts && npx next build
```

Do not override this command in deployment settings or `vercel.json`. Prebuilt
uploads and rollbacks bypass building; operators must verify Liz access separately
before promoting those. Administrators can intentionally remove these controls,
so they protect normal builds rather than making access impossible to revoke.
For a live smoke check, send the existing token to POST `/api/ludios-sense/usage`
with valid date/countries and expect 200; missing/invalid tokens must return 401.
Never put the raw Liz token in source code or build output.

## Adding games with Liz

Use the existing token with POST `/api/service/games`. Required JSON fields:

- `name`: stable lowercase game key (letters, numbers, underscores or hyphens; starts with a letter), such as `rotateclips`.
- `appId`: the actual positive integer Cerebral/telemetry app ID; do not guess it.
- `bundleId`: the actual bundle/package ID in dotted notation; do not guess it.
- `adjustAndroid`, `adjustIos`: optional platform app tokens, defaulting to empty strings.

The API uses the same registration validation and storage as the human Games
Setting form. Success returns HTTP 201 with a public game summary. GET
`/api/service/games` then lists the new game. `canManage: true` means Liz may add
games; explicit `canEdit: false` and `canDelete: false` keep this grant create-only.
Existing games cannot be overwritten through this endpoint.

Duplicate name, app ID or bundle ID returns HTTP 409. On an ambiguous timeout,
read the games list before retrying; the uniqueness checks prevent duplicate
registration. Invalid fields return 400, and missing/invalid tokens return 401.
Registrations record `createdBy: service:liz`. Responses and audit logs never
include raw Adjust tokens. Adding a game does not grant admin or partner-access
management permissions.

The deployment gate includes `tests/liz-game-registration.test.ts`, exercising the
real registry against isolated storage mocks, including creation, attribution,
validation, duplicates, and permission boundaries.

## Connect Liz over remote MCP

Add a remote MCP server named **Cerebral** with Streamable HTTP at
`https://cerberus-analytics-spec-generator.vercel.app/api/mcp`.
Select bearer-token authentication and bind Liz's existing Cerebral token from
her secret store. For clients with a custom header field, set `Authorization`
to `Bearer <existing Liz token>`. The endpoint accepts a configured bearer
credential. Clients that require interactive OAuth need a separate integration.

Connect and refresh the tool list. Call `list_games` without arguments to check
the connection. The server exposes 17 tools for games, saved specs, and Sense.
Use `create_game` with a verified lowercase key in `name`, numeric `appId`,
and dotted `bundleId`. For Sense, check `sense_usage` and `sense_cache` first.
Use `sense_start` to run collection, `sense_status` to poll, and `sense_report`
to read result pages. Tool descriptions and input schemas are available through
MCP discovery. Scope, attribution, request budgets and token rotation use the
existing Cerebral service and reporting handlers.
