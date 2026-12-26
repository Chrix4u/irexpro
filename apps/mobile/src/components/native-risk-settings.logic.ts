const MODE_LABELS = {
  AUTOMATIC_PROTECTION: "Automatic Protection",
  OWNER_DECISION: "Owner Decision",
  DISABLED: "Disabled",
} as const;

function record(raw: unknown): Record<string, unknown> | null {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>) : null;
}

export function readDailyLossMode(raw: unknown): string | null {
  const mode = record(raw)?.mode;
  return typeof mode === "string" && Object.hasOwn(MODE_LABELS, mode)
    ? MODE_LABELS[mode as keyof typeof MODE_LABELS] : null;
}

export function readLivePolicyLimits(raw: unknown): { positions: number; lots: number } | null {
  const view = record(raw);
  const active = record(view?.active);
  if (!view || view.proposalOnly !== true || !active || active.version !== 1 ||
      view.approvedPolicyStale !== false || typeof view.approvedPolicyActive !== "boolean") return null;

  if (view.approvedPolicyActive &&
      (typeof active.profileRevision !== "number" || !Number.isSafeInteger(active.profileRevision) ||
       active.profileRevision < 1 || active.profileRevision !== view.profileRevision)) return null;

  const positions = active.maxConcurrentPositions === undefined ? 1 : active.maxConcurrentPositions;
  const lotsRaw = active.maxLotsPerOrder === undefined ? "1" : active.maxLotsPerOrder;
  if (typeof positions !== "number" || !Number.isInteger(positions) || positions < 1 || positions > 5 ||
      typeof lotsRaw !== "string" || !/^\d{1,2}(?:\.\d{1,2})?$/.test(lotsRaw) ||
      Number(lotsRaw) < 1 || Number(lotsRaw) > 10) return null;

  return { positions, lots: Number(lotsRaw) };
}
