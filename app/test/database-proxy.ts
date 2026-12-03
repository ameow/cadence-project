import type { TestDb } from "./setup";

export function createTestDatabaseProxy(getDatabase: () => TestDb | undefined) {
  return new Proxy(
    {},
    {
      get(_target, key) {
        const db = getDatabase();
        if (!db) throw new Error("Test database not initialized");
        const value = Reflect.get(db, key);
        return typeof value === "function" ? value.bind(db) : value;
      },
    }
  );
}
