-- Agreement rows hold the other person's email or phone number, which the app hides.
-- A signed-in person could still read those rows directly from the database, so only the
-- server reads them now. The app never reads these tables from the browser.
-- The existing row policies stay in place as a second layer.
revoke all on
  public.agreements,public.agreement_participants,public.agreement_versions,public.participant_approvals,
  public.witness_attestations,public.agreement_events,public.repayments,public.repayment_confirmations,
  public.debt_adjustments,public.adjustment_confirmations,public.settlement_confirmations,
  public.evidence_manifests,public.artifacts
from anon,authenticated;
