import type { SqliteConnection } from '../message-search/sqlite.js';

export function ensureDevinTurns(db: SqliteConnection) {
  if (db.get('PRAGMA user_version')?.user_version !== 9 || !db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_events'")) {
    throw new Error('Expected the Watch orchestrator database');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS watch_devin_turns_v1(
    owner TEXT NOT NULL, origin TEXT NOT NULL, version INTEGER NOT NULL CHECK(version > 0),
    batch TEXT UNIQUE, body TEXT NOT NULL, PRIMARY KEY(owner, origin))`);
}
