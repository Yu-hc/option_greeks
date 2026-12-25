"use strict";

/* =====================================================================
 * Pure Number, Date, Time & CSS Class Formatters
 * ===================================================================== */
export function normalizeDeliveryDate(raw) {
    if (!raw) return null;
    const datePart = String(raw).trim().split(/\s+/)[0].replace(/\//g, "-");
    const parts = datePart.split("-").map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n)))
        return null;
    const [y, m, d] = parts;
    const pad = (v) => String(v).padStart(2, "0");
    return `${y}-${pad(m)}-${pad(d)}`;
}

export function fmtInt(n) {
    return Math.round(n).toLocaleString("en-US");
}

export function fmtNum(n, digits = 1, signed = false) {
    const fixed = n.toLocaleString("en-US", {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
    });
    if (signed && n > 0) return `+${fixed}`;
    return fixed;
}

export function fmtSignedInt(n) {
    const r = Math.round(n);
    const s = r.toLocaleString("en-US");
    return r > 0 ? `+${s}` : s;
}

export function fmtGamma(g) {
    if (Math.abs(g) === 0) return "0";
    if (Math.abs(g) < 0.001) {
        return (g > 0 ? "+" : "") + g.toExponential(2);
    }
    return fmtNum(g, 5, true);
}

export function fmtTimeFromDate(d) {
    const pad = (v, len = 2) => String(v).padStart(len, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export function fmtPayloadTime(ts) {
    if (ts == null) return fmtTimeFromDate(new Date());
    const num = Number(ts);
    if (!Number.isFinite(num)) return String(ts);
    const ms = num < 1e12 ? num * 1000 : num;
    return fmtTimeFromDate(new Date(ms));
}

export function pnlClass(v) {
    if (v > 0.005) return "is-profit";
    if (v < -0.005) return "is-loss";
    return "is-flat";
}
