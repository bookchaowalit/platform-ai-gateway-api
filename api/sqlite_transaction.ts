/** Serialize an admission check and its related SQLite writes. */
export function withImmediateTransaction<T>(db: { exec(sql: string): void }, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = operation();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
