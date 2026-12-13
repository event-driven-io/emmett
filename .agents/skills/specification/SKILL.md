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

Store `spec.md` inside `specs/<feature>/` (reuse the subfolder holding `qa.md` if it already exists, or create `specs/<feature>/` if it does not — always under `specs/`, never under `brainstorms/` or `plans/`).

<spec-template>

# <feature>

Revision: <n>

## Problem Statement

The problem that the user is facing, from the user's perspective and the goal.

## Solution

The solution to the problem, from the user's perspective. Use simple, direct explanation without oversimplifying, following gradual explanation. Avoid strawman arguments — explain, do not advocate. Explain the architecture, storage model, and key performance and reliability rules clearly, including why key choices exist, before `## Acceptance criteria` builds on them. Acceptance criteria verify the design; they do not replace the explanation. Add diagrams where helpful without making the section verbose. Ensure that both human and agent know what is to be done and how.

## Acceptance criteria

A LONG, numbered list of scenarios focused on the usage and user (system can also be a user) for the discussed feature. Break down writing a scenario (or test) into three sections:

- The given part describes the state of the world before you begin the behavior you're specifying in this scenario. You can think of it as the pre-conditions to the test.
- The when section is that behavior that you're specifying.
- Finally the then section describes the changes you expect due to the specified behavior.

<feature>
1. <actor> <action> <condition>, so that <benefit>
  1.1 Given <example>

Example:

Projection rebuild

1. User requests single stream projection rebuild, so they can get read model with new logic and data.
   1.1. GIVEN no other rebuild for this projection is running AND rebuild doesn't truncate the storage WHEN rebuild is started through consumer THEN new storage for read model is created AND old model is untouched after consumer processed all existing events

This list of user stories should be extremely extensive and cover all aspects of the feature.

## Implementation Decisions

A list of implementation decisions and public API contracts that were made so a developer and planner can use them without guessing. Include:

- Public API contracts: types, functions, options, return types, message types, events, commands, and errors
- Data and storage contracts: tables, columns, indexes, keys, and migration boundaries (such as SQL vs. stored functions or batching rules)
- Modules and existing operations being extended or changed, and how existing invariants and backward/rolling-upgrade compatibility are preserved
- Technical clarifications, architectural decisions, and specific interactions from research and discussions

Do NOT include `src/` file paths or full working demos, as they go stale quickly. Inline compact contract snippets (type shapes, table/index DDL, state machines, non-trivial query or batching templates) whenever prose alone would leave an implementer guessing. Trim snippets to the decision-rich parts only.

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
