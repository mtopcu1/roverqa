// Writes src/store/row-types.gen.ts from the migrated schema (see src/store/row-schema.ts).
import { writeFileSync } from 'node:fs';
import { migrate, openDb } from '../db/migrate.js';
import { renderRowTypes } from '../store/row-schema.js';

const db = openDb(':memory:');
migrate(db);
const file = new URL('../store/row-types.gen.ts', import.meta.url);
writeFileSync(file, renderRowTypes(db));
console.log(`wrote ${file.pathname}`);
