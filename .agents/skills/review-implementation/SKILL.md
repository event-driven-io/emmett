---
name: review-implementation
description: Review the code written for one plan step along two axes, Step (does it do what the step and the spec say?) and Standards (does it follow AGENTS.md and the local conventions?), in parallel fresh-context subagents, and save the findings as a review file. Use after a plan step is implemented and before it is marked done.
---

Two-axis review of the uncommitted changes in the working tree, for one step of `plan.md`:

- **Step**: does the change do what the step and the spec say, and only that?
- **Standards**: does the change follow `AGENTS.md` and the local conventions?

Neither subagent edits files. Running this skill is the approval to start both subagents, so do not ask again and do not review both axes yourself.

## Process

### 1. Check the inputs

Confirm that `plan.md` has the step, that `spec.md` is in the same folder, and that `git diff` is not empty. Stop here if not. Find the earlier review files for this step in the `reviews/` subfolder.

### 2. Start both subagents in parallel

Start each with a fresh context. Give it the file paths, the step number, the diff command, the earlier review files for this step, the shared rules and its brief.

**Shared rules**:

- On a first review, go through every changed file and every test the step lists, and apply every check to each.
- On a re-review, first check each earlier finding against the diff, then review what changed since and what it affects.
- Report a finding only when you can name its consequence: a wrong behaviour, a missed case, a design flaw, or a rule broken.
- Skip cosmetic formatting that the linter enforces, and skip anything resolved in an earlier review.
- For each finding, give a title, the quotes, the consequence, and where it belongs. If there are none, write `No findings`. End with a `Checked:` line listing what you went through.

**Step brief** — report (quoting the diff and the step or spec):

- tests the step lists that are missing or check less than the step says;
- tests that would pass without the change and do not guard behaviour the change could break;
- new `if`, `else`, or error paths that no test runs;
- every new or changed public function parameter, option, type, or export compared against the spec's agreed public API contracts (flag undocumented internal flags or options bolted onto public factories);
- decisions on behaviour, public API, stored data, or the work an operation does that the step and the spec leave open;
- work added each time an existing operation runs (such as an extra database query) that the spec does not allow;
- changes the step does not ask for.

**Standards brief** — report (citing the rule or quoting existing code; skip what the linter and type checker already enforce):

- every place the diff breaks a rule in `AGENTS.md`;
- every place it differs from local conventions and sibling tests in structure, error handling, or test design (monolithic multi-behavior tests, duplicated setups splitting tightly related assertions, invoking operations under test inside assertion calls instead of separating Given/When/Then, chaining parameter variants in one test instead of parameterized cases, unnecessary new test files when an existing suite fits, fake timers on I/O tests, unnecessary real timeouts, or mocks/spies);
- bolted-on solutions that do not fit the existing design or layer boundaries, including parallel state or wrappers built around an existing abstraction instead of expressing the behavior through it;
- not reusing or extending existing concepts, helpers, or primitives when possible (flagging copied logic that belongs in a small extension to the existing module);
- useless abstractions, overengineering, and disproportionate net line growth in existing modules relative to the behavior added (check `git diff --stat` of non-test files as a whole, not only line-by-line);
- leftover variables, flags, catch blocks, error mappers, or helpers in the diff or surrounding touched code that the current implementation no longer needs;
- oversimplification that drops guarantees (such as concurrency checks or backward/rolling-upgrade compatibility across persisted formats, keys, migrations, and exports);
- monkey-patching of globals, prototypes, or third-party modules.

### 3. Save the review

Write both reports to `reviews/<timestamp>_step<n>_review.md`, with the timestamp as `YYYYMMDDTHHMMSS`, using the template below. Keep the two reports apart, without merging or reranking them. Tag each finding with where it belongs: `implementation` if the step and the spec are clear and the code does not follow them; `plan`, `spec` or `qa` if the code follows the step but the step is wrong, naming where the choice should have been made. Before tagging a finding `plan`, `spec` or `qa`, search `spec.md` and `qa.md` for the case. If either decides it, tag the finding `implementation` and quote that decision — unless the overengineering, parallel state, or awkwardness is caused by a requirement or internal mechanism prescribed in `spec.md` or `qa.md`, in which case tag the finding `spec` or `qa` (blocking the step) and explain the complexity cost so the user can simplify it instead of asking the implementer to pile on more workarounds.

### 4. Act on the findings

End with one line: `Review: clean` if there are no findings, `Review: blocked` if any finding belongs to `plan`, `spec` or `qa`, otherwise `Review: findingsLeft`.

- `implementation` findings: the implementer fixes them, then the implementer, or the caller if the implementer cannot, runs this review again once in a fresh subagent. Findings still left after that second review get `Resolution: open` and wait for the user at the end of the plan run.
- `plan`, `spec` or `qa` findings block the step: ask the user whether to go back to `plan`, `specification` or `brainstorm`, with the findings as notes.

<review-template>

# Review: step <n>

Reviewed: the working tree diff for step <n> of `plan.md` r<revision>. Earlier reviews of this step: <file names, or "None">.

## Step

Checked: <what the subagent went through>

### Step-<n>. <title>

Quote: <diff and step or spec quotes>
Consequence: <the wrong behaviour, missed case or broken rule>
Belongs to: implementation | plan | spec | qa
Resolution: <fixed | open | from the user: accepted: <reason> | rejected: <reason>>

## Standards

Checked: <what the subagent went through>

### Standards-<n>. <title>

Quote: <diff and rule or existing code>
Consequence: <the wrong behaviour, missed case or broken rule>
Belongs to: implementation | plan | spec | qa
Resolution: <fixed | open | from the user>

</review-template>

## Why two axes

Code can do exactly what the step asks and break the repo's rules, or follow every rule and do the wrong thing. Reporting them separately stops one from hiding the other.
