import { readFileSync } from 'node:fs';
import { ZodError } from 'zod';
import { describeCommands } from './commands.ts';
import { InventoryError, InventoryService, initializeExample, openDatabase } from './inventory.ts';

const argv = process.argv.slice(2);
// Accept the former output flag for existing callers.
if (argv.at(-1) === '--json') argv.pop();
const [cmd, ...args] = argv;
const printJson = (data: unknown) => console.log(JSON.stringify(data));
if (cmd === 'describe' && args.length === 0) {
  printJson(describeCommands());
  process.exit(0);
}
const commands = new Map(Object.entries({
  describe: '', execute: 'DB', demo: '', init: 'DB', stock: 'DB MATERIAL', location: 'DB CONTAINER',
  transfer: 'DB OP ACTOR LOT FROM TO QTY [STEP]', consume: 'DB OP ACTOR LOT FROM QTY [STEP]',
  move: 'DB OP ACTOR CONTAINER DEST [STEP]'
}));
const spec = commands.get(cmd);
const fields = spec ? spec.split(' ') : [];
const required = fields.filter(field => !field.startsWith('[')).length;
if (spec === undefined || args.length < required || args.length > fields.length) {
  console.error(JSON.stringify({ error: { code: 'INVALID_ARGUMENTS', message: 'Use describe for command schemas', usage: Object.fromEntries(commands) } }));
  process.exit(1);
}
const db = openDatabase(cmd === 'demo' ? ':memory:' : args[0]);
try {
  const service = new InventoryService(db);
  if (cmd === 'demo' || cmd === 'init') initializeExample(db);
  if (cmd === 'init') printJson({ initialized: true });
  if (cmd === 'execute') {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    printJson(await service.execute(input));
  }
  if (cmd === 'demo') {
    await service.transfer({ id: 'E2', actor: 'Sam' }, 'L42','T1','T2',30);
    await service.move({ id: 'E3', actor: 'Sam', step: 'S3' }, 'T2','I2');
    await service.consume({ id: 'E4', actor: 'Sam', step: 'S3' }, 'L42','T2',5);
    printJson(await service.stockReport('X'));
  }
  if (cmd === 'stock') {
    printJson(await service.stockReport(args[1]));
  }
  if (cmd === 'location') {
    const locationPath = await service.location(args[1]);
    printJson({ containerId: args[1], locationPath });
  }
  if (cmd === 'transfer') {
    const [, id, actor, lot, source, destination, quantity, step] = args;
    const result = await service.execute({ kind: 'transfer', id, actor, lot, source, destination, quantity: Number(quantity), step });
    printJson(result);
  }
  if (cmd === 'consume') {
    const [, id, actor, lot, source, quantity, step] = args;
    const result = await service.execute({ kind: 'consume', id, actor, lot, source, quantity: Number(quantity), step });
    printJson(result);
  }
  if (cmd === 'move') {
    const [, id, actor, container, destination, step] = args;
    const result = await service.execute({ kind: 'move', id, actor, container, destination, step });
    printJson(result);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof InventoryError ? error.code
    : error instanceof SyntaxError ? 'INVALID_JSON'
    : error instanceof ZodError ? 'INVALID_COMMAND'
    : 'INVENTORY_ERROR';
  const details = error instanceof InventoryError ? error.details : {};
  console.error(JSON.stringify({ error: { code, message, ...details } }));
  process.exitCode = 1;
} finally { await db.close(); }
