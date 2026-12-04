# PostgreSQL inline projection lock policy

Revision: 4. This records the user's agreed scope for issue #429 and the instruction to fix the design smells found in the implementation. Feature baseline: `2751e805` on `feat/postgresql-inline-projection-lock-policy`. The earlier revision prescribed a forwarding wrapper and structural error validator; the user explicitly requested removal of these designs after reviewing them.

## Feature behavior to preserve

Keep the existing registration array and advanced union `projections: { register, onInlineLockNotAcquired?: 'fail' | 'skip' }`. Preserve `projections.inline()` and `projections.async()`. The setting is PostgreSQL-specific, applies to all matching inline projections, and defaults to `'skip'`. Async processors keep their existing policies.

On refusal, `'skip'` commits events and continues with other projections. `'fail'` throws `InlineProjectionLockNotAcquiredError`, stops later projections, and rolls back events and earlier projection writes. A caller can retry later; introduce no retry loop. Inactive projections follow the same setting, with `projection_inactive` distinguished from `lock_not_acquired`. Unrelated events do not acquire a lock; unnamed projections preserve their existing handling. Sessions, supplied connections and transactions, custom schemas and versions, and the connection-string overload remain supported. Preserve the public boolean `PostgreSQLProjectionLock.tryAcquire` contract.

Keep the warning for every skipped projection, failure attributes and errors on the relevant spans, and `emmett.projection.lock_not_acquired.count`. Count each refusal once per projection and append attempt, including failures and retries, not once per event. Labels identify projection name, version, partition, handling type, reason, and action; exclude stream IDs and event counts. Database acquisition errors propagate without becoming refusals. Use Almanac telemetry assertions and clear Given/When/Then tests.

## Simplification requirements

- Keep one projection handler implementation and the public `handleProjections(options)` signature. Remove the forwarding wrapper, dedicated implementation file, and counter parameter. Do not introduce replacement lock hooks, callbacks, configuration knobs, factories, hidden state, or patches to globals, prototypes or third-party modules.
- Give metrics a coherent place alongside tracing and logging. Use the existing observability infrastructure and the store's configured meter. Metrics must remain available when tracing is disabled, inherit through child scopes, and be harmless when no meter is configured. Existing hand-built observability scopes without a meter remain valid; meter access is an additive optional capability. Review whether the scope-meter change is necessary and proportionate; the spec does not exempt it from design review.
- Identify this error by a dedicated type ID using existing Emmett conventions. The factory creates a real Error with typed details. Reject unrelated errors, plain structural lookalikes, copied data, and deserialized payloads. Do not build a schema validator into the error guard. This replaces the earlier structural-object acceptance deliberately, as part of the user's instruction to fix the identified smell.
- Remove compatibility plumbing around the private SQL acquisition helper. The private helper may return the detailed result directly; its public lock caller must still return a boolean.
- Remove the handwritten SQL fake, fabricated transaction and pool setup, exact SQL formatting assertions, arbitrary query-result casts, tests of the fake itself, and reconstructed event-store telemetry pipeline. Preserve their meaningful behavior checks against real PostgreSQL. Error identity and API type contracts remain unit tests.
- Cover advanced registrations through actual async consumption and projection truncation, not just construction. Preserve coverage of both policies and reasons, rollback, stopping later projections, retries, identity/version/partition, unnamed projections, unrelated events, database failures, warnings, traces, and per-projection/per-attempt counters.

Do not change lock SQL, migrations, stored data, lock keys, or the agreed option names. Keep documentation concise and backed by real tests. Do not add a generic telemetry framework or unrelated behavior.

## Verification and review

Run focused unit and PostgreSQL integration checks, `npm run agent:check`, the unit suite, and `npm test` from `src`. The user approved rerunning the full suite after the earlier interruption. Ask again only if another test run is interrupted. Validate changed Markdown and build docs.

Review the complete feature and its follow-up against the pre-feature commit `c7711708`, with separate fresh-context Step and Standards reviewers under review-implementation. Inspect design necessity as well as compliance; report a design problem even if a plan choice introduced it. Preserve earlier review files as historical reports of their narrower revision. Save new reports and handle findings under the skill's rules. Leave the fixes uncommitted; no push or PR was requested.

## Message-level skip telemetry

The user requested exact skipped-message identification from traces and logs, including stream names. Warning attributes and the inline projection span include `emmett.projection.message_ids`, `emmett.projection.stream_names`, and `emmett.projection.stream_positions`. These are aligned arrays in the order of the messages matching that projection. Positions are decimal strings so bigint values retain their precision. Unhandled messages are excluded, including when their positions fall between handled messages in the appended batch. The identifier fields stay out of metric labels. No event payload is added to telemetry.

Preserve one warning per skipped projection and append attempt. Refused appends retain the same identifying attributes on their error spans without emitting a skip warning. Test both lock contention and inactive projections, matching warnings and span attributes to the actual persisted IDs for successful skip-mode appends. Earlier clean review reports cover step 2; this requirement is the subsequent step 3 addition.

## Native scope creation instead of forwarding facades

The user requested a checkpoint commit before fixing the recursive scope facade and auditing other indirection. Checkpoint: `a3e7ecd4`. Remove `scopeWithConfiguredMeter` and the event-store collector's operation-scope forwarding helper. Almanac must create the actual child scope with the correct meter, rather than wrapping or modifying a supplied scope. Preserve the supplied parent's tracing, logger, links, message context and normal attribute behavior. Child scopes inherit the chosen meter, and selecting it must leave the parent and sibling scopes unchanged. A factory with no configured meter inherits the supplied parent's meter. The event-store factory has a configured meter, including its default noop meter, so its operation and projection metrics continue using that meter for noop, legacy and differently configured parent scopes.

Move the existing operation parent-selection contract into Almanac's native start-scope options and keep the existing Emmett option name as a compatible type alias. Starting a scope still accepts either a span context or an existing scope, with both together rejected by TypeScript. Root-scope meter configuration remains on the scope factory; child-scope creation can select the meter. Introduce no proxy, facade, global registry, hidden callback, method replacement or lock configuration. Keep existing one-argument projection handling and all telemetry identifiers and metric labels.

Remove the intermediate projection-info object left over from callback wiring. Keep the identity object shared by lock acquisition and the error, and keep bounded metric attributes separate from message-identifying log/span attributes. Retain helpers that own actual resource lifecycle or provide established reusable test scenarios. The user asked for removal of indirection, not unrelated behavior changes.
