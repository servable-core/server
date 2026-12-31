# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

For fast copy-paste usage (including the `Servable.App.Transaction` taxonomy), see `QUICKREF.md`.

## What this repo is

`@servable/server` — the engine-agnostic orchestrator. `launch({ servableConfig, engine })` (`src/launch/index.js`) is the single entry point every app calls: adapts config, hydrates `global.Servable` via the given engine (`engine.createApp()` + `ServableClass().hydrate()`, which calls `engine.adaptApp()`), builds and validates the schema, brings up local system dependencies (`launch/system/` — docker-compose orchestration for local dev, unrelated to schema), then boots (`launch/start/`) and wires everything (`launch/wireSchema/`).

Defines the *taxonomy* (contracts) engines implement — `Servable.App.Transaction`'s shape, for instance (see `QUICKREF.md`) — with safe no-op fallbacks so `Servable.App.X` is never `undefined` even for an engine that hasn't wired real support for `X`.

## unischema — what boot does now, and what it used to do

See `.docs/technical/unischema-plan.md` (workspace root) for the full plan and reasoning.

**Removed entirely**: `launch/start/boot/qualify.js`, `launch/start/migrate/`, `launch/start/migrationsPayload/`, `launch/start/launchers/auxiliary/{didMigrateStepSuccessfully,didMigrateSuccessfully,didNotMigrateError,willMigrate,didConsumeValidation}/`, `launch/start/handleDistribution/` (a pod-A-sees-pod-B-migrating watcher that was already fully dead — its body was entirely commented out, and even uncommented its imports pointed at a path that no longer existed), `lib/utilsDatabase/classes/parseServerState/` (the `MigrationStateEnum`/`migrationsAttempts`/version-comparison machinery). None of it is read or written anywhere in the new code — a rollback to a pre-unischema image finds `ParseServerState` exactly as it left it.

Also removed, found later by a direct audit rather than by the original sweep: `migrationFailureError: String` in `lib/utilsDatabase/classes/{seedState,configState}/schema/index.js` — copy-paste residue from the same shared schema template as `ParseServerState`, with zero references anywhere outside its own declaration. Everything else in those two schemas (`state`/`version`/`dataSHA`/`lastOperationStartedAt`/`lastOperationEndedAt`) is genuinely active and unrelated to migration — this was the one literal migration-branded leftover in a place otherwise correctly identified as out of scope. If you're auditing this package for anything else migration-shaped later, `grep -ri migrat` across `src/` is exactly how this was found — it comes back clean now.

**What replaced it**: `launch/start/boot/index.js` now does exactly one thing before calling `engine.launch()` — `launch/start/schemaState/checkSchemaCompatibility.js`, which either says this build is safe to boot or throws (caught by `boot/index.js`, which calls `quit()` the same way the old machinery did on a hard failure). Two independent checks inside it:

1. **Drift** (hard-fail, every environment) — the artifact `normalizeArtifact()` produces from *this boot's own* `buildSchema()` result must hash-match the committed `servable.schema.json`. A mismatch means someone edited a protocol's `schema.json` without running `servable schema build`/`apply` before committing.
2. **Compatibility floor** — refuses to boot if this build's own `compatibilityFloor` (read off the committed artifact) is *lower* than what's recorded in the engine's state store (`stateStore.schemaState` — see "State store (utilless)" below; before utilless this was `ServableSchemaState` in the separate utils database). That's the actual answer to "pod A on schema n, pod B migrates to n+1, A left with a mismatched DB": additive changes never move the floor (so this never fires for the overwhelming majority of deploys), and a floor bump only ever comes from `servable schema contract` — a newer deploy that already removed something this build's code might still expect.

On success, `checkSchemaCompatibility` calls `stateStore.schemaState.recordApplied`, which upserts the record with this build's hash and raises the stored floor to match if this build's is higher — never lowers it.

**No more apply lock, at any level.** The old coordination existed because two pods running arbitrary `up.js`/`down.js` migration scripts concurrently was a real correctness problem. After unischema, boot only ever does additive schema convergence (Parse's own `_SCHEMA` upsert, already idempotent — `deleteExtraFields: false`/`recreateModifiedFields: false` in the engine's `doLaunch`). Two pods doing that concurrently both end in the same state. Nothing to protect, so nothing was replaced.

## Production scenarios and test coverage

See `.docs/technical/unischema-plan.md`'s "Production scenarios" section for the full nominal/edge-case walkthrough of what actually happens with two pods on different builds sharing one database (the original "pod A on schema n, pod B migrates to n+1" question) — worked through against this package's own code, not just the general design.

One real bug was found and fixed while writing that section, worth calling out here since it's easy to reintroduce: `recordAppliedArtifact.js` used to do a separate `findOne` read followed by a `findOneAndUpdate` write, computing `Math.max(existing, own floor)` in JS between the two. That's safe for two pods on the *same* build racing, but not for two pods on **different** builds — an old, low-floor pod's stale read-then-write could regress an already-raised floor back down if its write landed after a new, high-floor pod's write. Confirmed against a real MongoDB before fixing it. Now a single atomic aggregation-pipeline `findOneAndUpdate` (`compatibilityFloor: { $max: [...] }`, evaluated by MongoDB at write time — no intervening read to go stale). Since utilless that update lives in the engine (`@servable/parse-server-engine`'s `src/stateStore/index.js`, `schemaState.recordApplied`), and the contract in `src/lib/stateStore/index.js` requires it of every engine. **Don't go back to a read-then-write shape without re-proving it's race-free the same way the engine's `tests/integration/stateStore.test.js` does.**

Tests:
- `tests/unit/checkSchemaCompatibility.test.js` — every scenario from the plan doc's walkthrough, against a fake state store (no real MongoDB), named to match that section.
- The concurrent-write race, against a real MongoDB, moved with the implementation to `@servable/parse-server-engine`'s `tests/integration/stateStore.test.js`.

## State store (utilless) — no more utils database

PEAKUB-321. The separate "utils" MongoDB is gone from this package. Everything boot records — the compatibility floor, and the seed/config hash-skip state — goes through an **engine-owned state store**:

- **Contract**: `src/lib/stateStore/index.js`. The engine exposes `createStateStore({ servableConfig })` returning `schemaState.{get, recordApplied}` and `bootState.{get, save}` (`kind: 'seed' | 'config'`). Named operations on purpose, not get/set primitives — `recordApplied` must stay an atomic never-lower update.
- **Fails closed, no no-op fallback** (unlike `Servable.App.*` contracts): a store that silently did nothing would disarm the floor guard. It is resolved in `launch/start/boot/index.js`, inside the same `quit()` path as `checkSchemaCompatibility`, and returned to `launch/index.js`, which hands it to `seed()` and `config()`.
- **`src/lib/stateStore/runTracked.js`**: the hash-skip logic seeds (`launch/seed/handleProtocol/auto`) and configs (`launch/config/handleProtocol`) both had — skip when `LoadedSuccessfully` with the same hash, otherwise record `Loading`, run, then `LoadedSuccessfully`/`ErrorLoading`. State values (`bootStateEnum.js`) are the old keynum numbers, so imported records keep their meaning.
- **Not a lock**: `Loading` never kept a concurrent pod from running the same seed (idempotency comes from `uniqueRef`). Don't read mutual exclusion into it.
- **Removed**: `lib/utilsDatabase/` (incl. the dead `parseServerInstance` models), `domain/servable/agenda/` and `Servable.Agenda`, `launch/seed/seedProtocol/` (imported a path that never existed), `servableConfig.distribution` defaulting and `envs.utilsDatabaseURI` in `lib/adaptConfig/basic.js`, and the `agenda`/`keynum`/`mongodb`/`mongoose` dependencies. `configuration.lock` no longer exists.
- **An empty store is a legitimate starting point**: the floor defaults to 0 and the first boot re-runs the hash-skip passes (seeded rows are matched by `uniqueRef`, so nothing is duplicated). **Neither this package nor the engine carries any legacy code or env var for the old utils database.** An app upgrading from an older version copies its state across once with a throwaway script of its own (for peakub: `peakub/scripts`' `project/servable-migrate-utils-state`, run in development and production — PEAKUB-325). **Never release this together with a `servable schema contract`**: during the rolling deploy old pods check the floor in the utils database and new pods in the engine database.

Tests: `tests/unit/stateStore.test.js` (contract resolution, fail-closed), `tests/unit/runTracked.test.js`, `tests/unit/seedAuto.test.js`, `tests/unit/configHandler.test.js`, all against in-memory fakes.

**`yarn test:unit` currently can't start** — its script preloads `--require=dotenv/config`, and `dotenv` isn't a dependency of this package (it isn't installed on `main` either). Run jest directly until that's fixed: `node --experimental-vm-modules --experimental-specifier-resolution=node node_modules/.bin/jest --config ./jest.config.json`.

## Testing gotcha

`checkSchemaCompatibility` takes `schemaBuildResult` (launch's own `buildSchema()` output) and calls `@servable/tools`' `normalizeArtifact()` on it directly — never re-run `buildSchema()` a second time to check drift, that defeats the point of splitting `normalizeArtifact`/`compileArtifact` the way `@servable/tools` does (see that package's own `CLAUDE.md`).

Never call `@servable/server`'s own `launch()`/`launchSystem` from a test — it triggers a real docker-compose recreation of shared local dev infrastructure (redis, clickhouse, minio, the app's own mongo, etc.), which has actually happened once and briefly took 13 shared containers down. Drive `checkSchemaCompatibility()` (or its collaborators) directly against mocks or a real, already-running scratch MongoDB instead, exactly like the two test files above do.

## This package's own bundled protocols

`src/protocols/` (`uniquerefable`, `servableconfigurable`, `servableautoseedable`, `manualable`, plus three schema-less trigger-only ones — `disposableorphansable`/`disposablechildrenable`/`disposablefromqueryorphansable`) are framework-provided protocols every app gets for free: `lib/adaptConfig/basic.js` unconditionally prepends this directory to `servableConfig.protocols.local` on every real boot, ahead of the app's own `protocols/`. Migrated the four with schema content to flat `schema.json` (same convention as everywhere else — see `.docs/technical/unischema-plan.md`'s "Migrating `@servable/server`'s own bundled protocols" section), fixing a `classLevelPermissions_` (trailing underscore, never read by any loader version) typo along the way for these four specifically — the same typo elsewhere in the codebase was deliberately left alone and filed as PEAKUB-233, since fixing it changes real, already-running permission enforcement and needs its own rollout decision.

**If you ever touch `lib/adaptConfig/basic.js`'s protocols.local prepend, `@servable/cli`'s `loadServableConfig.js` has its own copy of this exact behavior** (resolving this package's installed path rather than importing it, to avoid depending on a real engine — see that file's own comment) and needs to stay in sync, or `servable schema build`'s committed artifact will silently drift from what a real boot resolves again, the same way it did before that fix.

**Folder structure also modernized to the v1.1.0 loader convention** (these four had no `apiVersion` at all, defaulting to v1.0.0 — confirmed by tracing `domain/protocolLoader/v1.0.0.js` vs `v1.1.0.js`'s own hardcoded paths, not by inspection):
- `manifest.json` → `index.json`, with `"apiVersion": "1.1.0"` added.
- A protocol's own managed classes: `classes/<name>/class/{index.js,protocols.js}` → `models/<name>/{class.js,protocols.js}` (flat, no `class/` wrapper — matches `publishable`'s `models/publishableasset/`).
- A protocol's contribution to a class it doesn't own: root-level `class/{index.js,protocols.js}` → `target/{class.js,protocols.js}`.
- Data triggers on that target class: one merged `triggers/index.js` → one file per trigger under `target/triggers/` (`beforesave.js`/`aftersave.js`/`afterdelete.js`, default export, matching `publishable/target/triggers/`) — v1.1.0's loader still falls back to a merged `target/triggers/index.js` if no individual files are found, so this split wasn't strictly required, but matches the actual modern convention rather than just the minimum the loader accepts.
- `servableconfigurable`'s `_afterInit/index.js` → a real `main.js` (`{ __servableType: 'main', afterInit: async (props) => {...} }`, matching `publishable/main.js`'s shape). **This one wasn't just a style change**: v1.0.0's loader looks for `afterInit/index.js` (no underscore) — `_afterInit/index.js` (underscore-prefixed) was never actually read by *any* loader version. `servableconfigurable`'s `afterInit` hook (which wires up config change listeners — see `lib/wire/`) had never once fired. Confirmed by instantiating the real `ProtocolLoaderV1_1_0` directly against each migrated protocol and calling `ownProtocols()`/`ownProtocolsClass()`/`triggers()`/`afterInit()`/`schemaRaw()` — all resolve correctly now, `afterInit` included.

`schema plan --ci` after this restructuring reported no changes at all (folder layout isn't schema content), confirming the two migrations (schema format, then folder structure) were independent and neither broke the other.

## `healthcheck` was never rendered by docker-compose adaptation — unrelated to schema, found while wiring `backend/main` to the real published packages

`launch/system/launchDockerInstances/handleProtocol/adaptServices/adaptService.js` only ever adapted `volumes`/`environment` (the `command` adapter is dead, commented out) and returned `{...service, volumes, environment, networks}` — `healthcheck` passed through the `...service` spread completely unrendered. Any `<%= %>` placeholder inside a service's `healthcheck.test` reached Docker literally, verbatim. Found via two real containers in `backend/main`'s own `docker-compose.yaml` (`ledger-postgresql`/`cherami-postgresql`) stuck permanently `unhealthy` — `pg_isready -U <%= LOCAL_SYSTEM_LEDGER_DB_USER %> -d <%= LOCAL_SYSTEM_LEDGER_DB_NAME %>` failing on `/bin/sh`'s literal syntax error on every probe, despite the database itself being perfectly reachable (the *same* variables in `environment.POSTGRES_USER`/`POSTGRES_DB` on those same services rendered fine, since `environment` does go through `adaptEnvironmentVariable.js`). Not something unischema introduced — the identical template exists in the original, non-unischema `backend/main` too.

Fixed with a new `adaptHealthcheck.js` (same `ejs.render` call as `adaptEnvironmentVariable.js`, applied per-string to `healthcheck.test`, array or single-string form) wired into `adaptService.js` the same way `volumes`/`environment` already are. Verified against the exact real healthcheck strings from `backend/main`'s compose file directly (not just conceptually) before publishing.

## `servableConfig.system.docker.namespace` — isolating multiple worktrees' docker-compose stacks

Two worktrees of the same app (e.g. `backend/main` and `backend/main-unischema`) share the identical `docker-compose.yaml` template, and `servableConfig.id` is normally the same across them too (it's the app's own identity, not a checkout identity) — so `projectName` (`${servableConfig.id}-${protocol.id}`) collides, and worse, any service with an explicit `container_name:` (several do, e.g. `ledger-postgresql`/`cherami-postgresql`) collides literally: Docker treats `container_name` as a single, unique resource regardless of which directory/project asked for it. Bind-mount volumes are already fine (relative to each worktree's own directory) and host ports already self-resolve automatically (`adaptServicesPorts/adaptPort.js`'s `getPortNear` picks the nearest free port when the declared one is taken — this is why a port can appear to silently "drift" between worktree runs; that's this mechanism working as designed, not a bug) — `container_name` had no equivalent.

Set once per worktree, in that worktree's own `servable.config.js`:
```js
system: { docker: { namespace: 'unischema' } }
```
This does two things: incorporates the namespace into `projectName` (`handleProtocol/index.js`), and suffixes every service's explicit `container_name` (new `adaptServices/adaptContainerName.js`, wired into `adaptService.js` the same way `adaptHealthcheck`/`adaptEnvironmentVariable` are) — `ledger-postgresql` becomes `ledger-postgresql-unischema`. Unset (the default), both are complete no-ops, byte-identical to before.

**Fixed a related bug while adding this**: `adaptConfig/basic.js` only set `system.docker`'s `enabled`/`environments` defaults if the *entire* `system.docker` object was missing — a servableConfig that sets only `system.docker.namespace` would have silently lost `enabled`/`environments` entirely. Changed to per-key defaulting. Verified: setting only `namespace` still yields `{ namespace, enabled: true, environments: ['development'] }`.

**Two more bugs found doing a real, live boot of this feature** (started the real app, not a unit test — see "Testing gotcha" above for why this specific class of bug needs that):

1. **The host bind-mount data directory (`.system/<protocol.id>/docker/data/...`) was never namespace-aware either.** `targetDockerPath.js` (and everything downstream of it — `targetDockerComposePath.js`/`shaPath`, `targetDataPath.js`, `copyDataIfNeeded.js`, `updateTargetCompose.js`, `existingCompose.js`) resolved purely from `process.cwd()` + `protocol.id`, never `servableConfig`. Two docker-compose projects (different `namespace`, same `protocol.id`, same `cwd`) landed on the *identical* host directory for their bind mounts — confirmed with a real crash: two `mongod` containers both trying to lock the same `.system/app/docker/data/engine-database-mongo/mongod.lock`, one refusing to start (`DBPathInUse`). Threaded `servableConfig` through the whole chain so the namespace, when set, is part of this path too (`.system/<namespace>/<protocol.id>/docker`).
2. **`adaptConfig()`'s two-call sequence clobbered the dynamically-detected `utilsDatabaseURI` back to `undefined`** the moment a port actually had to be reassigned (exactly what running two namespaces at once triggers) — see the fix in `basic.js` and its own inline comment for the full trace. This is the bug that actually blocked the schema-compatibility check (`ECONNREFUSED 127.0.0.1:27017`) during this same live-boot test, independent of the two findings above. (utilless later removed `envs.utilsDatabaseURI` from `basic.js` altogether; the comment left there warns against reintroducing an unconditional assignment for the same reason.)

Both found and fixed in the same session as the `namespace` feature itself, by actually running two worktrees' worth of the same app at once rather than trusting the design on paper — the standing lesson from this whole project (see the CLI's own "Testing gotcha" note about `servable model add`/`servable schema plan` for the same pattern: importing a function directly proves the function works, not that the real, fully-wired path does).

**Third bug, same live-boot test, not namespace-related at all**: `launchDockerInstances/handleProtocol/system/server/docker/docker-compose.yaml`'s own bundled `servable-redis-cache` service had `REDIS_DISABLE_COMMANDS: FLUSHDB,FLUSHALL` set — but `@servable/parse-server-engine`'s `createCacheAdapter()` constructs Parse Server's own built-in `RedisCacheAdapter`, which calls `FLUSHDB` on connect as documented library behavior. Every app that configures `SERVABLE_REDIS_CACHE_URI` crashed the instant the cache adapter connected: `ERR unknown command 'FLUSHDB'`. Removed the disable - a pure cache instance is safe to flush by design (nothing lost that isn't immediately rebuildable), unlike a real data store. This one is genuinely pre-existing in this bundled compose file and unrelated to `namespace` - it would have hit any app using this cache adapter, on any branch, the first time nobody happened to trip over it before.

## Session-user cache (2026-11-23, audit F3, owner's Q1092 a)

`src/lib/sessionUserCache/`, used by `launch/wireSchema/register/routes/utils/userResolver.js` for the legacy session-token path (the JWT path is unchanged). Who a token is, remembered in this process by `sha256(token)` (32 hex) for `sessionUserCacheTtlMilliseconds` (10 s), never past the session's `expiresAt`, bounded LRU (`sessionUserCacheMaxEntries`, 10,000), each request getting its own user rebuilt from a JSON snapshot (`toJSON` / `fromJSON`). Only a found, valid session is remembered; a lookup running when an invalidation arrives is not stored. Device binding is checked on every request, hit or miss. Settings in `servableConfig.configuration.config.server`, overridden by `SERVABLE_SESSION_USER_CACHE` (on/off), `SERVABLE_SESSION_USER_CACHE_TTL_MS`, `SERVABLE_SESSION_USER_CACHE_MAX_ENTRIES`. It starts only when the engine reports invalidations (`Servable.App.SessionInvalidations`, contract and fallback in `src/domain/servable/sessionInvalidations/`): a sign-out, a revoked or changed session, a saved or deleted user are forgotten at once in this process; another replica's are bounded by the TTL (10 s). Tests: `tests/unit/sessionUserCache.test.js`.

## Trigger plan (2026-11-23, framework audit F1 + F2, owner's Q1091 a)

`launch/wireSchema/register/classes/registerTriggers/triggerPlan.js` resolves once, at wire time, what each save/delete trigger of a managed class runs: the protocols attached to it (the managing protocol's `classProtocols`) whose trigger files export that kind, in the order the legacy `performClassProtocol` ran them (dependencies from `target/triggers/metadata.json` first, each once), then the class's own hooks (`beforeSave` then `beforesave`...). Each protocol's trigger files are resolved once per boot (no loader call, no `fs.access`, no `import()` at save time). A Parse trigger is registered only for the kinds that run something, plus beforeSave wherever afterSave runs (it puts `dirtyKeys` in `request.context` for the afterSave hooks); `_Session` stays untouched. `SERVABLE_TRIGGERS_ONLY_WHERE_HANDLED=off` (or `servableConfig.triggers.areRegisteredOnlyWhereHandled: false`) registers the four kinds on every class again, still from the plan. String-named protocols still get fresh `{ id, params: {} }` per call; afterSave still starts the class hooks first and runs in the background. A dependency cycle (the legacy code recursed forever) is broken and logged.

Tests: `tests/unit/triggerPlan.test.js` (random protocol graphs against the frozen legacy code in `tests/fixtures/legacyTriggers/`, through `tests/fixtures/triggerEquivalence.js`) and `tests/unit/triggerPlanRealApp.test.js` (backend/main's real protocols and trigger files, read only, every class x kind; skipped without the workspace; `SERVABLE_TRIGGER_PLAN_APP` overrides the path). What Parse itself does differently once a class has no trigger is pinned in the engine's `tests/integration/emptyTriggers.test.js`.

## Disabled routes, services and live queries are honoured (2026-11-23, owner's Q1376 a)

`launch/wireSchema/register/{routes,services,livequeries}/validate.js` were `async`, so `!validate()` tested a promise and everything was registered, `disabled: true` included. They are synchronous and say why an export is left out (`reasonRouteIsNotDefined`, `reasonServiceIsNotRegistered`, `reasonLiveQueryIsNotRegistered`); `registerItem.js` logs each named item left out (`console.info`). A route needs a handler, a live query a query, a service a handler: **a service's `register` hook stays optional**, as `domain/servable/services` treats it (the old test also required it, which no backend/main service has: honouring it as written would have dropped all of them). Checked on backend/main on 2026-11-24 by importing every file the loaders read: 1,025 routes all kept, 388 services kept (17 more not importable without Typesense's env, all with an id and a handler), 2 bunnyable `services/upload/lib/` helpers left out (they export functions, were registered as services with no id). No option: it was a bug. Test: `tests/unit/wireSchemaRegistration.test.js`.

## Jobs registry and run now (2026-11-27, owner's Q431 a / Q435 a)

`src/domain/servable/jobs/index.js`, wired in `domain/servable/index.js`'s `hydrate` over the engine's own `App.Jobs`:
`Servable.App.Jobs.define` records each descriptor by its `id` before handing the engine a handler wrapped in the job's
lock; `findJob`, `listJobIds` and `runNow({ id, params, asOf, isDryRun })` answer from that registry. `runNow` never
throws: a refusal is `{ hasRun: false, refusalCode }` (`jobNotFound`, `jobIsRunning`, `paramsNotSupported`,
`dryRunNotSupported`, `asOfNotSupported`, `asOfNotADate`), a handler that throws is `{ hasRun: true, hasFailed: true }`.
What a run now may pass is the descriptor's to declare (`runNowParams`, `isDryRunSupported`, `isAsOfSupported`). The
lock is the app's, `servableConfig.jobs.lock({ key, ttlSeconds, operation }) → { isAcquired, result }`, keyed
`servable:job:<id>`, shared by the scheduled run (which skips when busy) and a run now (which answers `jobIsRunning`);
without it jobs run unlocked, as before. The engine is unchanged (still one Agenda instance per job, the known issue in
the jobs reference). This package has no door: the app guards its own route. Design:
`.docs/technical/job-run-door-design.md` (workspace root). Tests: `tests/unit/jobsContract.test.js` (incl. a 60-run
property test of the lock).

## The scope of a session (2026-12-31, owner's Q940 a; not published yet)

`_Session.scope` limits what a session may do (`src/lib/auth/sessionScope.js`). It travels in the access token (claim `scope`) and is stamped on the user as
`_authSessionScope` on every path of `userResolver` (token, session, cache). A refresh or a rotation keeps it and never lets it outlive its row; a scope that
cannot be read means nobody is signed in. The engine applies it (its CLAUDE.md, "Limited sessions"). Contract: `Servable.App.LimitedSessions`
(`src/domain/servable/limitedSessions/`). Tests: `tests/unit/sessionScope.test.js`.
