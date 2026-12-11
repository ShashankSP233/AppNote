import { randomUUID } from 'node:crypto';

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SOURCES = new Set(['pdf_text', 'ocr', 'ai']);

function readArchive(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== 'object') return null;
  const expires = Date.parse(raw.candidates_expires_at || '');
  if (!Number.isFinite(expires) || expires <= Date.now()) return null;
  return raw;
}

function snapshot(candidate, prior = null) {
  if (!candidate || !SOURCES.has(candidate.source) || !candidate.method) return null;
  return {
    id: randomUUID(),
    source: candidate.source,
    method: String(candidate.method).slice(0, 240),
    confidence: Math.max(0, Math.min(100, Number(candidate.confidence) || 0)),
    fields: candidate.fields && typeof candidate.fields === 'object' ? candidate.fields : {},
    items: Array.isArray(candidate.items) ? candidate.items : [],
    warnings: Array.isArray(candidate.warnings) ? candidate.warnings : [],
    needsManualEntry: Boolean(candidate.needsManualEntry),
    captured_at: new Date().toISOString(),
  };
}

export function mergeExtractionCandidates(existingRaw, extraction) {
  const old = readArchive(existingRaw);
  const bySource = new Map((old?.candidates || [])
    .filter((candidate) => SOURCES.has(candidate.source))
    .map((candidate) => [candidate.source, candidate]));

  const additions = [
    ...(Array.isArray(extraction?.candidates) ? extraction.candidates : []),
    extraction,
  ];
  for (const candidate of additions) {
    if (!candidate || !SOURCES.has(candidate.source)) continue;
    const next = snapshot(candidate);
    if (next) bySource.set(next.source, next);
  }

  const expiresAt = new Date(Date.now() + RETENTION_MS).toISOString();
  return {
    fields: extraction?.fields || {},
    items: Array.isArray(extraction?.items) ? extraction.items : [],
    warnings: Array.isArray(extraction?.warnings) ? extraction.warnings : [],
    candidates: [...bySource.values()],
    candidates_expires_at: expiresAt,
  };
}

export function getStoredExtractionCandidate(raw, candidateId) {
  const archive = readArchive(raw);
  if (!archive || !Array.isArray(archive.candidates)) return null;
  return archive.candidates.find((candidate) => candidate.id === candidateId) || null;
}

export function listStoredExtractionCandidates(raw) {
  const archive = readArchive(raw);
  return archive?.candidates || [];
}
