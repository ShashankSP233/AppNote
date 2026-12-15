// Removes every approval note and everything raised on it, and keeps the rest.
//
//   npm run db:reset-notes            show what would be removed; changes nothing
//   npm run db:reset-notes -- --yes   remove it
//
// Removed: approval notes, quotations and their lines and files, comparisons,
// priced items, payment schedules, workflow and edit requests, the accounts
// review, Pay Notes with their lines, payments, approvals and closure, and the
// audit entries about notes.
// Kept: users and sessions, projects, vendors, requisitions, the copies synced
// from Reqflow and SiteERP, extraction learning, and audit entries that are
// not about a note (sign-ins, user changes).
//
// Only AppNote's own tables are touched. Anything that is not an ordinary
// table in this database's public schema (the Reqflow and SiteERP links are
// foreign tables) is refused. Every ID counter is then set just past the
// highest ID in use, so new notes start again at 1.

import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pool, close } from './db.js';

const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || './uploads');
const CONFIRMED = process.argv.includes('--yes');

/** Children before parents, so no foreign key is broken along the way. */
const STEPS = [
  ['pay_note_comment_history'],
  ['pay_note_edit_requests'],
  ['pay_note_payments'],
  ['closure_steps'],
  ['pay_note_steps'],
  ['pay_note_items'],
  ['quotation_files'],
  ['pay_notes'],
  ['workflow_comment_history'],
  ['workflow_steps'],
  ['note_edit_requests'],
  ['accounts_review'],
  ['comparison_values'],
  ['comparison_criteria'],
  ['vendor_reviews'],
  ['quotation_extraction_feedback'],
  ['note_items'],
  ['quotation_items'],
  ['quotations'],
  ['payment_milestones'],
  ['reqflow_outbox'],
  ['audit_log', 'note_id IS NOT NULL'],
  ['approval_notes'],
];

const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;

function safeTarget(connectionString) {
  try {
    const url = new URL(connectionString);
    return `${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}`;
  } catch {
    return '(configured database)';
  }
}

/** Ordinary tables in public, by name; anything else must not be touched. */
async function localTables(client) {
  const { rows } = await client.query(
    `SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])`,
    [STEPS.map(([table]) => table)],
  );
  return new Map(rows.map((row) => [row.relname, row.relkind]));
}

/** Every ID counter just past the highest ID in use (1 for an empty table). */
async function resyncCounters(client) {
  const { rows } = await client.query(
    `SELECT c.relname AS tbl, a.attname AS col,
            pg_get_serial_sequence(format('public.%I', c.relname), a.attname) AS seq
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.relkind = 'r'
        AND pg_get_serial_sequence(format('public.%I', c.relname), a.attname) IS NOT NULL`,
  );
  let fixed = 0;
  for (const row of rows) {
    await client.query(
      `SELECT setval($1, COALESCE((SELECT MAX(${ident(row.col)}) FROM public.${ident(row.tbl)}), 0) + 1, false)`,
      [row.seq],
    );
    fixed += 1;
  }
  return fixed;
}

async function main() {
  const client = await pool.connect();
  try {
    const { rows: [{ db }] } = await client.query('SELECT current_database() AS db');
    console.log(`Database: ${safeTarget(process.env.APPNOTE_DB_URL || '')} (${db})`);

    const kinds = await localTables(client);
    if (kinds.get('approval_notes') !== 'r') {
      throw new Error('This database has no approval_notes table of its own. Is APPNOTE_DB_URL pointing at the AppNote database?');
    }
    const foreign = [...kinds].filter(([, kind]) => kind !== 'r').map(([table]) => table);
    if (foreign.length) {
      throw new Error(`Refusing: these are not ordinary AppNote tables here: ${foreign.join(', ')}`);
    }

    const steps = STEPS.filter(([table]) => kinds.has(table));
    const counts = [];
    for (const [table, where] of steps) {
      const { rows: [{ n }] } = await client.query(
        `SELECT COUNT(*)::int AS n FROM public.${ident(table)}${where ? ` WHERE ${where}` : ''}`,
      );
      counts.push([table, n]);
    }
    const { rows: files } = await client.query('SELECT stored_name FROM public.quotation_files');

    console.log('\nTo be removed:');
    for (const [table, n] of counts) console.log(`  ${table.padEnd(30)} ${String(n).padStart(7)}`);
    console.log(`  ${'uploaded files'.padEnd(30)} ${String(files.length).padStart(7)}  (in ${UPLOAD_DIR})`);
    console.log('\nKept: users, sessions, projects, vendors, requisitions, Reqflow and SiteERP copies, extraction learning, other audit entries.');

    if (!CONFIRMED) {
      console.log('\nNothing was changed. Run again with --yes to remove the above:');
      console.log('  npm run db:reset-notes -- --yes');
      return;
    }

    await client.query('BEGIN');
    try {
      for (const [table, where] of steps) {
        await client.query(`DELETE FROM public.${ident(table)}${where ? ` WHERE ${where}` : ''}`);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(`Nothing was removed: ${error.message}`);
    }
    console.log('\nRemoved.');

    // Files only after the rows are gone for good, and only the ones they named.
    let deleted = 0; let missing = 0;
    for (const { stored_name: name } of files) {
      const target = path.resolve(UPLOAD_DIR, name);
      if (!target.startsWith(UPLOAD_DIR + path.sep)) continue;
      try { await fs.unlink(target); deleted += 1; } catch { missing += 1; }
    }
    console.log(`Uploaded files deleted: ${deleted}${missing ? ` (${missing} were already gone)` : ''}`);

    try {
      const fixed = await resyncCounters(client);
      console.log(`ID counters reset: ${fixed}. New notes start again at 1.`);
    } catch (error) {
      console.log(`\nThe notes are removed, but the ID counters could not be reset (${error.message}).`);
      console.log('The runtime login may not be allowed to. Run this once with the administrator URL:');
      console.log('  APPNOTE_DB_URL="<admin URL>" npm run db:reset-notes -- --yes');
    }
  } finally {
    client.release();
    await close();
  }
}

main().catch((error) => {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
});
