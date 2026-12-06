/**
 * Apply the migrations to the database in DATABASE_URL_UNPOOLED: `npm run migrate` locally, and the
 * deploy job in CI before the new code goes out. Migrations must therefore work with the code that
 * is still running: add first, remove in a later release.
 */
import pg from "pg";

import { verifyFull } from "../src/adapters/postgres.ts";
import { migrate } from "../src/migrate.ts";

const url = process.env["DATABASE_URL_UNPOOLED"];
if (!url) throw new Error("DATABASE_URL_UNPOOLED is not set: migrations run on the direct connection, not the pooler");

const client = new pg.Client({ connectionString: verifyFull(url) });
await client.connect();
try {
  const applied = await migrate(client);
  console.log(applied.length > 0 ? `applied: ${applied.join(", ")}` : "nothing to apply");
} finally {
  await client.end();
}
