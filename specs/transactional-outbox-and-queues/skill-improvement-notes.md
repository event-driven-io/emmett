# Skill Improvement Notes (Spec & Plan Workflow)

Captured during the Transactional Outbox and Queues spec (r8), plan (r5), and Step 1–2 review work. Applied to `AGENTS.md` and `.agents/skills/` (kept task-agnostic in skills, repo conventions in `AGENTS.md`).

## Root Cause

`implement-step/SKILL.md` states: _"The spec decides behaviour, public API, stored data and the work each operation does. When the step and the spec leave one of those open, ask."_

The four upstream skills do not enforce that bar, so a high-level spec paired with a matching high-level plan can pass both reviews with zero findings while still leaving an implementer guessing.

## Specific Gaps to Fix

1. **`specification/SKILL.md`**
   - `## Solution` currently says _"Avoid unnessesary technical details"_. Change it so `## Solution` explains the architecture, storage model, and key performance and reliability rules (from research and discussions) clearly _before_ `## Acceptance criteria` builds on them. Acceptance criteria should verify the design, not replace the explanation.
   - `## Implementation Decisions` currently bans code snippets except from prototypes. Allow and require compact contract blocks where prose is ambiguous: public TypeScript API signatures (inputs, options, return types), full schema/index DDL per backend, a SQL vs. stored-function boundary table, and non-trivial SQL or batching templates. Keep the ban on `src/` file paths and full working demos.
   - Require explaining _why_ key choices exist (for example, why a single table is used instead of multiple tables, or why a query uses a specific lock/index pattern).

2. **`review-specification/SKILL.md`**
   - Extend the **Quality brief** to check:
     - Does `## Solution` explain how the design works and how it stays fast and safe before the acceptance criteria?
     - Are public API inputs and return types, every backend's tables/indexes, and SQL vs. stored-function boundaries explicit enough that `implement-step` will not have to guess?
     - Are agreed research and performance practices encoded in the design rather than only linked in `Further Notes`?

3. **`plan/SKILL.md`**
   - Extend the step template (`Context` or a dedicated `How to build` / `Contracts and invariants` section) so each step points to the exact spec contracts, schema changes, SQL vs. function rules, and performance invariants that the step must follow.
   - Clarify step slicing when a feature spans multiple backends so capability-based vertical steps are clearly allowed instead of conflicting with the "one area" / "never split a criteria group" rule.

4. **`review-plan/SKILL.md`**
   - Add an **`implement-step` readiness check** to the **Steps brief**: if a fresh implementer runs `implement-step` on this step right now using only `spec.md`, `plan.md`, and the codebase, would they have to guess any API shape, table/index definition, SQL/function choice, batching layout, or performance rule? If yes, report a finding tagged `spec` or `plan`.

5. **`implement-step/SKILL.md` and `run-plan/SKILL.md`**
   - `implement-step` currently writes to `progress.md` only once at the end ("After you implement"). Update it so the implementer continuously updates `progress.md` under the step's heading as it moves through milestones (for example: starting a package/area, red-green test runs, fixes, and starting/finishing review), so the user can follow live progress during long steps and resume cleanly if interrupted.
   - `run-plan` should record step start, review rounds, check results, and step completion in `progress.md` (or verify the implementer does) so the file always reflects live run state.
