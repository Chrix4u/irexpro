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
 * REQUIRED only when no local position id is retained.
 *
 * A retained local position id (the EURUSD-shaped recovery) never issues
 * that request: its opening evidence is proven from the strictly
 * position-scoped authenticated pages (DealListByPositionId /
 * OrderListByPositionId, complete-page discipline), and the resolver then
 * accepts the retained reference only when it equals the broker position id
 * OR the native opening order id. A previously refused complete opening-deal
 * history page can therefore neither block the retained-id path nor weaken
 * any of its proofs — and where the complete-page proof IS required (missing
 * local position id), an unproven or refused page fails the target
 * (OPENING_POSITION_ID_UNPROVEN); a position id is never guessed.
 */
function requiresCompleteOpeningDealProof(localPositionId) {
  return !localPositionId;
}

module.exports = {
  credentialDecryptBundle,
  requiresCompleteOpeningDealProof,
};
