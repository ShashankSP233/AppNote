import { many, one, query, tx } from './db.js';

const TZ = 'Asia/Kolkata';

export async function applyLearnedConfidence(result) {
  if (!result?.ok) return result;
  const row = await one('SELECT confidence_adjustment FROM extraction_learning_weights WHERE extraction_source=$1', [result.source]);
  if (row) result.confidence = Math.max(0, Math.min(100, Number(result.confidence || 0) + row.confidence_adjustment));
  return result;
}

async function createReport(since = null) {
  const totals = await one(
    `SELECT count(*)::int AS confirmed,
            count(*) FILTER (WHERE cardinality(changed_fields)>0)::int AS corrected
       FROM quotation_extraction_feedback
      WHERE ($1::timestamptz IS NULL OR captured_at > $1)`, [since],
  );
  const byMethod = await many(
    `SELECT extraction_source AS source, extraction_method AS method, count(*)::int AS examples,
            count(*) FILTER (WHERE cardinality(changed_fields)>0)::int AS corrected
       FROM quotation_extraction_feedback
      WHERE ($1::timestamptz IS NULL OR captured_at > $1)
      GROUP BY extraction_source, extraction_method ORDER BY extraction_source, extraction_method`, [since],
  );
  const fieldEdits = await many(
    `SELECT q.extraction_source AS source, q.extraction_method AS method, field_name AS field,
            count(*)::int AS occurrences
       FROM quotation_extraction_feedback q, unnest(q.changed_fields) AS edits(field_name)
      WHERE ($1::timestamptz IS NULL OR q.captured_at > $1)
      GROUP BY q.extraction_source, q.extraction_method, field_name
      ORDER BY occurrences DESC, field_name`, [since],
  );
  const confidenceBands = await many(
    `SELECT extraction_source AS source, extraction_method AS method,
            CASE WHEN extraction_confidence IS NULL THEN 'unknown'
                 WHEN extraction_confidence < 50 THEN 'under 50'
                 WHEN extraction_confidence < 70 THEN '50 to 69'
                 ELSE '70 and above' END AS confidence_band,
            count(*)::int AS examples,
            count(*) FILTER (WHERE cardinality(changed_fields)>0)::int AS corrected
       FROM quotation_extraction_feedback
      WHERE ($1::timestamptz IS NULL OR captured_at > $1)
      GROUP BY extraction_source, extraction_method, confidence_band
      ORDER BY extraction_source, extraction_method, confidence_band`, [since],
  );
  const likelyCauses = [];
  const addCause = (cause, basis, occurrences) => {
    if (occurrences > 0) likelyCauses.push({ cause, inferred_from: basis, occurrences });
  };
  for (const row of byMethod) {
    const occurrenceCount = Number(row.corrected || 0);
    if (row.source === 'ocr') addCause('Scan or OCR readability may contribute', `OCR sourced examples (${row.method || 'method not recorded'})`, occurrenceCount);
    else if (row.source === 'pdf_text') addCause('PDF text layout or rule parsing may contribute', `PDF text examples (${row.method || 'method not recorded'})`, occurrenceCount);
    else if (row.source === 'ai') addCause('Model interpretation may contribute', `AI examples (${row.method || 'model/prompt not recorded'})`, occurrenceCount);
  }
  const fieldCause = (field) => {
    if (field === 'items') return 'Line-item table reading or row alignment';
    if (['vendor_name', 'vendor_gstin', 'vendor_pan', 'vendor_city'].includes(field)) return 'Supplier identification';
    if (['quotation_ref', 'quotation_date', 'validity_days'].includes(field)) return 'Quotation header reading';
    if (['quoted_basic', 'quoted_total', 'gst_rate', 'discount_amount', 'freight_amount', 'other_charges'].includes(field)) return 'Commercial or tax figure reading';
    if (['delivery_days', 'delivery_text', 'delivery_basis', 'advance_percent', 'credit_days', 'retention_percent', 'retention_release_days', 'payment_terms_text', 'warranty_text'].includes(field)) return 'Commercial terms interpretation';
    return 'Other field correction';
  };
  const fieldCauseCounts = new Map();
  for (const row of fieldEdits) {
    const cause = fieldCause(row.field);
    const key = `${cause} — ${row.source || 'source unknown'} — ${row.method || 'method unknown'}`;
    fieldCauseCounts.set(key, (fieldCauseCounts.get(key) || 0) + Number(row.occurrences || 0));
  }
  for (const [label, occurrences] of fieldCauseCounts) addCause(label.split(' — ')[0], `Corrected fields; ${label.slice(label.indexOf(' — ') + 3)}`, occurrences);
  return {
    window_start: since,
    generated_at: new Date().toISOString(),
    confirmed_extractions: Number(totals.confirmed || 0),
    corrected_extractions: Number(totals.corrected || 0),
    correction_rate: Number(totals.confirmed ? (totals.corrected / totals.confirmed).toFixed(3) : 0),
    by_source_and_model: byMethod,
    most_edited_fields: fieldEdits,
    confidence_bands: confidenceBands,
    likely_causes: likelyCauses,
    cause_note: 'Causes are inferred from extraction source, method/model prompt revision, confidence, and corrected fields. They are estimates, not reasons supplied by users.',
  };
}

export async function getLatestExtractionLearningReport() {
  const row = await one(
    `SELECT id, run_type, findings AS report, intended_improvement, changes_applied, completed_at
       FROM extraction_learning_runs ORDER BY completed_at DESC, id DESC LIMIT 1`,
  );
  return row || null;
}

export async function runExtractionLearning(runType = 'manual') {
  return tx(async () => {
  const lock = await one('SELECT pg_try_advisory_xact_lock(710240601) AS acquired');
  if (!lock?.acquired) return { run_type: runType, skipped: true, reason: 'Another learning run is already in progress.' };
  if (runType === 'monthly') {
    const alreadyRan = await one(
      `SELECT id FROM extraction_learning_runs
        WHERE run_type='monthly'
          AND to_char(completed_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') = to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM')
        LIMIT 1`,
    );
    if (alreadyRan) return { run_type: runType, skipped: true, reason: 'The monthly run already completed this month.' };
  }
  const previousRun = await one('SELECT completed_at FROM extraction_learning_runs ORDER BY completed_at DESC, id DESC LIMIT 1');
  const report = await createReport(previousRun?.completed_at || null);
  const groups = await many('SELECT DISTINCT extraction_source FROM quotation_extraction_feedback ORDER BY extraction_source');
  const changes = [];
  for (const group of groups) {
    const feedback = await one(
      `SELECT count(*)::int AS examples,
              count(*) FILTER (WHERE cardinality(changed_fields) > 0)::int AS corrected
         FROM quotation_extraction_feedback WHERE extraction_source=$1`, [group.extraction_source],
    );
    const n = Number(feedback.examples || 0);
    if (n < 5) continue;
    const correctionRate = Number(feedback.corrected || 0) / n;
    const adjustment = correctionRate >= 0.4 ? -Math.min(20, Math.round(correctionRate * 20)) : 0;
    const old = await one('SELECT confidence_adjustment FROM extraction_learning_weights WHERE extraction_source=$1', [group.extraction_source]);
    const previous = Number(old?.confidence_adjustment || 0);
    // Bounded, gradual confidence calibration: correction-heavy sources trigger
    // earlier review. A small sample never raises confidence above the parser's score.
    const next = Math.max(-20, Math.min(10, Math.round(previous * 0.5 + adjustment * 0.5)));
    await query(
      `INSERT INTO extraction_learning_weights(extraction_source, confidence_adjustment, updated_at)
       VALUES ($1,$2,now()) ON CONFLICT (extraction_source) DO UPDATE
       SET confidence_adjustment=EXCLUDED.confidence_adjustment, updated_at=now()`,
      [group.extraction_source, next],
    );
    if (next !== previous) changes.push({ source: group.extraction_source, examples: n, correction_rate: Number(correctionRate.toFixed(3)), previous_adjustment: previous, new_adjustment: next });
  }
  const intended = 'Summarize user correction patterns and lower confidence for sources that repeatedly need corrections. AI retraining and extraction-rule edits remain a deliberate programmer action.';
  const changeSummary = changes.length ? changes : [{ status: 'No weight change; fewer than five examples per source or current calibration remained appropriate.' }];
  await query(
    `INSERT INTO extraction_learning_runs(run_type, findings, intended_improvement, changes_applied)
     VALUES ($1,$2,$3,$4)`, [runType, JSON.stringify(report), intended, JSON.stringify(changeSummary)],
  );
  return { run_type: runType, report, intended_improvement: intended, changes_applied: changeSummary };
  });
}

function localParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}

export function nextMonthlyRun(from = new Date()) {
  const p = localParts(from);
  let year = Number(p.year); let month = Number(p.month) - 1;
  for (let i = 0; i < 13; i += 1) {
    const first = new Date(Date.UTC(year, month, 1));
    const firstSaturday = 1 + ((6 - first.getUTCDay() + 7) % 7);
    // Asia/Kolkata is UTC+05:30; midnight IST is 18:30 UTC on the prior date.
    const target = new Date(Date.UTC(year, month, firstSaturday - 1, 18, 30));
    if (target > from) return target;
    month += 1;
    if (month > 11) { month = 0; year += 1; }
  }
  throw new Error('Could not calculate next monthly learning run.');
}

function currentMonthRun(date = new Date()) {
  const p = localParts(date);
  const year = Number(p.year); const month = Number(p.month) - 1;
  const first = new Date(Date.UTC(year, month, 1));
  const firstSaturday = 1 + ((6 - first.getUTCDay() + 7) % 7);
  return new Date(Date.UTC(year, month, firstSaturday - 1, 18, 30));
}

export function startMonthlyLearningScheduler() {
  let timer;
  const schedule = () => {
    const now = new Date();
    const thisMonth = currentMonthRun(now);
    const inWindow = now >= thisMonth && now <= new Date(thisMonth.getTime() + 30 * 60 * 1000);
    const next = inWindow ? thisMonth : nextMonthlyRun(now);
    const delay = Math.max(0, next.getTime() - Date.now());
    timer = setTimeout(async () => {
      if (Date.now() < next.getTime()) { schedule(); return; }
      if (Date.now() > next.getTime() + 30 * 60 * 1000) { schedule(); return; }
      try {
        const result = await runExtractionLearning('monthly');
        if (result.skipped) {
          console.log(`[learning] Monthly run skipped: ${result.reason}`);
          schedule();
          return;
        }
        console.log(`[learning] Monthly correction report: ${JSON.stringify(result.report)}`);
        console.log(`[learning] Monthly calibration changes: ${JSON.stringify(result.changes_applied)}`);
      } catch (error) {
        console.error('[learning] Monthly extraction calibration failed:', error.message);
      }
      schedule();
    }, Math.min(delay, 2_147_000_000));
    timer.unref?.();
  };
  schedule();
  return () => clearTimeout(timer);
}
