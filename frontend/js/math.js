"use strict";

import { TRADING_DAYS_PER_YEAR, TRADING_HOURS_PER_DAY } from "./config.js";

/* =====================================================================
 * Pure Black-Scholes Pricing, Continuous Time & IV Solver
 * ===================================================================== */
const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

export function normPDF(x) {
    return INV_SQRT_2PI * Math.exp(-0.5 * x * x);
}

/* Abramowitz & Stegun 7.1.26 approximation */
export function normCDF(x) {
    const sign = x < 0 ? -1 : 1;
    const absX = Math.abs(x) / Math.SQRT2;
    const t = 1 / (1 + 0.3275911 * absX);
    const a1 = 0.254829592;
    const a2 = -0.284496736;
    const a3 = 1.421413741;
    const a4 = -1.453152027;
    const a5 = 1.061405429;
    const poly = ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t;
    const erf = 1 - poly * Math.exp(-absX * absX);
    return 0.5 * (1 + sign * erf);
}

/* 連續時間計算（結算日 13:30:00 到期） */
export function computeTimeParams(
    settlementDate,
    basis = "trading",
    nowMs = Date.now(),
) {
    const useCalendar = basis === "calendar";
    const daysPerYear = useCalendar ? 365 : TRADING_DAYS_PER_YEAR;
    const hoursPerDay = useCalendar ? 24 : TRADING_HOURS_PER_DAY;

    const parts = (settlementDate || "").split(/[/-]/).map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
        return {
            T: 0,
            daysPerYear,
            hoursPerDay,
            remainingDaysFloat: 0,
            calendarDaysLeft: 0,
            totalHoursLeft: 0,
        };
    }

    const [y, m, d] = parts;
    const expiryTime = new Date(y, m - 1, d, 13, 30, 0).getTime();
    const diffMs = Math.max(0, expiryTime - nowMs);
    const totalHoursLeft = diffMs / 3600000;
    const calendarDaysLeft = totalHoursLeft / 24;
    const remainingDaysFloat = useCalendar
        ? calendarDaysLeft
        : calendarDaysLeft * (TRADING_DAYS_PER_YEAR / 365);
    const T = remainingDaysFloat / daysPerYear;

    return {
        T,
        daysPerYear,
        hoursPerDay,
        remainingDaysFloat,
        calendarDaysLeft,
        totalHoursLeft,
    };
}

export function getLegT(leg, timeParams) {
    const legDays = Math.max(
        0,
        timeParams.remainingDaysFloat + (leg.daysOffset || 0),
    );
    return legDays / timeParams.daysPerYear;
}

export function intrinsicValue(S, K, type) {
    return type === "C" ? Math.max(0, S - K) : Math.max(0, K - S);
}

export function bsPrice(S, K, T, r, sigma, type) {
    if (S <= 0 || K <= 0 || T <= 1e-8 || sigma <= 0) {
        return intrinsicValue(S, K, type);
    }
    const sqrtT = Math.sqrt(T);
    const d1 =
        (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
    const d2 = d1 - sigma * sqrtT;
    const disc = Math.exp(-r * T);
    if (type === "C") {
        return S * normCDF(d1) - K * disc * normCDF(d2);
    }
    return K * disc * normCDF(-d2) - S * normCDF(-d1);
}

export function bsMetrics(
    S,
    K,
    T,
    r,
    sigma,
    type,
    daysPerYear = TRADING_DAYS_PER_YEAR,
    hoursPerDay = TRADING_HOURS_PER_DAY,
) {
    if (S <= 0 || K <= 0 || T <= 1e-8 || sigma <= 0) {
        const itm = type === "C" ? S > K : S < K;
        return {
            price: intrinsicValue(S, K, type),
            delta: type === "C" ? (itm ? 1 : 0) : itm ? -1 : 0,
            gamma: 0,
            thetaDaily: 0,
            thetaHourly: 0,
            vega: 0,
        };
    }
    const sqrtT = Math.sqrt(T);
    const d1 =
        (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
    const d2 = d1 - sigma * sqrtT;
    const pdf = normPDF(d1);
    const disc = Math.exp(-r * T);

    let price;
    let delta;
    let thetaYear;

    if (type === "C") {
        price = S * normCDF(d1) - K * disc * normCDF(d2);
        delta = normCDF(d1);
        thetaYear =
            -(S * pdf * sigma) / (2 * sqrtT) - r * K * disc * normCDF(d2);
    } else {
        price = K * disc * normCDF(-d2) - S * normCDF(-d1);
        delta = normCDF(d1) - 1;
        thetaYear =
            -(S * pdf * sigma) / (2 * sqrtT) + r * K * disc * normCDF(-d2);
    }

    const gamma = pdf / (S * sigma * sqrtT);
    const vega = S * pdf * sqrtT * 0.01; // 每 1% IV 敏感度
    const thetaDaily = thetaYear / daysPerYear;
    const thetaHourly = thetaDaily / hoursPerDay;

    return { price, delta, gamma, thetaDaily, thetaHourly, vega };
}

/* 混合 Newton-Raphson + 二分搜尋反推隱含波動率 */
export function solveImpliedVol(targetPrice, S, K, T, r, type) {
    if (S <= 0 || K <= 0 || T <= 1e-8 || targetPrice <= 0) return null;
    const disc = Math.exp(-r * T);
    const lowerBound =
        type === "C" ? Math.max(0, S - K * disc) : Math.max(0, K * disc - S);

    if (targetPrice < lowerBound - 1e-4) return null;

    let sigma = 0.3;
    const sqrtT = Math.sqrt(T);

    for (let i = 0; i < 40; i++) {
        const price = bsPrice(S, K, T, r, sigma, type);
        const diff = price - targetPrice;
        if (Math.abs(diff) < 1e-4) return sigma;
        const d1 =
            (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
        const vegaAbs = S * normPDF(d1) * sqrtT;
        if (vegaAbs < 1e-6) break;
        const next = sigma - diff / vegaAbs;
        if (!Number.isFinite(next) || next <= 0.005 || next >= 5.0) break;
        sigma = next;
    }

    let lo = 0.005;
    let hi = 5.0;
    if (bsPrice(S, K, T, r, hi, type) < targetPrice) return null;

    for (let i = 0; i < 60; i++) {
        const mid = (lo + hi) * 0.5;
        const price = bsPrice(S, K, T, r, mid, type);
        if (Math.abs(price - targetPrice) < 1e-4) return mid;
        if (price > targetPrice) hi = mid;
        else lo = mid;
    }
    return (lo + hi) * 0.5;
}
