"use strict";

import { scheduleChartRedraw } from "./charts.js";
import { MAX_TICKS, WS_URL, dom, state } from "./config.js";
import { fmtPayloadTime, normalizeDeliveryDate } from "./format.js";
import {
    buildStrategyLegs,
    computeSeriesData,
    recalcAllIVs,
} from "./portfolio.js";
import {
    renderKPIs,
    renderMasthead,
    renderMatrix,
    syncLegDisplaysInPlace,
    updateAllVisuals,
} from "./ui.js";

/* =====================================================================
 * Real-Time WebSocket Feed, Subscription Sync & Time-Decay Timer
 * ===================================================================== */
export function sendSubscriptionToWS() {
    if (state.subDebounceTimer !== null) {
        window.clearTimeout(state.subDebounceTimer);
        state.subDebounceTimer = null;
    }
    if (!state.wsConn || state.wsConn.readyState !== WebSocket.OPEN) return;

    const seen = new Set();
    const contracts = [];
    for (const l of state.legs) {
        const strike = Math.round(Number(l.strike));
        if (!Number.isFinite(strike) || strike <= 0) continue;
        const key = `${l.type}_${strike}`;
        if (seen.has(key)) continue;
        seen.add(key);
        contracts.push({ type: l.type, strike });
    }

    state.wsConn.send(JSON.stringify({ action: "subscribe", contracts }));
}

export function scheduleSubscriptionToWS() {
    if (state.subDebounceTimer !== null) {
        window.clearTimeout(state.subDebounceTimer);
    }
    state.subDebounceTimer = window.setTimeout(() => {
        sendSubscriptionToWS();
    }, 250);
}
function mergeIncomingTicks(tickList) {
    if (!Array.isArray(tickList) || tickList.length === 0) return;

    for (const t of tickList) {
        if (!t) continue;
        const seq = Number(t.seq);
        const price = Number(t.price);
        if (!Number.isFinite(seq) || seq <= state.lastTickSeq) continue;
        if (!Number.isFinite(price) || price <= 0) continue;

        const prevPrice = state.ticks.length > 0 ? state.ticks[0].price : price;

        state.ticks.unshift({
            seq,
            time: t.time || fmtPayloadTime(t.datetime),
            price,
            delta: price - prevPrice,
            vol: t.volume != null ? Number(t.volume) : null,
            totalVol: t.total_volume != null ? Number(t.total_volume) : null,
        });
        state.lastTickSeq = seq;
        if (t.time) state.lastTickTime = t.time;
    }

    while (state.ticks.length > MAX_TICKS) state.ticks.pop();
}

function scheduleTickRender(payload) {
    if (!state.pendingPayload) {
        state.pendingPayload = {
            ...payload,
            quotes: payload.quotes ? { ...payload.quotes } : undefined,
            ticks: Array.isArray(payload.ticks)
                ? [...payload.ticks]
                : undefined,
            new_ticks: Array.isArray(payload.new_ticks)
                ? [...payload.new_ticks]
                : [],
        };
    } else {
        const prev = state.pendingPayload;
        const prevQuotes = prev.quotes || {};
        state.pendingPayload = {
            ...prev,
            ...payload,
            quotes: payload.quotes
                ? { ...prevQuotes, ...payload.quotes }
                : prev.quotes,
            ticks: Array.isArray(payload.ticks)
                ? [...payload.ticks]
                : prev.ticks,
            new_ticks: Array.isArray(payload.new_ticks)
                ? prev.new_ticks.concat(payload.new_ticks)
                : prev.new_ticks,
        };
    }

    if (state.wsRafPending) return;
    state.wsRafPending = true;

    window.requestAnimationFrame(() => {
        state.wsRafPending = false;
        const next = state.pendingPayload;
        state.pendingPayload = null;
        if (next) applyIncomingTick(next);
    });
}

function applyIncomingTick(payload) {
    if (Array.isArray(payload.strikes) && payload.strikes.length > 0) {
        state.apiStrikes = payload.strikes.map(Number).filter(Number.isFinite);
    }

    if (payload.delivery_date) {
        const normalized = normalizeDeliveryDate(payload.delivery_date);
        if (normalized) {
            state.settlementDate = normalized;
            state.hasApiDeliveryDate = true;
        }
    }

    if (payload.quotes && typeof payload.quotes === "object") {
        Object.assign(state.wsQuotes, payload.quotes);
    }

    const prevSpot = state.spot;
    const incomingSpot = payload.spot != null ? Number(payload.spot) : null;
    const validSpot =
        incomingSpot != null &&
        Number.isFinite(incomingSpot) &&
        incomingSpot > 0;

    if (validSpot) {
        state.spot = incomingSpot;
    }

    if (
        payload.prev_close != null &&
        Number.isFinite(Number(payload.prev_close))
    ) {
        state.prevClose = Number(payload.prev_close);
    } else if (
        payload.reference != null &&
        Number.isFinite(Number(payload.reference))
    ) {
        state.prevClose = Number(payload.reference);
    } else if (state.prevClose == null && validSpot) {
        state.prevClose = state.spot;
    }

    const hasServerTickFeed =
        payload.type === "snapshot" ||
        payload.type === "update" ||
        Array.isArray(payload.ticks) ||
        Array.isArray(payload.new_ticks);

    if (hasServerTickFeed) {
        // 先套用 snapshot 的 ticks，再套用 update 的 new_ticks（seq 去重）
        mergeIncomingTicks(payload.ticks);
        mergeIncomingTicks(payload.new_ticks);
        if (payload.spot_time) {
            state.lastTickTime = payload.spot_time;
        } else if (payload.ts != null && !state.lastTickTime) {
            state.lastTickTime = fmtPayloadTime(payload.ts);
        }
        state.lastTickRawTs = payload.ts ?? state.lastTickRawTs;
    } else {
        // Fallback for legacy payloads without ticks / new_ticks
        const tickTime = fmtPayloadTime(payload.ts);
        const shouldPushTick =
            validSpot &&
            (state.ticks.length === 0 ||
                payload.ts !== state.lastTickRawTs ||
                state.spot !== prevSpot);

        if (shouldPushTick) {
            const move = prevSpot != null ? state.spot - prevSpot : 0;
            const vol = payload.vol ?? payload.volume ?? null;
            const totalVol = payload.total_vol ?? payload.totalVol ?? null;

            state.ticks.unshift({
                time: tickTime,
                price: state.spot,
                delta: move,
                vol: vol != null ? Number(vol) : null,
                totalVol: totalVol != null ? Number(totalVol) : null,
            });
            if (state.ticks.length > MAX_TICKS) state.ticks.pop();
            state.lastTickTime = tickTime;
            state.lastTickRawTs = payload.ts ?? null;
        }
    }

    if (validSpot) {
        if (!state.hasInitLiveLegs) {
            state.anchorSpot = Math.round(state.spot / 500) * 500;
        } else {
            const halfSpan = state.anchorSpot * state.priceRangePct;
            if (Math.abs(state.spot - state.anchorSpot) > halfSpan * 0.35) {
                state.anchorSpot = Math.round(state.spot / 500) * 500;
            }
        }
    }

    /* 首次收到真實現貨價後，自動依實際 ATM 與履約價清單建立預設策略並訂閱 */
    let rebuiltLegs = false;
    if (!state.hasInitLiveLegs && state.spot != null) {
        state.hasInitLiveLegs = true;
        if (state.legs.length === 0) {
            const presetKey = dom.strategyPreset?.value || "short-put";
            state.legs = buildStrategyLegs(presetKey, true);
            rebuiltLegs = true;
        }
        sendSubscriptionToWS();
    }

    if (payload.quotes) {
        for (const leg of state.legs) {
            const key = `${leg.type}_${Math.round(Number(leg.strike))}`;
            const rawQuote = payload.quotes[key];
            if (rawQuote != null && Number.isFinite(Number(rawQuote))) {
                leg.market = Number(rawQuote);
                if (leg.autoFillEntry && (!leg.entry || leg.entry === 0)) {
                    leg.entry = leg.market;
                    leg.autoFillEntry = false;
                }
            }
        }
    }

    recalcAllIVs();
    updateAllVisuals(!rebuiltLegs);
}

export function disconnectWebSocket() {
    if (state.subDebounceTimer !== null) {
        window.clearTimeout(state.subDebounceTimer);
        state.subDebounceTimer = null;
    }
    if (state.wsConn) {
        const ws = state.wsConn;
        state.wsConn = null;
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
    }
    state.wsStatus = "closed";
}

export function connectWebSocket() {
    disconnectWebSocket();
    state.wsStatus = "connecting";
    renderMasthead();

    let ws;
    try {
        ws = new WebSocket(WS_URL);
    } catch (err) {
        console.error("WebSocket URL 初始化失敗:", err);
        state.wsStatus = "error";
        renderMasthead();
        return;
    }

    state.wsConn = ws;

    ws.onopen = () => {
        if (state.wsConn !== ws) return;
        state.wsStatus = "open";
        state.ticks = [];
        state.lastTickSeq = 0;
        renderMasthead();
        sendSubscriptionToWS();
    };

    ws.onmessage = (evt) => {
        if (state.wsConn !== ws) return;
        try {
            const payload = JSON.parse(evt.data);
            scheduleTickRender(payload);
        } catch (err) {
            console.warn("無法解析 WebSocket 報價:", err, evt.data);
        }
    };

    ws.onerror = (err) => {
        if (state.wsConn !== ws) return;
        console.warn(
            "WebSocket 連線錯誤，請確認本地 Python 後端已啟動:",
            WS_URL,
            err,
        );
        state.wsStatus = "error";
        renderMasthead();
    };

    ws.onclose = () => {
        if (state.wsConn !== ws) return;
        state.wsConn = null;
        if (state.wsStatus !== "error") {
            state.wsStatus = "closed";
        }
        renderMasthead();
    };
}

export function startTimeDecayTimer() {
    if (state.timeTimer !== null) window.clearInterval(state.timeTimer);
    state.timeTimer = window.setInterval(() => {
        if (state.spot != null && state.legs.length > 0) {
            recalcAllIVs();
            renderMasthead();
            syncLegDisplaysInPlace();
            renderKPIs();
            const series = computeSeriesData();
            renderMatrix(series);
            scheduleChartRedraw();
        } else {
            renderMasthead();
        }
    }, 1000);
}
