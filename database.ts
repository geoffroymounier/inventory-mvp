import { Prisma, PrismaClient } from '@prisma/client';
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

// Latest placement parent per requested container, resolved through the moves_by_container index.
export async function readParents(db: Prisma.TransactionClient, containerIds: string[], now: string) {
  if (containerIds.length === 0) return new Map<string, string | null>();
  const rows = await db.$queryRaw<{ containerId: string; parentId: string | null }[]>`
    SELECT c.id AS "containerId",
      (SELECT e.to_parent_id FROM inventory_event e
        WHERE e.moved_container_id = c.id
          AND e.kind IN ('place','move')
          AND e.occurred_at <= ${now}
        ORDER BY e.occurred_at DESC, e.event_order DESC LIMIT 1) AS "parentId"
    FROM container c WHERE c.id IN (${Prisma.join(containerIds)})
  `;
  return new Map(rows.map(row => [row.containerId, row.parentId]));
}

// Parents for the requested containers and all their ancestors, one batched query per level.
export async function readAncestry(db: Prisma.TransactionClient, containerIds: string[], now: string) {
  const parents = new Map<string, string | null>();
  const pending = new Set(containerIds);
  while (pending.size > 0) {
    const batch = await readParents(db, [...pending], now);
    pending.clear();
    for (const [id, parent] of batch) {
      parents.set(id, parent);
      if (parent !== null && !parents.has(parent)) pending.add(parent);
    }
  }
  return parents;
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
