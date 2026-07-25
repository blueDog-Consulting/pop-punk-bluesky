# migrations

`schema.sql` is all `CREATE TABLE IF NOT EXISTS`, so it builds a database from
scratch but is a no-op against a deployed one — it cannot add a column. These
files cover that gap, and `./scripts/cf.sh schema` applies both.

Rules, because the runner depends on them:

- **One `ALTER TABLE ... ADD COLUMN` per file.** SQLite has no
  `ADD COLUMN IF NOT EXISTS`, so re-applying is detected by its error instead:
  `cf.sh` reads `duplicate column name` as "already applied". One statement per
  file keeps that reading exact — a file with two statements could half-apply and
  then report itself as done.
- **Migrations run before `schema.sql`, not after.** `schema.sql` indexes the
  columns these files add, so applying it first fails with `no such column` on any
  existing database. On a fresh one the migrations fail with `no such table`
  instead, which the runner also treats as "nothing to do" — `schema.sql` is about
  to create the table with these columns already in it.
- **Keep every column nullable or defaulted.** Rows that predate the migration
  have to remain valid.

Also update `schema.sql` so a fresh database gets the same shape without replaying
history.
