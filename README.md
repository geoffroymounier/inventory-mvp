# Adaptyv inventory MVP

A TypeScript command-line example for tracking material in the lab. A transfer changes two balances. Moving the tube changes its location. An experiment step links the actions a scientist performed.

## Run the demo

Use Node.js 24.3 or newer with npm. The project uses Zod for input validation and Prisma Client for SQLite queries and transactions. From this directory run:

```sh
npm ci
npx prisma generate
npm run demo
npm test
```

The demo starts with 100 µL of lot L42 in tube T1 on a bench. Sam transfers 30 µL to T2, moves T2 into instrument I2 and consumes 5 µL during experiment X8. The output shows 70 µL on the bench and 25 µL in the instrument. Each demo run uses a temporary SQLite file that is removed on exit.

## Try the same actions in a persistent database

Choose a new database filename for initialization. These commands can be run one at a time to inspect intermediate results.

```sh
node cli.ts init lab.sqlite
node cli.ts stock lab.sqlite X
node cli.ts transfer lab.sqlite E2 Sam L42 T1 T2 30
node cli.ts move lab.sqlite E3 Sam T2 I2
node cli.ts consume lab.sqlite E4 Sam L42 T2 5
node cli.ts location lab.sqlite T2
node cli.ts stock lab.sqlite X
node cli.ts runs lab.sqlite X8
```

E2, E3 and E4 are caller-issued event IDs. Each action needs a fresh ID: reusing one, even with an identical payload, is rejected with `DUPLICATE_EVENT_ID`. Run `node cli.ts --help` for JSON command discovery. If a response is lost, reconcile the original event ID before using another ID for the same physical action. Every command prints JSON; a trailing `--json` argument is accepted for compatibility and has no effect.

| Physical action | Command | What changes |
|---|---|---|
| Carry tube T2 to instrument I2 | `move` | T2 has a new parent. Its contents travel with it. |
| Pipette 30 µL from T1 into T2 | `transfer` | T1 loses 30 µL and T2 gains 30 µL of the same lot. |
| Use up 5 µL from T2 | `consume` | T2 loses 5 µL. |

Actions are experiment-scoped through a status-driven lifecycle. An experiment is created as `planned`, changed to `running` with a status command, and closed as `finished` or `aborted`. Runs start and vessels are declared only while the experiment is running; a run may name `dependsOn` runs of the same experiment and cannot start until every one of them is finished, so runs start in order and the dependency graph stays acyclic. Declaring a vessel names either a step run or just the experiment, whose earliest active run claims it. Every vessel an action touches (transfer source and destination, consume source, moved container) must be declared for an active step run; a move destination such as a bench or instrument is a location and needs no declaration. An undeclared vessel fails with `UNDECLARED_CONTAINER`. A vessel may serve any number of runs of one experiment, but a `declare` for another experiment's run fails with `CONTAINER_IN_USE`. Finishing or aborting an experiment closes all of its active runs and releases its vessels; a finished experiment can be reopened as running, an aborted one is final. The seed declares T1 and T2 as vessels of step run S3 in the already-running experiment X8.

## Use the inventory service from TypeScript

Open an initialized database and call the inventory methods directly.

```ts
import { InventoryService, openDatabase } from './inventory.ts';

const db = openDatabase('lab.sqlite');
const inventory = new InventoryService(db);

try {
  await inventory.transfer({
    id: 'E2',
    actor: 'Sam',
    lotId: 'L42',
    sourceContainerId: 'T1',
    destinationContainerId: 'T2',
    quantity: 30,
  });

  console.log(await inventory.stockReport('X'));
} finally {
  await db.close();
}
```

[InventoryService](inventory.ts) also exposes `consume`, `move`, `declare`, `finish` and `location`. It validates write arguments and checks the source balance before posting a debit. The service composes [InventoryOperations](operations.ts) for writes, [InventoryReports](reports.ts) for queries and [Experiments](experiments.ts) for declarations, with the shared validation rules in [schemas.ts](schemas.ts). The CLI translates its inputs into calls to these methods. The [Prisma schema](prisma/schema.prisma) defines the typed models and relations. Database initialization installs the SQL views and constraints.

## Data model

- **Material, lot and QC decision** describe the item, the batch it came from, and its approval history.
- **Container** identifies a tube, well, plate, box or location. Placement and move events determine its parent. Following those parents gives the current path.
- **Experiment, step run, run dependency and run container** identify an actual attempt, its prerequisites and the vessels it declares. A run can exist with zero inventory events, and parallel runs of one experiment may share a vessel.
- **Inventory event** records an action, its actor and time. Its step run is inferred from the declarations of the vessels the action touches; the run of the primary vessel (transfer destination, consume source, moved container) is attached.
- **Stock entry** records a signed quantity for one lot in one container. A transfer writes two entries. A container move writes zero. Grouping entries by lot and container gives on-hand balances.

For example, to trace consumption of L42 to an experiment in the demo database:

```ts
const usage = await db.client.stockEntry.findMany({
  where: { lotId: 'L42', event: { kind: 'consume' } },
  select: {
    eventId: true, containerId: true, delta: true,
    event: { select: { step: { select: { id: true, experimentId: true } } } },
  },
});
```

This returns E4, experiment X8, step S3, tube T2 and 5 µL.

## Scope and assumptions

[InventoryService](inventory.ts) implements transfers, consumption, moves, and current stock and location queries. [The seed](example.sql) supplies an opening stock balance, lot QC, vessels and an experiment. Supplier receipts, certificates, disposal, and production of new lots are deferred. Finishing a run records its end time. A transfer preserves lot identity; a reaction yielding a new material would require a separate production workflow.

The service logs actions at the current UTC time and uses whole quantities in the material's stock unit. Use a smaller stock unit when finer precision is needed. A single SQLite write transaction serializes the ID, reference and balance checks with the event and its entries. The service rolls back a failed action in full.

The stock report computes usable quantity from the latest lot QC decision and lot expiry. Storage-condition exposure, downstream QC propagation, in-process holds, and reservations are outside this demo. Write commands record physical actions on declared vessels and check on-hand quantity. Direct SQL writes bypass service checks. The demo assumes stock is held in valid vessels and that initialized container placements reflect the physical lab.

## JSON interface for an agent

Run `node cli.ts describe` to discover the read commands and the Zod-generated JSON input schema and examples for writes. Run `node cli.ts demo` for a self-contained read-only demonstration. The report supports the answer “95 µL of X is usable: 70 in T1 on the bench and 25 in T2 inside I2.” Usability covers lot expiry and QC; reservations belong to planning.

On the seeded database, finish S3 to release its vessels before assigning them to a new experiment:

```sh
node cli.ts stock lab.sqlite X
node cli.ts location lab.sqlite T2
node cli.ts runs lab.sqlite X8
echo '{"kind":"finish","run":"S3"}' | node cli.ts execute lab.sqlite
echo '{"kind":"experiment","id":"X9","name":"Follow-up assay"}' | node cli.ts execute lab.sqlite
echo '{"kind":"status","experiment":"X9","status":"running"}' | node cli.ts execute lab.sqlite
echo '{"kind":"run","id":"S9","experiment":"X9","name":"Assay"}' | node cli.ts execute lab.sqlite
echo '{"kind":"declare","container":"T1","run":"S9"}' | node cli.ts execute lab.sqlite
echo '{"kind":"declare","container":"T2","experiment":"X9"}' | node cli.ts execute lab.sqlite
echo '{"kind":"transfer","id":"agent-transfer-1","actor":"Sam","lot":"L42","source":"T1","destination":"T2","quantity":10}' | node cli.ts execute lab.sqlite
echo '{"kind":"status","experiment":"X9","status":"finished"}' | node cli.ts execute lab.sqlite
```

Success writes one JSON result to stdout. Reusing an event ID, even with an identical payload, fails with `DUPLICATE_EVENT_ID`, and likewise experiment and run IDs fail with `DUPLICATE_EXPERIMENT_ID` and `DUPLICATE_RUN_ID`. Failures write an error object to stderr and exit with status 1. For insufficient stock, the error includes the requested quantity, source balance, and unit. Unknown lot, container, step-run and experiment references fail with `UNKNOWN_LOT`, `UNKNOWN_CONTAINER`, `UNKNOWN_STEP` and `UNKNOWN_EXPERIMENT`; an action on an undeclared vessel fails with `UNDECLARED_CONTAINER`, and one spanning vessels of different experiments with `CONTAINER_CONTEXT_CONFLICT`. Status violations fail with `EXPERIMENT_NOT_RUNNING`, `NO_ACTIVE_RUN` or `STATUS_CONFLICT`. Starting a run whose `dependsOn` runs are not all finished fails with `DEPENDENCY_NOT_FINISHED`, and naming an unknown or foreign dependency fails with `UNKNOWN_STEP`. Declaring a vessel for another experiment while it is in use fails with `CONTAINER_IN_USE`, declaring for a finished run with `RUN_FINISHED`, moving a container to its current parent with `ALREADY_AT_DESTINATION`, and running `init` on an initialized database with `ALREADY_INITIALIZED`.
