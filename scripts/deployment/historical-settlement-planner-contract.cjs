"use strict";

// Pure planner contracts for the historical NULL-only DEMO settlement
// planner (plan-historical-settlement-repair.cjs). Module-only: no database,
// no network, no broker, no private configuration, no side effects — so the
// credential-bundle contract is regression-testable without ever executing
// the planner against production, exactly like the other deployment contract
// modules bundled with the authenticated maintenance runtime.

/**
 * Map a broker_connections cohort row onto the EncryptedCredentialBundle
 * contract that CredentialEncryptionService.decrypt() enforces:
 * ciphertext / iv / tag / keyId.
 *
 * This is the same mapping the working native DEMO reconciliation planner
 * (plan-native-demo-order-repair.cjs) uses. The inherited defect this
 * corrects passed `encryptedCredentials` / `authTag`, which decrypt()
 * silently reads as undefined ciphertext / tag and fails closed
 * (DECRYPTION_FAILED) for every target in the cohort.
 *
 * Never logs or mutates the row; the decrypted result stays in memory only.
 */
function credentialDecryptBundle(row) {
  return {
    ciphertext: row.encrypted_credentials,
    iv: row.credential_iv,
    tag: row.credential_tag,
    keyId: row.encryption_key_id || "env-key-v1",
  };
}

/**
 * The complete native opening-deal history request (adapter
 * getDemoOpeningPositionRef over the authenticated complete deal page) is
 * REQUIRED only when no local position id is retained AND no strictly
 * position-scoped proof established the identity first.
 *
 * A retained local position id (the EURUSD-shaped recovery) never issues
 * that request: its opening evidence is proven from the strictly
 * position-scoped authenticated pages (DealListByPositionId /
 * OrderListByPositionId, complete-page discipline), and the resolver then
 * accepts the retained reference only when it equals the broker position id
 * OR the native opening order id. A previously refused complete opening-deal
 * history page can therefore neither block the retained-id path nor weaken
 * any of its proofs.
 *
 * The legacy NULL-position shape (external_position_id NULL while
 * external_order_id retains the broker POSITION reference) now runs the
 * adapter's proveDemoPositionScopedIdentity FIRST: the retained reference is
 * only a CANDIDATE, validated from the position's OWN strictly position-
 * scoped authenticated pages — never a broad DealListByTime request. A
 * WELL-FORMED scoped proof (safe positive integer position id AND opening
 * order id, exactly what the adapter proof returns) suppresses the complete
 * opening-deal history request; a MALFORMED proof object never suppresses
 * it. Where the complete-page proof IS still required (missing local
 * position id and an unproven candidate), an unproven or refused page fails
 * the target (OPENING_POSITION_ID_UNPROVEN); a position id is never guessed.
 */
function positionScopedProofCandidate(proof) {
  return (
    proof != null &&
    typeof proof === "object" &&
    Number.isSafeInteger(proof.positionId) &&
    proof.positionId > 0 &&
    Number.isSafeInteger(proof.openingOrderId) &&
    proof.openingOrderId > 0
  );
}

function requiresCompleteOpeningDealProof(localPositionId, positionScopedProof) {
  if (localPositionId) return false;
  return !positionScopedProofCandidate(positionScopedProof);
}

/**
 * A linked filled or pending order's position ID is a hint, not native proof.
 * Reject malformed or conflicting evidence rather than selecting a row.
 * The SQL caller scopes all hints to the exact trade, user and connection.
 */
function linkedPositionHint(localPositionId, hints) {
  if (!Array.isArray(hints)) throw Error("POSITION_HINT_INVALID");
  const valid = (value) =>
    typeof value === "string" && /^[1-9][0-9]*$/.test(value) &&
    Number.isSafeInteger(Number(value));
  if (localPositionId != null && !valid(localPositionId))
    throw Error("POSITION_HINT_INVALID");
  if (hints.some((value) => !valid(value)))
    throw Error("POSITION_HINT_INVALID");
  const ids = [...new Set(hints)];
  if (ids.length > 1 || (localPositionId != null && ids.some((id) => id !== localPositionId)))
    throw Error("POSITION_HINT_CONFLICT");
  return ids[0] ?? null;
}

module.exports = {
  linkedPositionHint,
  credentialDecryptBundle,
  requiresCompleteOpeningDealProof,
  positionScopedProofCandidate,
};
