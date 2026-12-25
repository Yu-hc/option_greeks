"use strict";

import { attachChartInteractions, scheduleChartRedraw } from "./charts.js";
import {
    DEFAULT_IV_FALLBACK,
    FALLBACK_MANUAL_PREV_CLOSE,
    FALLBACK_MANUAL_SPOT,
    dom,
    state,
} from "./config.js";
import { normalizeDeliveryDate } from "./format.js";
import { bsPrice } from "./math.js";
import {
    buildStrategyLegs,
    computeSeriesData,
    createLeg,
    getExactTimeParams,
    recalcAllIVs,
    recalcLegIVFromMarket,
    snapToRealStrike,
} from "./portfolio.js";
import {
    exportMatrixCsv,
    renderKPIs,
    renderMasthead,
    renderMatrix,
    renderTicks,
    syncLegDisplaysInPlace,
    updateAllVisuals,
} from "./ui.js";
import {
    connectWebSocket,
    disconnectWebSocket,
    scheduleSubscriptionToWS,
    sendSubscriptionToWS,
    startTimeDecayTimer,
} from "./ws.js";

/* =====================================================================
 * Event Binding & Application Entry Point
 * ===================================================================== */
function bindEvents() {
    window.addEventListener(
        "scroll",
        () => {
            dom.masthead.classList.toggle("is-scrolled", window.scrollY > 4);
        },
        { passive: true },
    );

    window.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape" && state.pinnedPrice !== null) {
            state.pinnedPrice = null;
            renderMatrix(state.cachedSeries || computeSeriesData());
            scheduleChartRedraw();
        }
    });

    /* Mode switch: 'sim' = 即時 WebSocket, 'manual' = 離線手動 */
    dom.modeButtons.forEach((btn) => {
        btn.addEventListener("click", () => {
            const nextMode = btn.dataset.mode;
            if (nextMode === "sim") {
                state.mode = "sim";
                if (!state.wsConn || state.wsConn.readyState > WebSocket.OPEN) {
                    connectWebSocket();
                } else {
                    renderMasthead();
                }
                return;
            }

            state.mode = "manual";
            disconnectWebSocket();
            if (state.spot == null) {
                state.spot = FALLBACK_MANUAL_SPOT;
                state.prevClose = FALLBACK_MANUAL_PREV_CLOSE;
                state.anchorSpot = Math.round(state.spot / 500) * 500;
            }
            if (state.legs.length === 0) {
                state.legs = buildStrategyLegs(
                    dom.strategyPreset?.value || "short-put",
                    false,
                );
                updateAllVisuals(false);
                return;
            }
            updateAllVisuals(true);
        });
    });

    /* Palette switch (intl / tw) */
    dom.paletteButtons.forEach((btn) => {
        btn.addEventListener("click", () => {
            state.palette = btn.dataset.palette;
            document.documentElement.setAttribute(
                "data-palette",
                state.palette,
            );
            renderMasthead();
            renderTicks();
            renderKPIs();
            renderMatrix(state.cachedSeries || computeSeriesData());
            scheduleChartRedraw();
        });
    });

    /* Range selector */
    dom.rangeButtons.forEach((btn) => {
        btn.addEventListener("click", () => {
            state.priceRangePct = Number(btn.dataset.range);
            if (state.spot != null) {
                state.anchorSpot = Math.round(state.spot / 500) * 500;
            }
            updateAllVisuals(true);
        });
    });

    /* Manual spot input */
    dom.spotInput.addEventListener("input", () => {
        const val = Number(dom.spotInput.value);
        if (!Number.isFinite(val) || val < 1000) return;
        state.spot = Math.round(val);
        if (state.prevClose == null) state.prevClose = state.spot;
        state.anchorSpot = Math.round(state.spot / 500) * 500;
        recalcAllIVs();
        updateAllVisuals(true);
    });

    /* Settlement date */
    dom.settlementDate.addEventListener("change", () => {
        const normalized = normalizeDeliveryDate(dom.settlementDate.value);
        if (!normalized) return;
        state.settlementDate = normalized;
        recalcAllIVs();
        updateAllVisuals(true);
    });

    if (dom.timeBasis) {
        dom.timeBasis.addEventListener("change", () => {
            recalcAllIVs();
            updateAllVisuals(true);
        });
    }

    /* Strategy preset */
    dom.applyPreset.addEventListener("click", () => {
        const key = dom.strategyPreset.value;
        if (!key) return;
        if (state.spot == null) {
            if (state.mode === "sim") return;
            state.spot = FALLBACK_MANUAL_SPOT;
            state.prevClose = FALLBACK_MANUAL_PREV_CLOSE;
        }
        state.legs = buildStrategyLegs(key, state.mode === "sim");
        state.pinnedPrice = null;
        state.anchorSpot = Math.round(state.spot / 500) * 500;
        updateAllVisuals(false);
        if (state.mode === "sim") sendSubscriptionToWS();
    });

    /* Add leg */
    dom.addLeg.addEventListener("click", () => {
        if (state.spot == null && state.mode === "manual") {
            state.spot = FALLBACK_MANUAL_SPOT;
            state.prevClose = FALLBACK_MANUAL_PREV_CLOSE;
            state.anchorSpot = Math.round(state.spot / 500) * 500;
        }
        const baseSpot = state.spot ?? FALLBACK_MANUAL_SPOT;
        const strike = snapToRealStrike(Math.round(baseSpot / 100) * 100);
        const isLive = state.mode === "sim";

        if (isLive) {
            const cached = state.wsQuotes[`P_${strike}`];
            const hasCached = cached != null && Number.isFinite(Number(cached));
            const price = hasCached ? Number(cached) : 0;
            state.legs.push(
                createLeg({
                    type: "P",
                    side: "S",
                    qty: 1,
                    strike,
                    entry: price,
                    market: price,
                    autoFillEntry: !hasCached,
                }),
            );
            updateAllVisuals(false);
            sendSubscriptionToWS();
            return;
        }

        const { T } = getExactTimeParams();
        const r = state.riskFreePct / 100;
        const est = Math.max(
            1,
            Math.round(
                bsPrice(baseSpot, strike, T, r, DEFAULT_IV_FALLBACK, "P") * 2,
            ) / 2,
        );
        state.legs.push(
            createLeg({
                type: "P",
                side: "S",
                qty: 1,
                strike,
                entry: est,
                market: est,
                autoFillEntry: false,
            }),
        );
        updateAllVisuals(false);
    });

    /* Delegated leg remove handler */
    dom.legsList.addEventListener("click", (ev) => {
        const btn = ev.target.closest('[data-action="remove"]');
        if (!btn) return;
        const row = btn.closest("[data-leg-id]");
        if (!row) return;
        const id = Number(row.dataset.legId);
        state.legs = state.legs.filter((l) => l.id !== id);
        updateAllVisuals(false);
        if (state.mode === "sim") sendSubscriptionToWS();
    });

    /* Delegated leg input handler */
    dom.legsList.addEventListener("input", (ev) => {
        const target = ev.target;
        const field = target.dataset.field;
        if (!field) return;
        const row = target.closest("[data-leg-id]");
        if (!row) return;
        const leg = state.legs.find((l) => l.id === Number(row.dataset.legId));
        if (!leg) return;

        if (field === "type" || field === "side") {
            leg[field] = target.value;
            if (field === "type") {
                if (state.mode === "sim") {
                    const cached =
                        state.wsQuotes[
                            `${leg.type}_${Math.round(Number(leg.strike))}`
                        ];
                    if (cached != null && Number.isFinite(Number(cached))) {
                        leg.market = Number(cached);
                    }
                    scheduleSubscriptionToWS();
                }
                recalcLegIVFromMarket(leg);
            }
        } else {
            const num = Number(target.value);
            if (!Number.isFinite(num) || num < 0) return;
            if (field === "qty") {
                leg.qty = Math.max(0, Math.round(num));
            } else if (field === "entry") {
                leg.entry = num;
                leg.autoFillEntry = false;
            } else if (field === "market") {
                leg.market = num;
                recalcLegIVFromMarket(leg);
            } else if (field === "strike") {
                leg.strike = num;
                if (state.mode === "sim" && num >= 1000) {
                    const cached =
                        state.wsQuotes[`${leg.type}_${Math.round(num)}`];
                    if (cached != null && Number.isFinite(Number(cached))) {
                        leg.market = Number(cached);
                    }
                    scheduleSubscriptionToWS();
                }
                recalcLegIVFromMarket(leg);
            }
        }

        syncLegDisplaysInPlace();
        renderKPIs();
        const series = computeSeriesData();
        renderMatrix(series);
        scheduleChartRedraw();
    });

    /* Flush subscription immediately when strike/type selection completes */
    dom.legsList.addEventListener("change", (ev) => {
        const field = ev.target.dataset?.field;
        if (state.mode === "sim" && (field === "type" || field === "strike")) {
            sendSubscriptionToWS();
        }
    });

    /* IV offset slider */
    dom.ivOffset.addEventListener("input", () => {
        state.ivOffsetPct = Number(dom.ivOffset.value);
        syncLegDisplaysInPlace();
        renderKPIs();
        const series = computeSeriesData();
        renderMatrix(series);
        scheduleChartRedraw();
    });

    dom.resetIv.addEventListener("click", () => {
        state.ivOffsetPct = 0;
        dom.ivOffset.value = "0";
        syncLegDisplaysInPlace();
        renderKPIs();
        const series = computeSeriesData();
        renderMatrix(series);
        scheduleChartRedraw();
    });

    /* Account & model params */
    dom.marginPoints.addEventListener("input", () => {
        const v = Number(dom.marginPoints.value);
        if (Number.isFinite(v) && v > 0) {
            state.marginPoints = v;
            renderKPIs();
        }
    });

    dom.riskFree.addEventListener("input", () => {
        const v = Number(dom.riskFree.value);
        if (Number.isFinite(v) && v >= 0) {
            state.riskFreePct = v;
            recalcAllIVs();
            syncLegDisplaysInPlace();
            renderKPIs();
            renderMatrix(computeSeriesData());
            scheduleChartRedraw();
        }
    });

    dom.multiplier.addEventListener("input", () => {
        const v = Number(dom.multiplier.value);
        if (Number.isFinite(v) && v > 0) {
            state.multiplier = v;
            renderKPIs();
            renderMatrix(state.cachedSeries || computeSeriesData());
        }
    });

    /* Click tick row or matrix row to pin price */
    dom.tickTbody.addEventListener("click", (ev) => {
        const tr = ev.target.closest("tr[data-price]");
        if (!tr) return;
        state.pinnedPrice = Number(tr.dataset.price);
        renderMatrix(state.cachedSeries || computeSeriesData());
        scheduleChartRedraw();
    });

    dom.matrixTbody.addEventListener("click", (ev) => {
        const tr = ev.target.closest("tr[data-price]");
        if (!tr) return;
        const p = Number(tr.dataset.price);
        state.pinnedPrice = state.pinnedPrice === p ? null : p;
        renderMatrix(state.cachedSeries || computeSeriesData());
        scheduleChartRedraw();
    });

    dom.unpinBtn.addEventListener("click", () => {
        state.pinnedPrice = null;
        renderMatrix(state.cachedSeries || computeSeriesData());
        scheduleChartRedraw();
    });

    dom.copyCsv.addEventListener("click", exportMatrixCsv);

    /* Synchronized crosshair across all 5 charts */
    const syncMatrixOnPin = () =>
        renderMatrix(state.cachedSeries || computeSeriesData());
    attachChartInteractions("pnl", 66, syncMatrixOnPin);
    attachChartInteractions("delta", 58, syncMatrixOnPin);
    attachChartInteractions("gamma", 76, syncMatrixOnPin);
    attachChartInteractions("theta", 58, syncMatrixOnPin);
    attachChartInteractions("vega", 58, syncMatrixOnPin);

    /* Responsive HiDPI resize */
    const ro = new ResizeObserver(() => scheduleChartRedraw());
    Object.values(dom.canvases).forEach((c) => {
        if (c && c.parentElement) ro.observe(c.parentElement);
    });
}

function init() {
    bindEvents();
    updateAllVisuals(false);
    connectWebSocket();
    startTimeDecayTimer();
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
} else {
    init();
}
