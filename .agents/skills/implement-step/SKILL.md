---
name: implement-step
description: Implement one step of a plan test-first and end with an outcome in a fixed format. Use when the user asks to implement a plan step, or when a plan loop runs a step.
---

# Implement one plan step

The input is the path to `plan.md` and the step number. `spec.md`, `todo.md` and `progress.md` are in the same folder.

You decide how the code is written. The spec decides behaviour, public API, stored data and the work each operation does. When the step and the spec leave one of those open, ask.

## Before you write code

1. Read `AGENTS.md`, the parts of the plan before the steps, and the step's prompt. If the step number does not exist in the plan, stop with `blocker`.
2. Read `progress.md`. If an earlier attempt at this step left notes, continue from them.
3. Read the existing operations and sibling test files in the area you are changing so you reuse existing concepts and match local conventions and test harnesses.
4. Check the step against the spec and the current code. Stop and ask instead of following the step when:
   - the step needs a decision that is not yours and that the step and the spec do not make;
   - the step adds work each time an existing operation runs, such as an extra database query, and the spec does not allow it;
   - the step prescribes a branch that no test in this step can reach;
   - the step prescribes a hack, monkey-patching, a bolted-on layer violation, or duplicating an existing operation in a way that drops its invariants;
   - implementing the step cleanly is not possible without fighting an existing abstraction, building parallel state around a primitive, duplicating an existing helper instead of extending it, or adding complexity out of proportion to the requirement;
   - the step breaks backward or rolling-upgrade compatibility without explicit approval in the spec;
   - the step contradicts the spec or the code.

   Use `planNeedsChange` when the plan or the spec must change, and `blocker` when something outside the step stops it. Put the question in the details.

## While you implement

- Work test-first: write the failing test, run it, see it fail for the expected reason, make it pass, then refactor.
- Reuse existing concepts, operations, and layer boundaries instead of duplicating write paths, copying helpers instead of extending them, or bolting parallel state and wrappers onto an existing abstraction. Stick to the spec's agreed public API contracts instead of adding undocumented internal flags or options to public factories to work around wiring across layers. Avoid monkey-patching, useless abstractions, overengineering, and oversimplification that drops guarantees (such as concurrency checks or backward/rolling-upgrade compatibility). If an agreed requirement forces disproportionate complexity while you implement, stop with `planNeedsChange` instead of piling on workarounds.
- Keep tests focused on one behavior or cohesive scenario with separate Given, When, and Then sections (do not invoke operations under test inside assertion calls). Split unrelated scenarios into separate tests without duplicating identical setups just to separate tightly related assertions, and use parameterized cases (`it.each`) for parameter variants. Prefer adding tests to existing test suites unless they are too long or unfitting, and follow `AGENTS.md` testing rules and sibling test style.
- Prefer deterministic test setups (injected clocks, signals/awaiters) over real timeouts or sleeps; use a short real timeout only when wall-clock scheduling itself cannot be avoided. Never use fake timers against real databases or external I/O, and do not use mocks, spies, or wrappers that assert internal calls instead of observable behavior.
- A step is a full red-green cycle. Tests are green when it ends.
- Continuously append brief milestone notes to `progress.md` under a heading for the step as you work (starting an area, test runs, fixes, starting/finishing review), not only at the end.
- Run the smallest relevant tests while you work, then the checks that `AGENTS.md` requires before a step is complete. Build and lint must never be broken.
- Do not commit, do not tick `todo.md`, and do not edit `plan.md` or `spec.md`.

## After you implement

1. Run the `review-implementation` skill in a subagent with a fresh context and act on its `Review:` line. You are the implementer that fixes `implementation` findings. On `blocked`, check each `plan`, `spec` or `qa` finding against `spec.md` and `qa.md`. Fix the findings they decide as `implementation` findings. Stop with `planNeedsChange` only for findings they leave open, and put those in the details. After fixing findings, you must run the review once more, in a fresh subagent, before you return. Report `clean` or `findingsLeft` only from that second review, and name both review files in the details. If you run as a subagent and cannot start another one, skip the review and report `Review: notRun`, so that the caller runs it. If you could run the first review but not the second, report `Review: notRun` too, and say that the findings were fixed but not re-reviewed.
2. Write to `progress.md`, under a heading for the step: a short summary on success, or on failure a longer write-up with what you tried, what failed, what is left and what decision is needed.
3. Return the outcome.

## Outcome

End with the outcome in this format:

```text
Outcome: done | doneWithDeviation | notDone | blocker | planNeedsChange
Review: clean | findingsLeft | blocked | notRun
Summary: <one or two sentences>
Diff: <short git diff --stat summary of non-test files>
Details: <required for every outcome except done>
Checks: <each command you ran and whether it passed>
```

- `done`: the step is finished as written.
- `doneWithDeviation`: finished, with an implementation-level deviation from the prompt, described in the details.
- `notDone`: not finished, for example because of a failing test you could not fix.
- `blocker`: something outside the step stops it, for example a missing prerequisite.
- `planNeedsChange`: the step can only be done by changing the plan, the spec or the Q&A.
