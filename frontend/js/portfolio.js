"use strict";

import {
    DEFAULT_IV_FALLBACK,
    SAMPLE_COUNT,
    STRATEGY_DEFS,
    dom,
    state,
} from "./config.js";
import { fmtNum } from "./format.js";
import {
    bsMetrics,
    bsPrice,
    computeTimeParams,
    getLegT,
    intrinsicValue,
    solveImpliedVol,
} from "./math.js";

/* =====================================================================
 * Portfolio Valuation, IV Updates, Strikes & Strategy Builders
 * ===================================================================== */
export function getExactTimeParams() {
    const basis = dom.timeBasis?.value === "calendar" ? "calendar" : "trading";
    return computeTimeParams(state.settlementDate, basis);
}

export function snapToRealStrike(target) {
    if (!state.apiStrikes.length) return Math.round(target / 100) * 100;
    return state.apiStrikes.reduce((best, s) =>
        Math.abs(s - target) < Math.abs(best - target) ? s : best,
    );
}

export function effectiveVol(leg) {
    const base = leg.baseIV != null ? leg.baseIV : DEFAULT_IV_FALLBACK;
    return Math.max(0.01, Math.min(5.0, base + state.ivOffsetPct / 100));
}

export function getLegIvLabel(leg) {
    if (leg.market <= 0) return "等待報價";
    if (leg.ivValid && leg.baseIV != null) {
        return `反推 IV ${fmtNum(effectiveVol(leg) * 100, 1)}%`;
    }
    return "IV 無法反推";
}

export function evaluatePortfolioAt(S) {
    const timeParams = getExactTimeParams();
    const r = state.riskFreePct / 100;
    let netCredit = 0;
    let t0Pnl = 0;
    let expPnl = 0;
    let delta = 0;
    let gamma = 0;
    let thetaDaily = 0;
    let thetaHourly = 0;
    let vega = 0;

    for (const leg of state.legs) {
        const qty = Math.max(0, Number(leg.qty) || 0);
        if (qty === 0) continue;
        const sign = (leg.side === "B" ? 1 : -1) * qty;
        const strike = Math.max(100, Number(leg.strike) || S);
        const entry = Number(leg.entry) || 0;
        const sigma = effectiveVol(leg);
        const legT = getLegT(leg, timeParams);
        const m = bsMetrics(
            S,
            strike,
            legT,
            r,
            sigma,
            leg.type,
            timeParams.daysPerYear,
            timeParams.hoursPerDay,
        );
        const intr = intrinsicValue(S, strike, leg.type);

        netCredit += sign * -entry;
        t0Pnl += sign * (m.price - entry);
        expPnl += sign * (intr - entry);
        delta += sign * m.delta;
        gamma += sign * m.gamma;
        thetaDaily += sign * m.thetaDaily;
        thetaHourly += sign * m.thetaHourly;
        vega += sign * m.vega;
    }

    return {
        price: S,
        netCredit,
        t0Pnl,
        expPnl,
        delta,
        gamma,
        thetaDaily,
        thetaHourly,
        vega,
    };
}

export function recalcLegIVFromMarket(leg) {
    if (!state.spot || leg.market <= 0) {
        leg.baseIV = null;
        leg.ivValid = false;
        return;
    }
    const timeParams = getExactTimeParams();
    const legT = getLegT(leg, timeParams);
    const r = state.riskFreePct / 100;
    const iv = solveImpliedVol(
        leg.market,
        state.spot,
        leg.strike,
        legT,
        r,
        leg.type,
    );
    if (iv != null) {
        leg.baseIV = iv;
        leg.ivValid = true;
    } else {
        leg.baseIV = null;
        leg.ivValid = false;
    }
}

export function recalcAllIVs() {
    for (const leg of state.legs) {
        recalcLegIVFromMarket(leg);
    }
}

export function createLeg({
    type,
    side,
    qty,
    strike,
    entry,
    market,
    autoFillEntry = false,
}) {
    const leg = {
        id: state.nextLegId++,
        type,
        side,
        qty,
        strike,
        entry,
        market,
        autoFillEntry,
        baseIV: null,
        ivValid: false,
    };
    recalcLegIVFromMarket(leg);
    return leg;
}

export function buildStrategyLegs(presetKey, fromLive = false) {
    const def = STRATEGY_DEFS[presetKey];
    if (!def || !state.spot) return [];

    const atm = Math.round(state.spot / 100) * 100;
    const { T } = getExactTimeParams();
    const r = state.riskFreePct / 100;

    return def.map((tpl) => {
        const rawStrike =
            tpl.fixedStrike != null ? tpl.fixedStrike : atm + (tpl.offset || 0);
        const strike = snapToRealStrike(rawStrike);

        if (fromLive) {
            const cached = state.wsQuotes[`${tpl.type}_${strike}`];
            if (cached != null && Number.isFinite(Number(cached))) {
                const price = Number(cached);
                return createLeg({
                    type: tpl.type,
                    side: tpl.side,
                    qty: 1,
                    strike,
                    entry: price,
                    market: price,
                    autoFillEntry: false,
                });
            }
            return createLeg({
                type: tpl.type,
                side: tpl.side,
                qty: 1,
                strike,
                entry: 0,
                market: 0,
                autoFillEntry: true,
            });
        }

        const mkt = Math.max(
            1,
            Math.round(
                bsPrice(
                    state.spot,
                    strike,
                    T,
                    r,
                    tpl.sigma || DEFAULT_IV_FALLBACK,
                    tpl.type,
                ) * 2,
            ) / 2,
        );
        const ent = Math.max(1, Math.round((mkt + (tpl.slip || 0)) * 2) / 2);
        return createLeg({
            type: tpl.type,
            side: tpl.side,
            qty: 1,
            strike,
            entry: ent,
            market: mkt,
            autoFillEntry: false,
        });
    });
}

export function computeSeriesData() {
    if (state.spot == null || state.legs.length === 0) {
        state.cachedSeries = null;
        return null;
    }

    const center = Math.round(state.anchorSpot / 100) * 100;
    const minS = Math.max(
        1000,
        Math.round((center * (1 - state.priceRangePct)) / 100) * 100,
    );
    const maxS = Math.round((center * (1 + state.priceRangePct)) / 100) * 100;
    const step = (maxS - minS) / (SAMPLE_COUNT - 1);

    const points = [];
    for (let i = 0; i < SAMPLE_COUNT; i++) {
        points.push(evaluatePortfolioAt(minS + step * i));
    }

    state.cachedSeries = { minS, maxS, points };
    return state.cachedSeries;
}

export function buildMatrixPrices(minS, maxS) {
    const rawStep = (maxS - minS) / 14;
    const niceStep = rawStep >= 500 ? 500 : rawStep >= 250 ? 250 : 200;
    const priceSet = new Set();
    const start = Math.ceil(minS / niceStep) * niceStep;
    for (let p = start; p <= maxS; p += niceStep) {
        priceSet.add(p);
    }
    if (state.spot != null) priceSet.add(Math.round(state.spot));
    if (state.pinnedPrice !== null) priceSet.add(Math.round(state.pinnedPrice));
    return Array.from(priceSet).sort((a, b) => a - b);
}
