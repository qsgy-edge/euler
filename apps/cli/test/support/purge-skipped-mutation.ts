import { DatabaseSync } from 'node:sqlite';

// Skip the write on the purge connection without changing the schema under test.
export function skipPurgeMutation(table: string, mutation: string) {
  const prepare = DatabaseSync.prototype.prepare;
  const prefix = mutation === 'DELETE' ? `DELETE FROM ${table} WHERE ` : `UPDATE ${table} SET `;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (sql.startsWith(prefix)) statement.run = () => ({ changes: 0, lastInsertRowid: 0 });
    return statement;
  };
  return () => { DatabaseSync.prototype.prepare = prepare; };
}
