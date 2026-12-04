# PostgreSQL inline projection lock policy

Revision: 5. Specification: [spec.md](./spec.md).

## Step 1: Original follow-up

Historical revision 1 validated required details, moved the counter-aware implementation behind a wrapper, and removed the real SQL executor fallback. Its review is retained in `reviews/`. The user subsequently identified the wrapper and structural validator as design smells. This step is superseded by step 2.

## Step 2: Simplify the implementation and test the public behavior

Apply spec revision 2 to the complete feature, including commit `2751e805` and the uncommitted follow-up. Remove the wrapper, counter parameter, structural validator, private boolean-result adapter, and SQL-fake test harness. Preserve the agreed projection configuration and all behavior in the spec. Review the resulting design independently of whether it matches this plan; do not treat a prescribed implementation as proof that it is sound.

### Files and conventions

Read `AGENTS.md`. Inspect every changed file from `git diff c7711708`, plus these plan/spec inputs. Relevant sources are Almanac `scopes/scope.ts` and its regular unit spec; PostgreSQL `postgreSQLEventStore.ts`, `projections/postgreSQLProjection.ts`, both lock helpers and the error factory; the inline-lock unit and integration specs; and the existing shared observability attributes and meter assertions. The dedicated handler file must be absent and absent from exports. Follow the existing Emmett type-ID convention in `typing/typeId.ts`, `errors/index.ts`, and their unit tests. Follow Almanac's ObservabilitySpec and metric/span assertions, the existing projection and lock integration specs, Pongo transaction integration tests, and consumer schema tests. Given/When/Then comments and test snippet region markers are authorized. Do not add production comments or unrelated abstractions.

### Required coverage

- `packages/almanac/src/scopes/scope.unit.spec.ts`: metrics work through root and nested scopes, with enabled and disabled tracing, and with an omitted meter. Keep existing scope object types assignable when no meter property is present. Preserve all prior scope tests.
- `packages/emmett-postgresql/src/eventStore/projections/postgreSQLProjection.lock.unit.spec.ts`: error identity for both failure reasons; real Error message, code, status and typed details; rejection of lookalikes, unrelated errors, copied/deserialized data and non-errors; both configuration forms; no injected lock hooks; exactly one public handler argument and no internal handler export.
- `packages/emmett-postgresql/src/eventStore/projections/postgreSQLProjection.lock.int.spec.ts`: preserve all prior real-store checks; stop later handlers on refusal; rollback and retry through every session path; unnamed projections; direct handler with requested partition/version and a legacy scope without a meter; advanced-form projection truncation and actual async consumption; held-lock and inactive telemetry for skip/fail; success and unrelated-event telemetry silence; multiple blocked projections and a multi-event batch; an actual SQL acquisition failure with no refusal metric or warning. Each test must be runnable alone.
- Preserve `packages/emmett-postgresql/src/eventStore/projections/postgreSQLProjection.unit.spec.ts`, `projections/locks/postgreSQLProjectionLock.int.spec.ts`, and `projections/pongo/pongoProjection.transaction.int.spec.ts`.
- In `packages/emmett/src/eventStore/observability/eventStoreCollector.unit.spec.ts`, verify that supplied parent scopes preserve trace structure and use the store's configured meter through nested scopes, both when the parent meter matches and when it differs. In the PostgreSQL lock integration spec, verify refusal metrics with noop, legacy meterless and different-meter operation scopes, and two blocked retries followed by success. Preserve the shared `packages/emmett/src/eventStore/observability/eventStoreCollector.unit.spec.ts` and `packages/almanac/src/testing/meterAssertions.unit.spec.ts` checks and the tested PostgreSQL documentation snippet.

### Verification

Run focused tests, `npm run agent:check`, and `npm test` after application changes. The full command contains the required unit suite. Run the direct partition/version integration case by itself to ensure its schema setup is independent. Check the changed Markdown and run `npm run docs:build`. Do not run a complete package build. Do not repeat an interrupted test run without permission.

### Review

Run review-implementation step 2 with fresh-context Step and Standards reviewers, using `git diff c7711708` plus the untracked plan/spec inputs. Earlier step 2 review: `reviews/20261203T171900_step2_review.md`; check both confirmed findings first. Its Step report was incomplete because the reviewer hit a usage limit, so complete the full Step-axis inspection as well as reviewing the fixes. Both reviewers must inspect the full feature and each listed test, including the scope-meter API and the error identity change. Save the two reports separately in a timestamped review file and act on findings under the skill. Do not commit the fixes or create a PR.

Step status: complete.

Verification: 64 focused unit checks and 39 focused PostgreSQL checks passed. The standalone partition/version case passed alone. `npm run agent:check` passed. The final `npm test` run passed 2,379 unit tests, 1,657 integration tests and 427 end-to-end tests, with 5 skipped tests in total. The documentation build and changed-Markdown checks passed; the README example matches the integration-test region. No complete package build was run because it was not requested.

The fresh Step and Standards reviewers returned no findings after checking the earlier meter-ownership and retry-counter findings. See [the final review](./reviews/20261204T072857_step2_review.md). Those fixes were included in checkpoint `a3e7ecd4` before step 4.

## Step 3: Identify skipped messages in logs and traces

Add the three message-identification attributes specified in spec revision 3 to the existing warning and inline projection span. Derive them directly from the filtered message metadata and keep them separate from metric attributes. Preserve all lock policy, error, warning-count and metric-count behavior; add no options or abstractions.

Strengthen the real PostgreSQL telemetry tests to compare message IDs with persisted events, assert aligned stream names and decimal stream positions, exclude a nonmatching message between matching messages, check held-lock and inactive cases for both policies, preserve the absence of a skip warning on failure, and assert that identifier fields are absent from metric labels. Confirm the new assertions fail before adding handler attributes, then run the lock integration file, `npm run agent:check`, `npm test`, and the docs build. Update PostgreSQL documentation and README with the attribute names and how to locate the affected events.

Step status: complete. The four strengthened telemetry cases failed before the handler change. All 29 focused PostgreSQL cases then passed. `npm run agent:check`, the docs build, and the full suite passed: 2,379 unit tests, 1,657 integration tests and 427 end-to-end tests, with 5 skipped tests. Those changes were included in checkpoint `a3e7ecd4` before step 4.

## Step 4: Move scope creation into Almanac and remove indirection

Checkpoint the current state before changing it, as requested; checkpoint commit is `a3e7ecd4`. Implement the native-scope requirements in spec revision 4. Audit the complete feature diff against `c7711708` for facades, pass-through layers, leftover callback plumbing and copied interfaces. Remove the recursive meter facade and the collector operation helper; let the existing Almanac scope factory create the correct child directly. Move the existing operation-parent option contract into the owning package and retain its Emmett public name as a compatible type alias. Simplify the leftover projection-info object without changing lock/error/telemetry behavior. Do not remove resource-lifecycle test helpers or reusable scenario tables merely because they are functions.

Add test-first coverage in `packages/almanac/src/scopes/scope.unit.spec.ts` for native child-meter selection, parent/sibling isolation, grandchild inheritance, native start under an existing scope, retained parent tracer/logger/context despite differing factory configuration, default attributes, inheritance when the factory has no meter, and type-level exclusive parent choices. Preserve all prior scope tests, collector nested-meter/trace assertions, PostgreSQL external-parent scenarios, retries, and message-identifying logs/spans. Run focused unit and PostgreSQL integration checks, `npm run agent:check`, the full `npm test` suite and relevant docs checks. Ask before rerunning any interrupted test run.

Use review-implementation step 4 with fresh Step and Standards reviewers, `git diff a3e7ecd4` for the change and `git diff c7711708` for the complete feature audit. Earlier step 4 reviews: none. Both must question whether indirection has been removed rather than renamed or moved. Check existing conventions and all affected tests, save reports in `reviews/`, and handle findings under the skill. Leave the post-checkpoint fixes uncommitted unless the user asks for another commit.

Step status: complete. Checkpoint `a3e7ecd4` was committed before edits. The native scope tests first failed before implementation; 66 focused unit cases and 39 focused PostgreSQL cases now pass. `npm run agent:check` passed, and the final full suite passed 2,383 unit tests, 1,657 integration tests and 427 end-to-end tests, with 5 skipped tests. Changed Markdown validation passed. Application documentation did not change in this step, so its build was not repeated. The two fresh reviewers returned no findings; see [the step 4 review](./reviews/20261204T082230_step4_review.md). The post-checkpoint fixes remain uncommitted.
