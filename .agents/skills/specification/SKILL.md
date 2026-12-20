---
name: specification
description: Turn an idea into a detailed specification. Use when the user wants to refine an idea before implementation.
---

# Specify an idea

This skill takes the current conversation context and codebase understanding and produces a spec. Do NOT interview the user; just synthesize what you already know.

## Process

1. Explore the repo to understand the current state of the codebase, if you haven't already. Use the project's domain glossary vocabulary throughout the spec, and respect documentation in the area you're touching.

2. Sketch out the seams at which you're going to test the feature. Existing seams should be preferred to new ones. Use the highest seam possible. If new seams are needed, propose them at the highest point you can. The fewer seams across the codebase, the better - the ideal number is one.

Check with the user that these seams match their expectations.

3. Write the spec using the template below.

4. Every decision in the spec comes from an answer in `qa.md` or from the existing code. If a decision has no such source, ask.

5. A developer can implement each decision without choosing between options. If they would have to choose, ask.

6. If the feature adds work each time an existing operation runs, such as an extra database query, the spec states that work and the answer in `qa.md` that allows it. If no answer allows it, ask.

7. If you found something that was missed or is still open, store what you have in spec.md and ask if user would like to go back to q&a.

8. Spec must not have any open items, unless they're explicitly marked by user as out of scope or follow up items. You must never make such decisions on your own.

9. After each write or update of the spec, bump its revision. Check your edits against the briefs in `review-specification`, then run that skill before showing the spec to the user.

10. When you add an answer to `qa.md`, name the spec revision that holds it, for example `## Q12 (spec r3)`.

Store `spec.md` in `specs/<feature>/` (reuse the subfolder holding `qa.md` if it exists, or create `specs/<feature>/` if not).

<spec-template>

# <feature>

Revision: <n>

## Problem Statement

The problem that the user is facing, from the user's perspective and the goal.

## Solution

The solution to the problem, from the user's perspective. Use simple, direct explanation without oversimplifying, following gradual explanation. Avoid strawman arguments — explain, do not advocate. Explain the architecture, storage model, and key performance and reliability rules clearly, including why key choices exist, before `## Acceptance criteria` builds on them. Acceptance criteria verify the design; they do not replace the explanation. Add diagrams where helpful without making the section verbose. Ensure that both human and agent know what is to be done and how.

## Acceptance criteria

Follow BDD and Example Mapping: group scenarios by concrete rules derived from the requirements (business or technical — never vague, bolted-on, or invented just to pad the list). Under each rule, list concrete examples in three parts:

- `GIVEN` — the state of the world before the behavior starts.
- `WHEN` — the action or event being specified.
- `THEN` — the observable result with concrete values.

<feature>
1. <rule derived from a requirement>
   1.1. GIVEN <concrete state> WHEN <action> THEN <observable outcome>

Example:

Projection rebuild

1. Rebuilding a single-stream projection builds into separate storage without disturbing the active read model.
   1.1. GIVEN no rebuild is running for `orders_summary` and `truncate` is `false` WHEN rebuild runs for stream `order-1` THEN new storage is populated with the rebuilt read model AND the previous read model remains untouched until cutover.

## Implementation Decisions

A list of implementation decisions and public API contracts that were made so a developer and planner can use them without guessing. Include:

- Public API contracts: types, functions, options, return types, message types, events, commands, and errors
- Concurrency and conflict behavior for any operation that writes or mutates shared state (for example optimistic concurrency, fencing, or idempotent overwrite)
- Data and storage contracts: tables, columns, indexes, keys, and migration boundaries (such as SQL vs. stored functions or batching rules)
- Modules and existing operations being extended or changed, and how existing invariants and backward/rolling-upgrade compatibility are preserved
- Technical clarifications, architectural decisions, and specific interactions from research and discussions

Include the agreed public API contracts (types, function signatures, message shapes, schemas, or key query patterns) and short usage snippets where they clarify how the API is called. Mention file paths only when they clarify context without swamping the text or overspecifying implementation layout. Do not prescribe internal implementation mechanisms that are neither public API nor persisted contracts, and do not include full implementation code.

Example contract format:

```ts
export type PublishOptions = {
  batchSize?: number; // default: 100
  expectedVersion?: bigint;
};

export type PublishResult =
  | { success: true; nextVersion: bigint }
  | { success: false; reason: 'CONFLICT' };
```

Usage:

```ts
const result = await publisher.publish(messages, { expectedVersion: 3n });
```

Storage contract: table `outbox_messages (id BIGINT PRIMARY KEY, payload JSONB NOT NULL, visible_at TIMESTAMPTZ)` with index `(visible_at, id) WHERE visible_at IS NOT NULL`.

## Testing Decisions

A list of testing decisions that were made. Include:

- A description of what makes a good test (only test external behavior, not implementation details)
- Which modules will be tested
- Prior art for the tests (i.e. similar types of tests in the codebase)

## Out of Scope

A description of the things that are out of scope for this spec.

## Further Notes

Any further notes about the feature.

</spec-template>
