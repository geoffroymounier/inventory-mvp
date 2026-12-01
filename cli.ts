import { readFileSync } from 'node:fs';
import { ZodError } from 'zod';
import { commandSchema, describeCommands } from './commands.ts';
import { InventoryError, InventoryService, initializeExample, openDatabase } from './inventory.ts';

const argv = process.argv.slice(2);
// Accept the former output flag for existing callers.
if (argv.at(-1) === '--json') argv.pop();
const [cmd, ...args] = argv;
const printJson = (data: unknown) => console.log(JSON.stringify(data));
if ((!cmd || ['describe', '--help', '-h'].includes(cmd)) && args.length === 0) {
  printJson(describeCommands());
  process.exit(0);
}
const commands = new Map(Object.entries({
  describe: '', execute: 'DB', demo: '', init: 'DB', stock: 'DB MATERIAL', location: 'DB CONTAINER',
  runs: 'DB EXPERIMENT', transfer: 'DB OP ACTOR LOT FROM TO QTY', consume: 'DB OP ACTOR LOT FROM QTY',
  move: 'DB OP ACTOR CONTAINER DEST'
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
    const command = commandSchema.parse(JSON.parse(readFileSync(0, 'utf8')));
    switch (command.kind) {
      case 'transfer': {
        const { id, actor } = command;
        printJson(await service.transfer({
          id, actor, lotId: command.lot, sourceContainerId: command.source,
          destinationContainerId: command.destination, quantity: command.quantity,
        }));
        break;
      }
      case 'consume': {
        const { id, actor } = command;
        printJson(await service.consume({
          id, actor, lotId: command.lot, sourceContainerId: command.source, quantity: command.quantity,
        }));
        break;
      }
      case 'move': {
        const { id, actor } = command;
        printJson(await service.move({
          id, actor, containerId: command.container, destinationContainerId: command.destination,
        }));
        break;
      }
      case 'declare':
        printJson(await service.declare(command.run !== undefined
          ? { containerId: command.container, runId: command.run }
          : { containerId: command.container, experimentId: command.experiment! }));
        break;
      case 'finish':
        printJson(await service.finish({ runId: command.run }));
        break;
      case 'experiment':
        printJson(await service.createExperiment({ experimentId: command.id, name: command.name }));
        break;
      case 'run':
        printJson(await service.startRun({ runId: command.id, experimentId: command.experiment, name: command.name, dependsOn: command.dependsOn }));
        break;
      case 'status':
        printJson(await service.changeStatus({ experimentId: command.experiment, status: command.status }));
        break;
    }
  }
  if (cmd === 'demo') {
    await service.transfer({ id: 'E2', actor: 'Sam', lotId: 'L42', sourceContainerId: 'T1', destinationContainerId: 'T2', quantity: 30 });
    await service.move({ id: 'E3', actor: 'Sam', containerId: 'T2', destinationContainerId: 'I2' });
    await service.consume({ id: 'E4', actor: 'Sam', lotId: 'L42', sourceContainerId: 'T2', quantity: 5 });
    printJson(await service.stockReport('X'));
  }
  if (cmd === 'stock') {
    printJson(await service.stockReport(args[1]));
  }
  if (cmd === 'location') {
    const locationPath = await service.location(args[1]);
    printJson({ containerId: args[1], locationPath });
  }
  if (cmd === 'runs') {
    printJson(await service.getSteps(args[1]));
  }
  if (cmd === 'transfer') {
    const [, id, actor, lot, source, destination, quantity] = args;
    const result = await service.transfer({ id, actor, lotId: lot, sourceContainerId: source, destinationContainerId: destination, quantity: Number(quantity) });
    printJson(result);
  }
  if (cmd === 'consume') {
    const [, id, actor, lot, source, quantity] = args;
    const result = await service.consume({ id, actor, lotId: lot, sourceContainerId: source, quantity: Number(quantity) });
    printJson(result);
  }
  if (cmd === 'move') {
    const [, id, actor, container, destination] = args;
    const result = await service.move({ id, actor, containerId: container, destinationContainerId: destination });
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
