function comparable(value) {
  if (value instanceof Date) return value.toISOString();
  return value === undefined ? null : value;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, canonical(item)]));
  }
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) return Number(value);
  return value;
}

export function auditChange(field, before, after) {
  const oldValue = comparable(before);
  const newValue = comparable(after);
  if (JSON.stringify(canonical(oldValue)) === JSON.stringify(canonical(newValue))) return null;
  return { field, before: oldValue, after: newValue };
}

export function auditChanges(before, after, fields = Object.keys(after || {})) {
  return fields.map((field) => auditChange(field, before?.[field], after?.[field])).filter(Boolean);
}

export function auditListChange(field, before, after) {
  const oldValue = Array.isArray(before) ? before : [];
  const newValue = Array.isArray(after) ? after : [];
  return auditChange(field, oldValue, newValue);
}
