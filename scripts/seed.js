#!/usr/bin/env node
// Создать/пересоздать файл БД с тестовыми данными и напечатать сводку.
import { readFileSync, unlinkSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb, seedDb } from '../src/db.js';
import { getSummary, getStock } from '../src/repo.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const file = process.env.EXPIM_DB ?? join(ROOT, 'data', 'expim.db');

mkdirSync(dirname(file), { recursive: true });
if (existsSync(file) && process.argv.includes('--fresh')) unlinkSync(file);

const db = openDb(file);
if (process.argv.includes('--fresh') || db.prepare('SELECT COUNT(*) AS n FROM sales').get().n === 0) {
  seedDb(db, JSON.parse(readFileSync(join(ROOT, 'data', 'seed.json'), 'utf8')));
}

const s = getSummary(db);
const stock = getStock(db);
console.log(`БД: ${file}`);
console.log(`Выручка ${s.revenue} ₽ | Себестоимость ${s.cogs} ₽ | Расходы ${s.expenses} ₽ | Прибыль ${s.profit} ₽ | Маржа ${s.margin_pct}%`);
console.log(`Остатки: ${stock.totals.qty} шт на ${stock.totals.value} ₽`);
db.close();
