/**
 * Schema migrations: the SQL files in migrations/, applied in name order, each once and in a
 * transaction of its own. Applied names are kept in `schema_migrations`.
 *
 * Run against the direct (unpooled) connection, never the pooler: the advisory lock that keeps two
 * runs apart is session state, which PgBouncer's transaction pooling does not keep.
 */
import { readdir, readFile } from "node:fs/promises";

import type { Client } from "pg";

export const MIGRATIONS = new URL("../migrations/", import.meta.url);

/** Any constant will do, as long as every migrator uses the same one. */
const LOCK = 6_281_976;

/** Applies what is missing and returns the names it applied. A file that fails is rolled back, and so is nothing before it. */
export async function migrate(client: Client, dir: URL = MIGRATIONS): Promise<string[]> {
  await client.query("select pg_advisory_lock($1)", [LOCK]);
  try {
    await client.query("create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())");
    const done = new Set((await client.query<{ name: string }>("select name from schema_migrations")).rows.map((row) => row.name));
    const applied: string[] = [];
    for (const name of (await readdir(dir)).filter((file) => file.endsWith(".sql")).sort()) {
      if (done.has(name)) continue;
      const sql = await readFile(new URL(name, dir), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (name) values ($1)", [name]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
      applied.push(name);
    }
    return applied;
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK]);
  }
}
