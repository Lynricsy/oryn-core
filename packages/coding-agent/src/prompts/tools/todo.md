`todo` NEVER takes a turn of its own: emit it in the same response as your next real tool call (parallel tool calls), `init` beside the first read or action, `done`/`start` beside the next action or check. A response whose only call is `todo` wastes a full model round trip.
Params: `op` plus `list`, `items`, `task`, `phase`, and optional `title` (init only; no `tasks` field). Examples:
- `{"op":"init","list":[{"phase":"Investigate","items":["Read config","Reproduce bug"]},{"phase":"Fix","items":["Patch parser"]}]}`
- `{"op":"init","items":["Read config","Patch parser"]}`
- `{"op":"done","task":"Read config"}`
`task` is a task's verbatim text string (or array of them), NEVER a list index (1) or generated ID (task-1). Unique, stable task/phase names; lost text: view, NEVER guess.
`append` requires `items`; omitted `phase` uses the in-progress task's phase, else the first pending task's phase, else the last phase, else a new `Tasks` phase. Supply `phase` to target another phase; an empty name is invalid.
Before work, init for 3+ steps, requested task sets, or new instructions. MUST list EVERY user item separately (phased/numbered/bulleted/N); NEVER omit or remember leftovers.
`title` renames the whole session in the user's history. Omit by default, even on a new plan. Set ONLY when the user clearly switches to an independent subject. Name the feature or problem they'll look for later, not the latest request or step. Use 3-6 words in the user's language, no quotes or trailing punctuation.
Example: after optimizing startup, omit `title` for follow-ups on that work (tests, opening a PR, resolving conflicts, fixing or waiting for CI, merging, releasing). Rename only for a new subject, e.g. implementing dark mode.
After successful mutation: no active means earliest pending starts (phase order); multiple active means only earliest stays. Done out of order may rewind pointer but NEVER reopen completed. Mark done immediately; follow phase order.
