# Working with the inventory CLI

Run commands from this directory. Start with `node cli.ts describe` for the current read commands, write schemas and example payloads. See [README.md](README.md) for setup. Use the database path for the inventory the user is asking about. `node cli.ts demo` uses disposable example data.

## Answer an inventory question

For “How much of X can I use, and where is it?”, run:

```sh
node cli.ts stock lab.sqlite X
```

Read the total `usable` and `unit`, then list the usable amount and `locationPath` for each relevant position. Report `onHand` separately if it differs. Usability takes account of QC and lot expiry. Reservations belong to the external planner.

Stock takes a **material ID**. Each returned position has a **lot ID** identifying the batch and a **container ID** identifying the tube or well. Use those returned IDs for follow-up commands. If the user only knows a material name and the ID cannot be resolved from context, ask for the ID. The current CLI supports lookup by ID only.

For “Where is T2?”, run `node cli.ts location lab.sqlite T2`. Its path runs from the outermost location down to T2.

For “What step runs happened in experiment X8?”, run `node cli.ts runs lab.sqlite X8`. Each run lists its declared vessels and linked event IDs, and the report's `orderedSteps` lists the runs in dependency order.

## Record an action

Choose the command that matches what physically happened:

- `move` relocates a whole container and its contents.
- `transfer` moves a positive quantity of one lot between distinct containers.
- `consume` records material used up from one container.

Pass one JSON object on stdin to `node cli.ts execute <database-path>`. Use the actor for the recorded action. Quantities are whole numbers in the material's stock unit. Use a unique event ID for each physical action. A reused ID is rejected with `DUPLICATE_EVENT_ID`, even when the payload is identical, so after a timeout or lost response, inspect the original event ID before issuing another write. A new ID can record the same physical action twice.

Experiments follow a status-driven lifecycle: `{"kind":"experiment","id":"X9","name":"..."}` creates one as planned, `{"kind":"status","experiment":"X9","status":"running"}` starts it, and `{"kind":"run","id":"S9","experiment":"X9","name":"..."}` starts a step run once the experiment is running. A run may name `"dependsOn":["S8",...]` to require other runs of the same experiment; it fails with `DEPENDENCY_NOT_FINISHED` until every one of them is finished, so runs start in order and the graph stays acyclic. `{"kind":"status","experiment":"X9","status":"finished"}` (or `aborted`) closes every active run and releases its vessels; a finished experiment can be reopened as running, an aborted one cannot. Runs and declarations exist only while the experiment is running.

Actions are experiment-scoped through declarations, not per-action step IDs. Every vessel an action touches (transfer source and destination, consume source, moved container) must first be declared with `{"kind":"declare","container":"...","run":"..."}` or `{"kind":"declare","container":"...","experiment":"..."}` (the experiment's earliest active run claims it); the action then infers its step run from those declarations. Move destinations such as benches and instruments are locations and need no declaration. Finish a single run with `{"kind":"finish","run":"..."}`, or the whole experiment with a status change. A vessel may serve several runs of one experiment, but never two experiments at once.

On success, read the event ID from stdout. On failure, read the JSON error from stderr and check the exit code. For `INSUFFICIENT_STOCK`, report the source balance, requested quantity and unit. For `DUPLICATE_EVENT_ID`, the ID already exists. Check its run trace or event record to reconcile what was recorded. For `UNDECLARED_CONTAINER`, declare the vessel before acting on it. For `CONTAINER_IN_USE`, the vessel belongs to another experiment; finish that experiment first. For `CONTAINER_CONTEXT_CONFLICT`, the action spans vessels of different experiments; split it. For `EXPERIMENT_NOT_RUNNING`, `NO_ACTIVE_RUN` or `STATUS_CONFLICT`, check the experiment's status with the `runs` command. For `DEPENDENCY_NOT_FINISHED`, finish the runs listed in `dependsOn` before starting the dependent run. Unknown lot, container, step-run and experiment references fail with `UNKNOWN_LOT`, `UNKNOWN_CONTAINER`, `UNKNOWN_STEP` and `UNKNOWN_EXPERIMENT`; a run naming an unknown or foreign dependency also fails with `UNKNOWN_STEP`; a move to the container's current parent fails with `ALREADY_AT_DESTINATION`; and `init` on an initialized database fails with `ALREADY_INITIALIZED`.

## Change the project

Command validation lives in `schemas.ts` and `commands.ts`, write operations in `operations.ts`, stock and location reports in `reports.ts`, and experiment declarations in `experiments.ts`; `inventory.ts` composes them into `InventoryService`. The classes split by aggregate, not by read/write: `operations.ts` records stock actions, `reports.ts` answers inventory state questions (materials, lots, containers), and `experiments.ts` owns the experiment aggregate including its own queries — `getSteps` reports an experiment's runs, not `reports.ts`. Database relationships live in `prisma/schema.prisma`. Run `npm test` and `node cli.ts demo` after changing inventory behavior.
