const fs = require('node:fs');
const path = require('node:path');

// Keep CI's upgrade replay tied to the application's explicit startup registry.
// The registry moved from the provider into the ledger-backed runner so the
// provider stays small; read whichever file owns it, preserving file order.
// `01_schema.sql` is the base schema: CI applies it before this list, so the
// BASE_SCHEMA constant that names it must not appear here as an incremental step.
const BASE_SCHEMA = '01_schema.sql';
const registryFiles = [
  '../../server/common/platform/migration-runner.ts',
  '../../server/common/platform/database.provider.ts',
];
const migrations = registryFiles
  .flatMap((relative) => {
    const file = path.resolve(__dirname, relative);
    if (!fs.existsSync(file)) return [];
    return [
      ...fs.readFileSync(file, 'utf8').matchAll(/'(\d\d_[^']+\.sql)'/gu),
    ].map((match) => match[1]);
  })
  .filter(
    (name, index, all) => name !== BASE_SCHEMA && all.indexOf(name) === index,
  );
if (!migrations.length)
  throw new Error('Startup migration registry could not be read.');
for (const migration of migrations) {
  if (!fs.existsSync(path.join(__dirname, migration)))
    throw new Error(`Missing startup migration: ${migration}`);
  process.stdout.write(migration + '\n');
}
