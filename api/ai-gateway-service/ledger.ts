import { chmodSync, linkSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertTelemetrySchema, loadTelemetryMigration, openTelemetryStore, reconcileTextReservation } from './store.js';

export class LedgerCommandError extends Error {}

const SQLITE_SUFFIXES = ['', '-wal', '-shm', '-journal'];

function assertFreshDestination(destination: string): void {
  if (SQLITE_SUFFIXES.some((suffix) => lstatSync(destination + suffix, { throwIfNoEntry: false }))) {
    throw new LedgerCommandError('Ledger destination or SQLite sidecar already exists');
  }
}

function publishLedger(destination: string, build: (path: string) => void) {
  assertFreshDestination(destination);
  const staging = mkdtempSync(join(dirname(destination), '.ledger-stage-'));
  const file = join(staging, 'ledger.sqlite');
  try {
    build(file);
    const candidate = new DatabaseSync(file, { readOnly: true });
    try {
      assertTelemetrySchema(candidate);
      if (candidate.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') {
        throw new LedgerCommandError('Ledger integrity check failed');
      }
    } finally {
      candidate.close();
    }
    chmodSync(file, 0o600);
    assertFreshDestination(destination);
    // Link from the same filesystem to publish the complete file without replacing anything.
    linkSync(file, destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function copyLedger(source: string, destination: string) {
  publishLedger(destination, (path) => {
    const original = new DatabaseSync(source, { readOnly: true });
    try {
      original.exec('PRAGMA busy_timeout = 5000');
      assertTelemetrySchema(original);
      original.prepare('VACUUM main INTO ?').run(path);
    } finally {
      original.close();
    }
  });
}

export function runLedgerCommand(args: string[], env: NodeJS.ProcessEnv): 'init' | 'backup' | 'restore' | 'reconcile-text' {
  const db = env.AI_GATEWAY_DB_PATH?.trim();
  if (!db || db === ':memory:') throw new LedgerCommandError('Set AI_GATEWAY_DB_PATH to a ledger file');
  const path = resolve(db);
  const [operation, operand, cost] = args;
  if (operation === 'init' && args.length === 1) {
    publishLedger(path, (staged) => openTelemetryStore(staged, loadTelemetryMigration(env)).close());
    return operation;
  }
  if (operation === 'reconcile-text') {
    const amount = Number(cost);
    if (args.length !== 3 || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(operand ?? '')
        || !/^\d+(?:\.\d+)?$/.test(cost ?? '') || !Number.isFinite(amount)) {
      throw new LedgerCommandError('Usage: ledger reconcile-text <reservation-id> <verified-cost-usd>');
    }
    const store = openTelemetryStore(path, loadTelemetryMigration(env), { requireExisting: true });
    try {
      if (!reconcileTextReservation(store.db, operand, amount)) {
        throw new LedgerCommandError('No outstanding text reservation matches that ID');
      }
      return operation;
    } finally {
      store.close();
    }
  }
  if (args.length !== 2 || !operand || operand === ':memory:' || (operation !== 'backup' && operation !== 'restore')) {
    throw new LedgerCommandError('Usage: ledger init | ledger backup <file> | ledger restore <file> | ledger reconcile-text <reservation-id> <verified-cost-usd>');
  }
  const snapshot = resolve(operand);
  if (operation === 'backup') copyLedger(path, snapshot);
  else copyLedger(snapshot, path);
  return operation;
}
