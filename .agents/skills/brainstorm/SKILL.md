---
name: brainstorm
description: Develop an idea iteratively into a detailed specification by asking one question at a time. Use when the user wants to brainstorm or refine an idea before implementation.
---

# Brainstorm an idea

Turn the user's idea into a detailed specification that can be handed to a developer.

Create a `specs/<feature>/` subfolder for this Q&A if it does not exist.

Ask exactly one question at a time. Each question should build on the previous answers and resolve the most important remaining uncertainty.

Make every question self-contained so the user can answer it without re-reading earlier messages or review files:

- Explain **why** the question matters first — what real problem, tension, or consequence forces a choice.
- Introduce every term you use in context instead of dropping unexplained shorthand (such as "matched count vs requested count").
- Use a short, realistic code or runtime example when helpful; keep it straightforward and engineering-grounded, never cheesy or story-like.
- Ask about one focused topic per message — do not bundle unrelated sub-questions into one numbered list.
- Focus on real design choices and tradeoffs — do not over-scrutinize minor technical defaults when existing conventions already point to one clear answer.
- Stay on observable behavior and public or persisted contracts — do not design internal helper mechanisms during Q&A. When handling rare misuse would add disproportionate complexity, offer documenting it as unsupported as an explicit option.
- Never assume context from review IDs or internal labels (such as `Quality-6` or `Step 4`).

Example of a bad question (no context, no "why", unexplained terms):

> ### Q12. Partial-match metrics on `deleteBatch`
>
> When `deleteBatch([id1, id2])` returns `1`, what should metrics record?
>
> - **A — Matched count (`1`) on counters, requested count (`2`) on batch size.**
> - **B — Matched count (`1`) on both.**
> - **C — Requested count (`2`) on both.**

Example of a good question (explains why it matters, grounds in existing design, defines every term):

> Our telemetry conventions keep span batch-size attributes aligned with counter names for the same operation.
>
> When `deleteBatch([id1, id2])` runs `DELETE ... WHERE id = ANY($1) AND version = $2`, the database only deletes rows whose version still matches. If `id2` was updated concurrently, the DB deletes `1` row (`rowCount = 1`) instead of `2`.
>
> Why this matters: if the deletion counter records the `2` input IDs instead of the `1` row actually deleted, dashboards over-count deletions whenever conflicts happen. On the other hand, trace batch-size attributes typically describe how many items the caller attempted to delete.
>
> Which behavior do you want when `rowCount < ids.length`?
>
> - **A — Record `rowCount` (`1`) on both counters and span batch size** so every metric and trace reflects actual DB changes and both numbers stay identical.
> - **B — Record `rowCount` (`1`) on counters, and `ids.length` (`2`) on span batch size** so dashboards track actual deletions while traces show the attempted batch size.

Before asking the next question, append the previous question and its verbatim answer to `qa.md` stored in the subfolder created for this Q&A. Do not combine multiple questions into one message.

Continue until the goals, scope, behavior, constraints, edge cases, concurrency and conflict behavior for any state-mutating operations, and relevant technical decisions are clear. Then ask whether the user is ready for the specification to be written. Only after confirmation, call the Skill tool with `specification`.

When you are asked to do research or doublecheck, please do it through subagent with a fresh context and store all findings in the subfolder of this q&a named by the research topic. This subagent should continuously update progress.md in their research subfolder.
