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

## Record an action

Choose the command that matches what physically happened:

- `move` relocates a whole container and its contents.
- `transfer` moves a positive quantity of one lot between distinct containers.
- `consume` records material used up from one container.

Pass one JSON object on stdin to `node cli.ts execute <database-path>`. Use the actor for the recorded action and the optional step-run ID when known. Quantities are whole numbers in the material's stock unit. Use a unique event ID for each physical action. A reused ID is rejected with `DUPLICATE_EVENT_ID`, even when the payload is identical, so choose a fresh ID after any failure.

On success, read the event ID from stdout. On failure, read the JSON error from stderr and check the exit code. For `INSUFFICIENT_STOCK`, report the source balance, requested quantity and unit. For `DUPLICATE_EVENT_ID`, the event already exists; pick a fresh ID. Unknown lot, container and step-run references fail with `UNKNOWN_LOT`, `UNKNOWN_CONTAINER` and `UNKNOWN_STEP`; a move to the container's current parent fails with `ALREADY_AT_DESTINATION`; and `init` on an initialized database fails with `ALREADY_INITIALIZED`.

## Change the project

Command validation lives in `schemas.ts` and `commands.ts`, write operations in `operations.ts`, and stock and location reports in `reports.ts`; `inventory.ts` composes them into `InventoryService`. Database relationships live in `prisma/schema.prisma`. Run `npm test` and `node cli.ts demo` after changing inventory behavior.
