/** Exact, complete, connection-scoped broker position identities. Never infer membership from a count. */
export function validateCountedPositionIds(
  value: unknown,
  count: number | null,
): Set<string> | null {
  if (
    count === null ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    !Array.isArray(value) ||
    value.length !== count ||
    value.some((id) => typeof id !== 'string' || id.length === 0 || id.trim() !== id)
  ) {
    return null;
  }
  const ids = new Set<string>(value);
  return ids.size === count ? ids : null;
}

export function readCountedPositionIds(raw: unknown, count: number): Set<string> | null {
  if (typeof raw !== 'string') return null;
  try {
    return validateCountedPositionIds(JSON.parse(raw), count);
  } catch {
    return null;
  }
}
