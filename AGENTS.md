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

Pass one JSON object on stdin to `node cli.ts execute <database-path>`. Use the actor for the recorded action and the optional step-run ID when known. Quantities are whole numbers in the material's stock unit. Use a unique operation ID for each physical action. For a retry of that same action, reuse the original ID and payload.

On success, read the event ID from stdout. A result with `replayed: true` means the original action was already recorded. On failure, read the JSON error from stderr and check the exit code. For `INSUFFICIENT_STOCK`, report the source balance, requested quantity and unit. For `OPERATION_CONFLICT`, check which action the original ID referred to before proceeding.

## Change the project

Command validation and discovery live in `commands.ts`, inventory operations in `inventory.ts`, and database relationships in `prisma/schema.prisma`. Run `npm test` and `node cli.ts demo` after changing inventory behavior.
