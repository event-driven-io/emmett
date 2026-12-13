---
name: plan
description: Turn a spec into a detailed plan. Use when the user wants to refine an idea before implementation.
disable-model-invocation: true
---

The spec is in the file called: $ARGUMENTS

1. Draft a step-by-step blueprint for building the provided specification. Then cut it into steps. Each step is one focused increment that one review can check and that can be merged and deployed on its own. Lower bound: after the step, all tests pass and product code uses everything it adds. Never split a behaviour into its function, its wiring and its tests, and do not add phases. Upper bound: a step changes one area (such as one store, one migration or one public API) or one cohesive capability slice across backends when that slice is independently testable and mergeable. If a step would grow larger, split it as long as each part still meets the lower bound.

2. Order the steps by value and risk: features and quick wins first, so each merged step is a safe improvement. Follow make the change easy, make the easy change: a step that only prepares the code is allowed when it can be merged and deployed on its own and the next step needs it.

3. From here you should have the foundation to provide a series of prompts for a code-generation LLM that will implement each step in a test-driven manner. Prioritize best practices, incremental progress, and early testing, ensuring no big jumps in complexity at any stage. Make sure that each prompt builds on the previous prompts, and ends with wiring things together. There should be no hanging or orphaned code that isn't integrated into a previous step.

4. Each prompt should be self contained, with the acceptance criteria from spec about features and scenarios. It should be actionable and don't require research or PoC.

5. Make sure and separate each prompt section. Use markdown. Each prompt should be tagged as text using code tags. The goal is to output prompts, but context, etc is important as well.

6. Each prompt copies the acceptance criteria it implements from the spec, with their numbers and without rewording.

7. Each criterion maps to observable behaviours and assertions the step must verify. List what scenarios and edge cases must be covered without forcing multi-part criteria into a single monolithic test (the implementer splits them into focused tests following `AGENTS.md`).

8. Each prompt also lists edge cases, error paths and branches that the criteria do not cover.

9. A prompt uses the public API contracts, schema definitions, and performance or compatibility invariants from `spec.md`, points to the existing code the step changes and to similar code and tests to follow, and prefers extending existing operations over creating parallel paths that risk dropping invariants. It does not decide anything the spec did not decide. If the step needs such a decision, ask the user.

10. Each step adds only behaviour that its own tests run. Place cross-cutting concerns (such as observability or hooks) in the step that adds the layer owning them rather than pushing them into a lower layer just to test them earlier. If code can only be tested once a later step exists, it goes into that later step. Each step lists the existing tests it breaks and how it updates them.

11. If you see that it'd be worth to do PoC before planning, double check with user and do it through subagent with a fresh context and store all findings in the subfolder of the spec named by the research topic. This subagent should continuously update progress.md in their research subfolder.

12. If you found something that was missed, store what you have in spec.md and ask if user would like to go back to q&a.

13. After finishing please review for consistency with spec. Ensure you didn't make anything up, and all features/scenarios/acceptance criteria are covered and other rules defined in spec. Check if you didn't provide hacks and that you follow the state of the art in repo and you didn't try to monkey patch without acceptance.

Store `plan.md` and `todo.md` in `specs/<feature>/` alongside `spec.md` (create `specs/<feature>/` if it does not exist). Use the templates below for both.

After each write or update of the plan, bump its revision. Check your edits against the briefs in `review-plan`, then run that skill before showing the plan to the user. When you add an answer to `qa.md`, name the plan revision that holds it, for example `## Q12 (plan r2)`.

<plan-template>

# Plan: <feature>

Revision: <n>. Built from spec r<n>.

Spec: `spec.md`. Q&A: `qa.md`.

## Terms

Each term the steps use, with its meaning from the spec.

---

## Step <n>. <title>

```text
Use the `implement-step` skill.

What to build
The behaviour this step makes work, from the user's perspective.

Context
The existing code this step changes or builds on, plus references to the exact contracts, schemas/indexes, and invariants in `spec.md` this step implements (reference `spec.md` rather than duplicating full contract definitions, for example: `Contracts from spec.md: PublishOptions, PublishResult, outbox_messages`).

Similar code
Existing code and tests that do something similar, to follow as the pattern.

Blocked by
The earlier steps this one needs, or "None".

Acceptance criteria
- <number> <criterion, copied from the spec>

Tests
- <criterion number>: <test name> - asserts <what>
- extra: <test name> - covers <edge case, error path or branch>
```

</plan-template>

<todo-template>

# Todo: <feature>

Plan: `plan.md`. Spec: `spec.md`.

## Steps

- [ ] <n>. <step title> (<criteria numbers>)

</todo-template>
