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
node cli.ts move lab.sqlite E3 Sam T2 I2 S3
node cli.ts consume lab.sqlite E4 Sam L42 T2 5 S3
node cli.ts location lab.sqlite T2
node cli.ts stock lab.sqlite X
```

E2, E3 and E4 are caller-issued event IDs. Each action needs a fresh ID: reusing one, even with an identical payload, is rejected with `DUPLICATE_EVENT_ID`. S3 is the optional step run. Run `node cli.ts` to print the command syntax. Every command prints JSON; a trailing `--json` argument is accepted for compatibility and has no effect.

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

[InventoryService](inventory.ts) also exposes `consume`, `move`, and `location`. It validates write arguments and checks the source balance before posting a debit. The service composes [InventoryOperations](operations.ts) for writes and [InventoryReports](reports.ts) for queries, with the shared validation rules in [schemas.ts](schemas.ts). The CLI translates its inputs into calls to these methods. The [Prisma schema](prisma/schema.prisma) defines the typed models and relations. Database initialization installs the SQL views and constraints.

## Data model

- **Material, lot, supplier, receipt, certificate and QC decision** describe the item, the batch it came from, and its approval history.
- **Container** identifies a tube, well, plate, box or location. Placement and move events determine its parent. Following those parents gives the current path.
- **Experiment, step run, run dependency and run container** identify an actual attempt, its prerequisites and the vessels involved. A run can exist with zero inventory events.
- **Inventory event** records an action, its actor and time. An optional step run connects the action to an experiment. Its ID is caller-issued and unique per action.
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

[InventoryService](inventory.ts) implements transfers, consumption, moves, and current stock and location queries. [The seed](example.sql) supplies the receipt, incoming QC, vessels and experiment. [The schema](schema.sql) also describes workflows such as pooling, disposal and production that have no CLI command yet.

The service logs actions at the current UTC time and uses whole quantities in the material's stock unit. Use a smaller stock unit when finer precision is needed. A single SQLite write transaction serializes the ID, reference and balance checks with the event and its entries. The service rolls back a failed action in full.

The stock report computes usable quantity from the latest lot QC decision and lot expiry. Storage-condition exposure, downstream QC propagation, in-process holds, and reservations are outside this demo. Write commands record physical actions and check on-hand quantity. Direct SQL writes bypass service checks. The demo assumes stock is held in valid vessels and that initialized container placements reflect the physical lab.

## JSON interface for an agent

Run `node cli.ts describe` to discover the read commands and the Zod-generated JSON input schema and examples for writes. Run `node cli.ts demo` for a self-contained read-only demonstration. The report supports the answer “95 µL of X is usable: 70 in T1 on the bench and 25 in T2 inside I2.” Usability covers lot expiry and QC; reservations belong to planning.

For a database created with the init command above:

```sh
node cli.ts stock lab.sqlite X
node cli.ts location lab.sqlite T2
echo '{"kind":"transfer","id":"agent-transfer-1","actor":"Sam","lot":"L42","source":"T1","destination":"T2","quantity":10}' | node cli.ts execute lab.sqlite
```

Success writes one JSON result with the event ID to stdout. Reusing an event ID, even with an identical payload, fails with `DUPLICATE_EVENT_ID`. Failures write an error object to stderr and exit with status 1. For insufficient stock, the error includes the requested quantity, source balance, and unit. Unknown lot, container and step-run references fail with `UNKNOWN_LOT`, `UNKNOWN_CONTAINER` and `UNKNOWN_STEP`. Moving a container to its current parent fails with `ALREADY_AT_DESTINATION`, and running `init` on an initialized database fails with `ALREADY_INITIALIZED`.
