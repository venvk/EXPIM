// ============================================================================
//  Проверка инвариантов финансовой модели на существующей базе.
//  Для CI и для мониторинга: код возврата 1, если модель некорректна.
//  Запуск: npm run check   (или node scripts/invariants.js)
// ============================================================================

import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { checkInvariants } from '../src/invariants.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const file = process.env.EXPIM_DB ?? join(ROOT, 'data', 'expim.db');

const db = openDb(file);
const result = checkInvariants(db);

for (const c of result.checks) {
  console.log(`${c.ok ? '  OK  ' : ' FAIL '} ${c.name.padEnd(22)} ${c.detail}`);
}
db.close();

if (!result.ok) {
  console.error('\nИнварианты финансовой модели нарушены.');
  process.exit(1);
}
console.log('\nВсе инварианты выполнены.');
