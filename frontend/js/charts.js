"use strict";

import { dom, state } from "./config.js";
import { fmtGamma, fmtInt, fmtNum, fmtSignedInt } from "./format.js";
import { computeSeriesData, evaluatePortfolioAt } from "./portfolio.js";

/* =====================================================================
 * Synchronized HiDPI Canvas Chart Engine
 * ===================================================================== */
function readCssColors() {
    const cs = getComputedStyle(document.documentElement);
    return {
        textPrimary: cs.getPropertyValue("--text-primary").trim(),
        textMuted: cs.getPropertyValue("--text-muted").trim(),
        border: cs.getPropertyValue("--border").trim(),
        borderStrong: cs.getPropertyValue("--border-strong").trim(),
        accent: cs.getPropertyValue("--accent").trim(),
        spot: cs.getPropertyValue("--spot-color").trim(),
        pin: cs.getPropertyValue("--pin-color").trim(),
        profit: cs.getPropertyValue("--profit").trim(),
        profitSoft: cs.getPropertyValue("--profit-soft").trim(),
        loss: cs.getPropertyValue("--loss").trim(),
        lossSoft: cs.getPropertyValue("--loss-soft").trim(),
        delta: cs.getPropertyValue("--greek-delta").trim(),
        gamma: cs.getPropertyValue("--greek-gamma").trim(),
        theta: cs.getPropertyValue("--greek-theta").trim(),
        vega: cs.getPropertyValue("--greek-vega").trim(),
        fontSans: cs.getPropertyValue("--font-sans").trim(),
    };
}

function setupCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(100, Math.floor(rect.width));
    const height = Math.max(100, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (
        canvas.width !== Math.floor(width * dpr) ||
        canvas.height !== Math.floor(height * dpr)
    ) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
    }

    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    return { ctx, width, height };
}

function niceBounds(values, includeZero = false) {
    let min = Math.min(...values);
    let max = Math.max(...values);
    if (includeZero) {
        min = Math.min(min, 0);
        max = Math.max(max, 0);
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
        return { min: -1, max: 1 };
    }
    if (Math.abs(max - min) < 1e-12) {
        const pad = Math.abs(max) > 0 ? Math.abs(max) * 0.25 : 1;
        return { min: min - pad, max: max + pad };
    }
    const span = max - min;
    return { min: min - span * 0.12, max: max + span * 0.12 };
}

function drawAxes(ctx, bounds, minS, maxS, pad, w, h, colors, formatY) {
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;

    ctx.font = `500 13px ${colors.fontSans}`;
    ctx.fillStyle = colors.textMuted;

    const yTicks = 4;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let i = 0; i <= yTicks; i++) {
        const frac = i / yTicks;
        const val = bounds.max - (bounds.max - bounds.min) * frac;
        const y = pad.top + plotH * frac;
        ctx.beginPath();
        ctx.strokeStyle = colors.border;
        ctx.lineWidth = 1;
        ctx.moveTo(pad.left, Math.round(y) + 0.5);
        ctx.lineTo(w - pad.right, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.fillText(formatY(val), pad.left - 8, y);
    }

    const xTicks = w < 460 ? 3 : w < 680 ? 4 : 6;
    ctx.textBaseline = "top";
    for (let i = 0; i <= xTicks; i++) {
        const frac = i / xTicks;
        const price = Math.round((minS + (maxS - minS) * frac) / 50) * 50;
        const x = pad.left + plotW * frac;
        ctx.beginPath();
        ctx.strokeStyle = colors.border;
        ctx.lineWidth = 1;
        ctx.moveTo(Math.round(x) + 0.5, pad.top);
        ctx.lineTo(Math.round(x) + 0.5, h - pad.bottom);
        ctx.stroke();

        if (i === 0) ctx.textAlign = "left";
        else if (i === xTicks) ctx.textAlign = "right";
        else ctx.textAlign = "center";
        ctx.fillText(fmtInt(price), x, h - pad.bottom + 8);
    }
}

function mapX(price, minS, maxS, pad, w) {
    return (
        pad.left + ((price - minS) / (maxS - minS)) * (w - pad.left - pad.right)
    );
}

function mapY(val, bounds, pad, h) {
    return (
        pad.top +
        ((bounds.max - val) / (bounds.max - bounds.min)) *
            (h - pad.top - pad.bottom)
    );
}

function drawVerticalMarker(ctx, x, y, pad, h, color, dashed) {
    ctx.save();
    ctx.beginPath();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.25;
    if (dashed) ctx.setLineDash([4, 4]);
    ctx.moveTo(Math.round(x) + 0.5, pad.top);
    ctx.lineTo(Math.round(x) + 0.5, h - pad.bottom);
    ctx.stroke();
    ctx.restore();

    if (y !== null) {
        ctx.beginPath();
        ctx.fillStyle = color;
        ctx.arc(x, y, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2;
        ctx.arc(x, y, 4.5, 0, Math.PI * 2);
        ctx.stroke();
    }
}

function getActiveInspectPrice() {
    if (state.hoverPrice !== null) return state.hoverPrice;
    if (state.pinnedPrice !== null) return state.pinnedPrice;
    return state.spot;
}

function drawEmptyNotice(ctx, w, h, colors) {
    ctx.font = `500 14px ${colors.fontSans}`;
    ctx.fillStyle = colors.textMuted;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    let msg = "請在左側新增至少一個選擇權腳位";
    if (state.spot == null) {
        msg =
            state.wsStatus === "error"
                ? "無法連線至本地 WebSocket 報價伺服器，可切回手動模式測試"
                : "等待即時報價連線中...";
    }
    ctx.fillText(msg, w / 2, h / 2);
}

function drawPnlChart(series, colors) {
    const { ctx, width: w, height: h } = setupCanvas(dom.canvases.pnl);
    if (!series || state.legs.length === 0) {
        drawEmptyNotice(ctx, w, h, colors);
        return;
    }

    const pad = { top: 16, right: 16, bottom: 32, left: 66 };
    const { minS, maxS, points } = series;
    const allVals = points.flatMap((p) => [p.t0Pnl, p.expPnl]);
    const bounds = niceBounds(allVals, true);

    drawAxes(ctx, bounds, minS, maxS, pad, w, h, colors, (v) =>
        fmtSignedInt(v),
    );

    const y0 = mapY(0, bounds, pad, h);
    ctx.save();
    ctx.beginPath();
    ctx.strokeStyle = colors.textMuted;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([5, 4]);
    ctx.moveTo(pad.left, Math.round(y0) + 0.5);
    ctx.lineTo(w - pad.right, Math.round(y0) + 0.5);
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(
        pad.left,
        pad.top,
        w - pad.left - pad.right,
        Math.max(0, y0 - pad.top),
    );
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(mapX(points[0].price, minS, maxS, pad, w), y0);
    for (const p of points) {
        ctx.lineTo(
            mapX(p.price, minS, maxS, pad, w),
            mapY(p.t0Pnl, bounds, pad, h),
        );
    }
    ctx.lineTo(mapX(points[points.length - 1].price, minS, maxS, pad, w), y0);
    ctx.closePath();
    ctx.fillStyle = colors.profitSoft;
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(
        pad.left,
        y0,
        w - pad.left - pad.right,
        Math.max(0, h - pad.bottom - y0),
    );
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(mapX(points[0].price, minS, maxS, pad, w), y0);
    for (const p of points) {
        ctx.lineTo(
            mapX(p.price, minS, maxS, pad, w),
            mapY(p.t0Pnl, bounds, pad, h),
        );
    }
    ctx.lineTo(mapX(points[points.length - 1].price, minS, maxS, pad, w), y0);
    ctx.closePath();
    ctx.fillStyle = colors.lossSoft;
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.strokeStyle = colors.textMuted;
    ctx.lineWidth = 1.6;
    ctx.setLineDash([6, 5]);
    points.forEach((p, idx) => {
        const x = mapX(p.price, minS, maxS, pad, w);
        const y = mapY(p.expPnl, bounds, pad, h);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();

    ctx.beginPath();
    ctx.strokeStyle = colors.accent;
    ctx.lineWidth = 2.4;
    points.forEach((p, idx) => {
        const x = mapX(p.price, minS, maxS, pad, w);
        const y = mapY(p.t0Pnl, bounds, pad, h);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    });
    ctx.stroke();

    if (state.spot >= minS && state.spot <= maxS) {
        const spotEval = evaluatePortfolioAt(state.spot);
        drawVerticalMarker(
            ctx,
            mapX(state.spot, minS, maxS, pad, w),
            mapY(spotEval.t0Pnl, bounds, pad, h),
            pad,
            h,
            colors.spot,
            false,
        );
    }

    if (
        state.pinnedPrice !== null &&
        state.pinnedPrice >= minS &&
        state.pinnedPrice <= maxS
    ) {
        const pinEval = evaluatePortfolioAt(state.pinnedPrice);
        drawVerticalMarker(
            ctx,
            mapX(state.pinnedPrice, minS, maxS, pad, w),
            mapY(pinEval.t0Pnl, bounds, pad, h),
            pad,
            h,
            colors.pin,
            true,
        );
    }

    if (
        state.hoverPrice !== null &&
        state.hoverPrice >= minS &&
        state.hoverPrice <= maxS
    ) {
        const hoverEval = evaluatePortfolioAt(state.hoverPrice);
        drawVerticalMarker(
            ctx,
            mapX(state.hoverPrice, minS, maxS, pad, w),
            mapY(hoverEval.t0Pnl, bounds, pad, h),
            pad,
            h,
            colors.accent,
            true,
        );
    }
}

function drawGreekChart(key, series, colors, lineColor, formatY, leftPad = 66) {
    const canvas = dom.canvases[key];
    const { ctx, width: w, height: h } = setupCanvas(canvas);
    if (!series || state.legs.length === 0) {
        drawEmptyNotice(ctx, w, h, colors);
        return;
    }

    const pad = { top: 14, right: 14, bottom: 30, left: leftPad };
    const { minS, maxS, points } = series;
    const values = points.map((p) => (key === "theta" ? p.thetaDaily : p[key]));
    const bounds = niceBounds(values, true);

    drawAxes(ctx, bounds, minS, maxS, pad, w, h, colors, formatY);

    if (bounds.min < 0 && bounds.max > 0) {
        const y0 = mapY(0, bounds, pad, h);
        ctx.save();
        ctx.beginPath();
        ctx.strokeStyle = colors.borderStrong;
        ctx.lineWidth = 1.25;
        ctx.setLineDash([4, 4]);
        ctx.moveTo(pad.left, Math.round(y0) + 0.5);
        ctx.lineTo(w - pad.right, Math.round(y0) + 0.5);
        ctx.stroke();
        ctx.restore();
    }

    ctx.beginPath();
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 2.2;
    points.forEach((p, idx) => {
        const v = key === "theta" ? p.thetaDaily : p[key];
        const x = mapX(p.price, minS, maxS, pad, w);
        const y = mapY(v, bounds, pad, h);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    });
    ctx.stroke();

    if (state.spot >= minS && state.spot <= maxS) {
        const sEval = evaluatePortfolioAt(state.spot);
        const sVal = key === "theta" ? sEval.thetaDaily : sEval[key];
        drawVerticalMarker(
            ctx,
            mapX(state.spot, minS, maxS, pad, w),
            mapY(sVal, bounds, pad, h),
            pad,
            h,
            colors.spot,
            false,
        );
    }

    if (
        state.pinnedPrice !== null &&
        state.pinnedPrice >= minS &&
        state.pinnedPrice <= maxS
    ) {
        const pEval = evaluatePortfolioAt(state.pinnedPrice);
        const pVal = key === "theta" ? pEval.thetaDaily : pEval[key];
        drawVerticalMarker(
            ctx,
            mapX(state.pinnedPrice, minS, maxS, pad, w),
            mapY(pVal, bounds, pad, h),
            pad,
            h,
            colors.pin,
            true,
        );
    }

    if (
        state.hoverPrice !== null &&
        state.hoverPrice >= minS &&
        state.hoverPrice <= maxS
    ) {
        const hEval = evaluatePortfolioAt(state.hoverPrice);
        const hVal = key === "theta" ? hEval.thetaDaily : hEval[key];
        drawVerticalMarker(
            ctx,
            mapX(state.hoverPrice, minS, maxS, pad, w),
            mapY(hVal, bounds, pad, h),
            pad,
            h,
            lineColor,
            true,
        );
    }
}

export function updateChartReadouts() {
    const targetPrice = getActiveInspectPrice();
    if (targetPrice == null || state.legs.length === 0) {
        dom.pnlReadout.textContent =
            state.spot == null ? "等待報價連線" : "尚未建立部位";
        dom.readoutDelta.textContent = "—";
        dom.readoutGamma.textContent = "—";
        dom.readoutTheta.textContent = "—";
        dom.readoutVega.textContent = "—";
        dom.unpinBtn.hidden = state.pinnedPrice === null;
        dom.pinLegend.hidden = state.pinnedPrice === null;
        return;
    }

    const m = evaluatePortfolioAt(targetPrice);
    const label =
        state.hoverPrice !== null
            ? "指標價位"
            : state.pinnedPrice !== null
              ? "鎖定價位"
              : "目前價位";

    dom.pnlReadout.textContent = `${label} ${fmtInt(targetPrice)} · T+0 ${fmtNum(m.t0Pnl, 1, true)} 點 · 到期 ${fmtNum(m.expPnl, 1, true)} 點`;
    dom.readoutDelta.textContent = fmtNum(m.delta, 3, true);
    dom.readoutGamma.textContent = fmtGamma(m.gamma);
    dom.readoutTheta.textContent = fmtNum(m.thetaDaily, 1, true);
    dom.readoutVega.textContent = fmtNum(m.vega, 2, true);

    dom.unpinBtn.hidden = state.pinnedPrice === null;
    dom.pinLegend.hidden = state.pinnedPrice === null;
}

export function renderChartsOnly() {
    const series = state.cachedSeries || computeSeriesData();
    const colors = readCssColors();

    drawPnlChart(series, colors);
    drawGreekChart(
        "delta",
        series,
        colors,
        colors.delta,
        (v) => fmtNum(v, 2),
        58,
    );
    drawGreekChart(
        "gamma",
        series,
        colors,
        colors.gamma,
        (v) => (Math.abs(v) < 1e-7 ? "0" : v.toExponential(1)),
        76,
    );
    drawGreekChart(
        "theta",
        series,
        colors,
        colors.theta,
        (v) => fmtNum(v, 1),
        58,
    );
    drawGreekChart(
        "vega",
        series,
        colors,
        colors.vega,
        (v) => fmtNum(v, 1),
        58,
    );

    updateChartReadouts();
}

export function scheduleChartRedraw() {
    if (state.rafPending) return;
    state.rafPending = true;
    window.requestAnimationFrame(() => {
        state.rafPending = false;
        renderChartsOnly();
    });
}

export function attachChartInteractions(key, leftPad, onPinChange) {
    const canvas = dom.canvases[key];

    const getPriceFromPointer = (ev) => {
        if (!state.cachedSeries) return null;
        const rect = canvas.getBoundingClientRect();
        const padRight = key === "pnl" ? 16 : 14;
        const usableW = Math.max(1, rect.width - leftPad - padRight);
        const x = Math.min(
            Math.max(ev.clientX - rect.left - leftPad, 0),
            usableW,
        );
        const { minS, maxS } = state.cachedSeries;
        return Math.round(minS + (x / usableW) * (maxS - minS));
    };

    canvas.addEventListener("pointermove", (ev) => {
        const p = getPriceFromPointer(ev);
        if (p !== null && p !== state.hoverPrice) {
            state.hoverPrice = p;
            scheduleChartRedraw();
        }
    });

    canvas.addEventListener("pointerleave", () => {
        if (state.hoverPrice !== null) {
            state.hoverPrice = null;
            scheduleChartRedraw();
        }
    });

    canvas.addEventListener("click", (ev) => {
        const p = getPriceFromPointer(ev);
        if (p === null) return;
        state.pinnedPrice =
            state.pinnedPrice !== null && Math.abs(state.pinnedPrice - p) < 25
                ? null
                : p;
        if (onPinChange) onPinChange();
        scheduleChartRedraw();
    });
}
