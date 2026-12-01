import { PrismaClient, type Prisma } from '@prisma/client';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export class InventoryError extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

// The demo and tests each own a disposable database.
export function openDatabase(path: string) {
  const temporary = path === ':memory:' ? mkdtempSync(join(tmpdir(), 'inventory-')) : undefined;
  const filename = temporary ? join(temporary, 'demo.sqlite') : resolve(path);
  const client = new PrismaClient({ datasourceUrl: pathToFileURL(filename).href });
  return {
    filename, client,
    async close() {
      await client.$disconnect();
      if (temporary) rmSync(temporary, { recursive: true });
    },
  };
}
export type Database = ReturnType<typeof openDatabase>;

// Install the exercise DDL, including its custom checks and read-only views.
export function initializeExample(db: Database) {
  const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8');
  const setup = new DatabaseSync(db.filename, { enableForeignKeyConstraints: true });
  try {
    const initialized = setup
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'container'")
      .get();
    if (initialized) throw new InventoryError('ALREADY_INITIALIZED', 'Database already initialized', { filename: db.filename });
    setup.exec(read('./schema.sql').replace(/COMMIT;\s*$/, '') + read('./example.sql') + '\nCOMMIT;');
  } finally { setup.close(); }
}

export function utcTimestamp() {
  // Existing SQLite databases use sortable UTC text with second precision.
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

export async function readLocations(db: Prisma.TransactionClient) {
  const rows = await db.containerLocation.findMany();
  return new Map(rows.map(row => [row.containerId, row.parentId]));
}

export function locationPath(parents: Map<string, string | null>, container: string) {
  if (!parents.has(container)) throw new Error('Unknown container');
  const path = new Set<string>();
  let current: string | null = container;
  while (current !== null) {
    if (path.has(current)) throw new Error('Container cycle');
    path.add(current);
    current = parents.get(current) ?? null;
  }
  return [...path].reverse();
}
