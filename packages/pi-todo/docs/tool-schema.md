# `todo` tool reference

Reference for the suite's `todo` tool, adapted from
[`@juicesharp/rpiv-todo`](https://www.npmjs.com/package/@juicesharp/rpiv-todo).

## Execution batches

`apply` changes an objective atomically. It accepts optional `goal`, `criteria`, `items`, `note`, and `supersede`. Each item accepts `id`, `subject`, `status`, `after`, `blocked`, `evidence`, and `links`. An item without an ID adds a task; one with an ID patches it. IDs are positive integers; additions receive IDs in order and may refer to existing or earlier additions. Do not mix batch and legacy fields.

```ts
todo({ action: "apply", goal: "Ship parser", criteria: ["Tests pass"], items: [{ subject: "Implement parser" }, { subject: "Run tests", after: [1] }] })
todo({ action: "apply", items: [{ id: 1, status: "completed", evidence: "Parser implemented" }] })
```

This example assumes a fresh list with next ID 1. Use returned IDs on existing lists. `after` replaces prerequisites (`[]` clears them); an empty `blocked` clears the reason and `links: []` detaches links. Criteria append uniquely, and notes retain the latest four unique entries. A deliberately dropped item uses `deleted` with evidence explaining the drop.

A goal with initial items starts a new objective when the current work is empty or finished. Replacing unfinished work requires `supersede` with a reason. Without a goal, a batch patches the current objective; the first batch can adopt open legacy tasks. IDs remain monotonic across objectives except after legacy `clear`.

Validation is all-or-nothing, including ID allocation. Duplicate patches, missing or deleted prerequisites, self-dependencies, cycles, unknown fields, nulls, blank labels and empty transactions are rejected. Readiness is checked against the final batch: blocked items or items waiting on unfinished prerequisites cannot start or complete. Blocking an active item returns it to pending. Completed work cannot be reopened; add a corrective item instead. Legacy writes to execution objectives also respect readiness.

Goal and subject are limited to 200 characters; note, blocker, evidence and each criterion to 400. A batch allows at most 12 criteria, 32 items and 8 links per item. Nonempty strings are trimmed.

Links use exact `bg:<id>`, `subagent:<id>`, or `pifi:<sessionId>` references. PiFi IDs are manually recorded from the existing dispatch workflow; no peer polling or PiFi core changes are needed. A worker returning is not acceptance: the parent reviews its work and records evidence. Known running or failed links cannot be completed until resolved or detached with an explanation. Missing runs are unknown, not successful. Links never launch work or automatically mark it done. Finishing the checklist does not establish that acceptance criteria passed.

Successful batches return a bounded receipt and snapshot; `list` gives the current execution view and `get` exposes dependencies, evidence and links. Rejected batches return an error without committing changes.

## Actions

| Action | Required params | What it does |
| --- | --- | --- |
| `apply` | A nonempty transaction | Adds or patches an objective and its items atomically. |
| `create` | `subject` | Adds a task in `pending`, assigns the next id. |
| `update` | `id` + at least one mutable field | Changes status, fields, or dependencies. |
| `list` | — | Returns all tasks, optionally filtered by `status`. |
| `get` | `id` | Returns one task with its `blockedBy` and reverse `blocks` edges. |
| `delete` | `id` | Tombstones the task (`status: "deleted"`); it is not removed. |
| `clear` | — | Drops every task and resets the id counter to `1`. |

## Legacy parameters

The following actions remain available for existing lists and integrations.

```ts
todo({
  action: "create" | "update" | "list" | "get" | "delete" | "clear",

  // create-only
  subject?: string,                   // required for create
  blockedBy?: number[],               // initial dependency ids

  // create + update
  description?: string,               // long-form detail
  activeForm?: string,                // present-continuous label shown while in_progress
  owner?: string,                     // agent/owner assigned to this task
  metadata?: Record<string, unknown>, // on update, a null value deletes that key

  // update-only
  addBlockedBy?: number[],            // additive merge into blockedBy
  removeBlockedBy?: number[],         // additive removal from blockedBy

  // update / get / delete
  id?: number,

  // update (sets this task's status) or list (filters by status)
  status?: "pending" | "in_progress" | "completed" | "deleted",

  // list-only
  includeDeleted?: boolean,           // default false — hides tombstones
})
```

`update` merges `metadata` key by key into the existing record; passing `null`
for a key removes it, and emptying the record drops the field entirely.
`addBlockedBy` and `removeBlockedBy` are additive — do not resend the whole
array.

## Status transitions

| From | Allowed targets |
| --- | --- |
| `pending` | `in_progress`, `completed`, `deleted` |
| `in_progress` | `pending`, `completed`, `deleted` |
| `completed` | `deleted` |
| `deleted` | _(terminal)_ |

A transition to the current status is always accepted and reported as a no-op.
`delete` keeps the task as a tombstone so historic `blockedBy` references still
resolve; tombstones are hidden from `list` unless you pass `includeDeleted: true`.

## Dependencies

`blockedBy` holds the ids this task waits on. Validation runs before the state
is mutated, so a rejected call leaves the list untouched:

- a dependency id that does not exist is rejected;
- a dependency that is already tombstoned is rejected;
- blocking a task on itself is rejected;
- an `addBlockedBy` that would close a cycle in the graph is rejected.

`get` also reports the reverse edges as a `blocks:` line, derived from the other
tasks' `blockedBy` arrays.

## Return envelope

```ts
{
  content: [{ type: "text", text: string }], // human-readable summary of the op
  details: {                                 // full snapshot — replay reads this back
    action: TaskAction,
    params: Record<string, unknown>,
    tasks: Array<{
      id: number,
      subject: string,
      description?: string,
      activeForm?: string,
      status: "pending" | "in_progress" | "completed" | "deleted",
      blockedBy?: number[],
      owner?: string,
      metadata?: Record<string, unknown>,
    }>,
    nextId: number,
    error?: string,                          // present only on a rejected call
  }
}
```

`details` is the persistence format. Every successful call embeds the complete
post-mutation snapshot, and the session-lifecycle handlers rebuild state by
walking the branch and taking the last snapshot they find — which is why tasks
survive `/reload` and compaction without any disk writes.

## Content strings

| Situation | `content[0].text` |
| --- | --- |
| Created | `Created #3: Write the parser (pending)` |
| Updated with a status change | `Updated #3 (pending → in_progress)` |
| Updated without a status change | `Updated #3` |
| Update that changed nothing | `No change: #3 already matches the requested values (status: in_progress)` |
| Deleted | `Deleted #3: Write the parser` |
| Cleared | `Cleared 7 tasks` |
| `list` row | `[in_progress] #3 Write the parser (writing the parser) ⛓ #1,#2` |
| `list` with nothing to show | `No tasks` |
| Any rejection | `Error: <message>` |

The `No change` reply exists so a model that re-issues an identical update sees
that it was a no-op instead of a fresh `Updated #N`.

## Error messages

| Message | Cause |
| --- | --- |
| `subject required for create` | `create` without a non-blank `subject`. |
| `blockedBy: #N not found` | `create` naming an unknown dependency. |
| `blockedBy: #N is deleted` | `create` naming a tombstoned dependency. |
| `id required for update` / `get` / `delete` | `id` omitted. |
| `#N not found` | No task with that id. |
| `update requires at least one mutable field: subject, description, activeForm, status, owner, metadata, addBlockedBy, or removeBlockedBy` | `update` with only an `id`. |
| `illegal transition completed → in_progress` | Target status not reachable from the current one. |
| `cannot block #N on itself` | `addBlockedBy` includes the task's own id. |
| `addBlockedBy: #N not found` / `is deleted` | Unknown or tombstoned dependency. |
| `addBlockedBy would create a cycle in the blockedBy graph` | The edge would close a cycle. |
| `#N is already deleted` | `delete` on a tombstone. |

Errors are returned in-band: `content` carries `Error: …` and `details.error`
carries the bare message. Task state is unchanged.

## Prompt guidance

Built-in guidance favors todo only for work that is hard to retain, reuse of approved checklists, batched updates and review of returned work. It does not require a status call to start work or exactly one active item. Both guidance fields are overridable; see [configuration.md](./configuration.md#guidance).
