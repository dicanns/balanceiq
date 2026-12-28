import { posTotalCents, posTotalOf } from '../utils/registerCash.mjs';

/**
 * Simple variance formula (current behavior).
 *
 * variance = physicalCash - expectedCash
 * physicalCash = finalCash + deposits
 * expectedCash = (POS total - posLivraisons) - interac, where the POS total is
 * sales less discounts and refunds, plus taxes (posTotalCents in registerCash.mjs)
 *
 * Returns null when inputs are insufficient.
 */
function computeRegisterVariance(cash, effectiveFloatCents = null) {
  const posVentes = cash.posVentes ?? null;
  if (posVentes === null) return null;
  const posLivraisons = cash.posLivraisons ?? 0;
  const interac = cash.interac ?? 0;
  const finalCash = cash.finalCash ?? null;
  if (finalCash === null) return null;

  const float_ = effectiveFloatCents != null ? effectiveFloatCents / 100 : (cash.float ?? 0);
  const posT = posTotalOf(cash);
  const expectedCash = posT - posLivraisons - interac + float_;
  const physCash = finalCash + (cash.deposits ?? 0);
  return physCash - expectedCash;
}

/**
 * Advanced variance formula (tender-aware, integer-cents arithmetic).
 *
 * expected_cash_in_drawer =
 *     openingFloatCents
 *   + expected_cash_sales  (posTotal - deliveries - card payments, in cents)
 *   + paid_ins_cents
 *   - paid_outs_cents
 *   - safeDropsTotalCents
 *   - cash_tips_paid_cents
 *   - till_transfers_out_cents
 *   + till_transfers_in_cents
 *
 * physCash = finalCash + deposits (same as simple mode)
 * variance = physCash - expected  (in dollars, matching computeRegisterVariance units)
 *
 * Returns null when base POS/cash inputs are missing.
 * With all advanced fields = 0 and deposits = 0, result equals computeRegisterVariance.
 *
 * Note: gift_card_redemptions_cents and house_account_sales_cents are informational
 * and do not affect the variance calculation.
 */
function computeAdvancedRegisterVariance(cash, advFields, safeDropsTotalCents, openingFloatCents) {
  advFields = advFields || {};
  safeDropsTotalCents = safeDropsTotalCents || 0;
  openingFloatCents = openingFloatCents || 0;

  const posVentes = cash.posVentes ?? null;
  if (posVentes === null) return null;
  const posLivraisons = cash.posLivraisons ?? 0;
  const interac = cash.interac ?? 0;
  const finalCash = cash.finalCash ?? null;
  if (finalCash === null) return null;

  const physCashCents = Math.round(finalCash * 100) + Math.round((cash.deposits ?? 0) * 100);

  const posT_cents     = posTotalCents(cash);
  const deliveryCents  = Math.round(posLivraisons * 100);
  const interacCents   = Math.round(interac * 100);
  const expectedCashSalesCents = posT_cents - deliveryCents - interacCents;

  const paidInsCents  = Math.round(advFields.paid_ins_cents ?? 0);
  const paidOutsCents = Math.round(advFields.paid_outs_cents ?? 0);
  const cashTipsCents = Math.round(advFields.cash_tips_paid_cents ?? 0);
  const tillInCents   = Math.round(advFields.till_transfers_in_cents ?? 0);
  const tillOutCents  = Math.round(advFields.till_transfers_out_cents ?? 0);

  const expectedCashInDrawerCents =
      openingFloatCents
    + expectedCashSalesCents
    + paidInsCents
    - paidOutsCents
    - safeDropsTotalCents
    - cashTipsCents
    - tillOutCents
    + tillInCents;

  return (physCashCents - expectedCashInDrawerCents) / 100;
}

export { computeRegisterVariance, computeAdvancedRegisterVariance };
