const MICROS_PER_USD = 1_000_000;

/** Listing prices are micros of USD per 1M tokens. Return CNY per 1M tokens. */
export function listingPricesCny(row, exchangeRate) {
  const toCny = (micros) => Number(micros || 0) / MICROS_PER_USD * exchangeRate;
  return {
    inputPerM: toCny(row.priceMicros.input),
    outputPerM: toCny(row.priceMicros.output),
    cacheReadPerM: toCny(row.priceMicros.cacheRead),
    cacheWritePerM: toCny(row.priceMicros.cacheWrite),
  };
}

/** The marketplace only exposes peak metadata on listings that opt in to peak-follow pricing. */
export function peakFactor(row) {
  if (row.peakFollow !== true) return 1;
  const bps = Number(row.peakMultiplierBps);
  return Number.isFinite(bps) && bps > 10000 ? bps / 10000 : 2;
}

/**
 * Forecast CNY per 100M TOTAL tokens. outputShare = output / (input + output).
 * cacheHitShare = cached input / all input. The primary gate uses cacheHitShare=0.
 * No unverified cache-write or long-context surcharge is assumed to be zero silently:
 * those charges are simply not covered by this forecast and are called out in the report.
 */
export function costPer100mCny(row, exchangeRate, { outputShare, cacheHitShare = 0, peak = false } = {}) {
  const p = listingPricesCny(row, exchangeRate);
  const o = Number(outputShare);
  const h = Number(cacheHitShare || 0);
  if (![o, h].every(Number.isFinite) || o < 0 || o > 1 || h < 0 || h > 1) return null;
  const cacheRead = p.cacheReadPerM > 0 ? p.cacheReadPerM : p.inputPerM;
  const inputShare = 1 - o;
  const perM = inputShare * ((1 - h) * p.inputPerM + h * cacheRead) + o * p.outputPerM;
  const factor = peak ? peakFactor(row) : 1;
  return perM * 100 * factor;
}

/** Estimated probe spend from gateway-reported usage. Conservative about peak-follow listings. */
export function estimateCallCostCny(row, exchangeRate, usage) {
  if (!usage) return null;
  const p = listingPricesCny(row, exchangeRate);
  const prompt = Number(usage.prompt_tokens || 0);
  const completion = Number(usage.completion_tokens || 0);
  const hit = Number(usage.prompt_cache_hit_tokens || usage.prompt_tokens_details?.cached_tokens || 0);
  const miss = Math.max(0, prompt - hit);
  const cachePrice = p.cacheReadPerM > 0 ? p.cacheReadPerM : p.inputPerM;
  const cny = (miss * p.inputPerM + hit * cachePrice + completion * p.outputPerM) / 1_000_000;
  return cny * peakFactor(row);
}

/** Upper-bound reservation for one call: request bytes bound input; max_tokens bounds output. */
export function reserveCallCostCny(row, exchangeRate, { bodyBytes, maxTokens }) {
  const p = listingPricesCny(row, exchangeRate);
  const cny = (Number(bodyBytes) * p.inputPerM + Number(maxTokens) * p.outputPerM) / 1_000_000;
  return Math.ceil(cny * peakFactor(row) * 1e9 + 1e-9) / 1e9;
}

export function safePriceCheck(row) {
  return row.chargeType === 'per_token'
    && row.currency === 'USD'
    && row.unit === 'per_1m_tokens'
    && Number.isFinite(row.priceMicros?.input) && row.priceMicros.input > 0
    && Number.isFinite(row.priceMicros?.output) && row.priceMicros.output > 0
    && Number(row.priceMicros?.perRequest || 0) === 0;
}

