// File: __tests__/helpers/sqlJsExecutor.ts
// eslint-disable-next-line @typescript-eslint/no-var-requires
const initSqlJs = require('sql.js/dist/sql-asm.js');
import type { SqlBindValue, SqlExecutor } from '../../lib/db';

/**
 * Real SQLite engine running via sql.js (pure JS asm.js build) for deterministic
 * Jest tests on Node 24 without native C++ or WASM VM-realm issues.
 */
export async function createSqlJsExecutor(): Promise<{
  executor: SqlExecutor;
  close: () => void;
}> {
  const SQL = await initSqlJs();
  const db = new SQL.Database();

  const executor: SqlExecutor = {
    async execAsync(sql: string) {
      db.exec(sql);
    },
    async runAsync(sql: string, params: SqlBindValue[] = []) {
      db.run(sql, params);
      const changes = db.getRowsModified();
      return { changes };
    },
    async getFirstAsync<T>(sql: string, params: SqlBindValue[] = []) {
      const stmt = db.prepare(sql);
      try {
        stmt.bind(params);
        if (stmt.step()) {
          return stmt.getAsObject() as unknown as T;
        }
        return null;
      } finally {
        stmt.free();
      }
    },
    async getAllAsync<T>(sql: string, params: SqlBindValue[] = []) {
      const stmt = db.prepare(sql);
      const results: T[] = [];
      try {
        stmt.bind(params);
        while (stmt.step()) {
          results.push(stmt.getAsObject() as unknown as T);
        }
        return results;
      } finally {
        stmt.free();
      }
    },
  };

  return {
    executor,
    close: () => db.close(),
  };
}
