# Ludios Sense for Liz

Import the operations in `openapi.json` into Liz’s existing Cerebral connector. Bind its existing bearer secret in the connector settings. The production server is `https://cerberus-analytics-spec-generator.vercel.app`. Liz owns the schedule, delivery ledger and Slack destination. Sense owns collection and detection.

## Run and read

1. Use the requested Jakarta date and the team's market selection. For the standard seven-market scan send `["AU","CA","DE","GB","JP","RU","US"]`. Use the same selection every day for comparable results.
2. Call `findSavedSenseRun` and read `scan`. If it is null and this is a scheduled collection, call `startSenseRun` once with the same inputs. Save its job key so Liz can resume after a timeout or restart. A saved-report-only request ends on a cache miss.
3. Poll `getSenseRunStatus` every 10–15 seconds with bounded retries and backoff. Stop on an error or pause and surface the reason. Call `continueSenseRun` only when running, explicitly unpaused and the worker is inactive. On a time limit, retain the job key for a later poll.
4. On completion, call `readSenseReportPage` with the job key, `result.generatedAt`, `reportRevision` as `revision` when supplied, explicit `scope: "shortlist"` and page 0. Read through **that response’s** `pageCount - 1`. A 409 means refresh status and restart from page 0. Use `scope: "all"` for candidate audits. `totalRecords` counts all evaluated store listings. Count returned rows separately.
5. Read `readSenseWatchlist` for follow-ups. Fetch `readSenseGame` for the few charts needed for curation. Supply the report timestamp. When following a watchlist row from an earlier report, use its source job key and timestamp. Cache a completed set of pages in Liz before composing a post.

## Interpret the evidence

- Start with the per-store watermark, selected markets, coverage flag and errors. Show the latest available observation date beside each pick. An empty partial result or an unchanged store watermark cannot establish a quiet market.
- Each game’s current `evaluation` gives the latest downloads, three-day average, baseline, growth multiple and flags. Read each `evaluation.evidence.events` entry even when the current signal is `none`. The event metrics apply to its qualifying date. Use the row’s current evaluation to say what is happening now. Keep store and contributing countries explicit throughout.
- `live` means the latest available reporting day qualified. `revised` means the same day and comparable countries had an earlier nonqualifying assessment. Cite the original and updated figures. `catch_up` means the run found an earlier qualifying day without a comparable prior assessment in retained evidence. `date` is the day that qualified. `firstKnownAt` is when Sense recorded the qualification.
- `evaluation.rechecks` can confirm, withdraw or leave earlier evidence inconclusive. A withdrawal of a previously posted pick merits a correction. Missing values, short history, provisional Android estimates and an incomplete baseline should stay visible in the wording. Launch traction and rebound rows are research leads.
- `historicalDaysChecked` counts comparable days that the current run could reconstruct out of its 14-day lookback. Missing evidence on an older or derived report means retrospective coverage is unknown. Such reports still expose their saved current evaluations and charts. Historical charts viewed later cannot establish what a live run knew.
- Prioritize included games. Use review-classified rows for editorial review. The shortlist can also contain a companion store listing linked by a verified unified app ID. Check each listing’s signal. Market totals here cover selected countries per store.
- Lead with a fresh breakout or a retrospective discovery still holding scale. For a comparable basket, the existing watchlist convention is latest downloads of at least 1,000 and a current three-day average at least 80% of the reference average. If current coverage is inadequate, label the current scale unknown. Save cooled historical discoveries for the weekly recap.

## Deliver once

Persist consumed report revisions and posted breakout IDs in Liz’s durable storage. Within a report group qualifying dates by `breakoutId`. Persist `eventId` for individual evidence days. Across stores, combine overlapping breakouts only when the nonempty unified app ID matches. Keep both stores’ evidence. Older reports can be keyed by store, app ID, markets and evaluation date.

Key a pending Slack delivery to the chosen breakout and update type. Store the returned Slack message timestamp and use that thread for a material update or withdrawal. On ambiguous delivery, reconcile the pending message before retrying. A repeated report read should produce the same editorial decision.

## Read-only acceptance check

Run `python3 read_saved.py 2026-12-02` with the connector secret supplied by Liz’s secret manager as `LIZ_BEARER_TOKEN`. This reads the saved seven-country shortlist and prints counts, rule version, watermarks and coverage. As verified on December 3, the December 2 report returned 5,999 evaluated listings, 75 shortlist rows and a November 30 watermark for each store. Cached reports have a retention period. A later acceptance check can use a newer completed date.
