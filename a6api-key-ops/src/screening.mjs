import { costPer100mCny, listingPricesCny, peakFactor } from './pricing.mjs';
import { activePriceListings, isStable, listingKey } from './market.mjs';
import { round } from './util.mjs';

export function annotateCandidate(row, { exchangeRate, profile, budget, config }) {
  const primary = costPer100mCny(row, exchangeRate, {
    outputShare: profile.outputShare, cacheHitShare: 0, peak: false,
  });
  const peakStress = costPer100mCny(row, exchangeRate, {
    outputShare: profile.outputShare, cacheHitShare: 0, peak: true,
  });
  const target = budget.targetCostPer100mCny;
  const max = budget.maxCostPer100mCny;
  let priceTier = 'over_budget';
  if (primary !== null && peakStress !== null) {
    if (primary > max) priceTier = 'over_budget';
    else if (peakStress > max) priceTier = 'peak_risk';
    else if (primary <= target && peakStress <= target) priceTier = 'fits_target';
    else priceTier = 'fits_budget';
  }
  const scenarios = (config.usageProfile?.scenarios || []).map((s) => ({
    id: s.id, label: s.label, outputShare: s.outputShare, cacheHitShare: Number(s.cacheHitShare || 0),
    costPer100mCny: round(costPer100mCny(row, exchangeRate, s), 6),
  }));
  return {
    ...row,
    key: listingKey(row),
    pricesCny: listingPricesCny(row, exchangeRate),
    forecast: {
      primaryPer100mCny: round(primary, 6),
      zeroCachePer100mCny: round(primary, 6),
      peakStressPer100mCny: round(peakStress, 6),
      peakFactor: peakFactor(row),
      scenarios,
      targetMet: priceTier === 'fits_target',
      budgetMet: priceTier === 'fits_target' || priceTier === 'fits_budget',
    },
    priceTier,
    priceQualified: priceTier === 'fits_target' || priceTier === 'fits_budget',
    metadataStable: isStable(row, config),
  };
}

export function selectCandidates({ snapshot, modelIds, exchangeRate, profile, config, log = () => {} }) {
  const { rows, stats } = activePriceListings(snapshot, modelIds);
  const annotated = rows.map((row) => annotateCandidate(row, {
    exchangeRate, profile, budget: config.budget, config,
  }));
  const ref = config.reference;
  const anchorRaw = annotated.find((r) => r.channelId === ref.channelId && r.model === ref.model) || null;
  const pool = annotated.filter((c) => c.metadataStable && c.priceQualified
    && !(c.channelId === ref.channelId && c.model === ref.model));
  pool.sort((a, b) => {
    const ca = a.forecast.primaryPer100mCny ?? Infinity;
    const cb = b.forecast.primaryPer100mCny ?? Infinity;
    if (ca !== cb) return ca - cb;
    const sa = a.successRate7dRaw ?? -1;
    const sb = b.successRate7dRaw ?? -1;
    if (sa !== sb) return sb - sa;
    return (b.calls24h ?? 0) - (a.calls24h ?? 0);
  });
  const selected = [];
  const perModel = new Map();
  const perChannel = new Map();
  for (const c of pool) {
    if (selected.length >= config.screening.maxChallengers) break;
    const byModel = perModel.get(c.model) || 0;
    const byChannel = perChannel.get(c.channelId) || 0;
    if (byModel >= config.screening.maxPerModel) continue;
    if (byChannel >= (config.screening.maxPerChannel ?? Infinity)) continue;
    perModel.set(c.model, byModel + 1);
    perChannel.set(c.channelId, byChannel + 1);
    selected.push(c);
  }
  const stableRows = annotated.filter((c) => c.metadataStable);
  const counts = {
    snapshotRows: snapshot.rows.length,
    ...stats,
    markedStable: stableRows.length,
    fitsTarget: stableRows.filter((c) => c.priceTier === 'fits_target').length,
    fitsBudget: stableRows.filter((c) => c.priceTier === 'fits_budget').length,
    overBudget: stableRows.filter((c) => c.priceTier === 'over_budget').length,
    peakRisk: stableRows.filter((c) => c.priceTier === 'peak_risk').length,
    priceQualified: stableRows.filter((c) => c.priceQualified).length,
    testPool: pool.length,
    selected: selected.length,
  };
  log(`  价格池：活跃文本可计价 ${stats.priceable}；稳定且零缓存预算内 ${pool.length}（目标内 ${counts.fitsTarget}，1.0–1.5 区间 ${counts.fitsBudget}）；选入 ${selected.length}`);
  return {
    anchor: anchorRaw,
    selected,
    pool,
    annotated,
    stats: counts,
    assumptions: {
      outputShare: profile.outputShare,
      cacheHitShareUsedForPrimary: 0,
      note: '主门槛按零缓存；若公开挂牌显式标记 peak_follow，则同时按峰时倍率压测，压测后仍 ≤ 上限才合格。',
    },
  };
}
