declare module 'sql.js' {
  export interface SqlJsStatement {
    bind(values?: unknown[]): void;
    step(): boolean;
    getAsObject(): Record<string, unknown>;
    free(): void;
  }
  export interface SqlJsDatabase {
    exec(sql: string): unknown[];
    run(sql: string, params?: unknown[]): void;
    prepare(sql: string): SqlJsStatement;
    getRowsModified(): number;
    close(): void;
  }
  export interface SqlJsStatic {
    Database: new () => SqlJsDatabase;
  }
  export default function initSqlJs(config?: {
    wasmBinary?: Uint8Array | ArrayBuffer;
    locateFile?: (filename: string) => string;
  }): Promise<SqlJsStatic>;
}
