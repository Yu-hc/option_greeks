"use strict";

/* =====================================================================
 * Configuration, Constants, Shared State & DOM References
 * ===================================================================== */
const wsProtocol = location.protocol === "https:" ? "wss:" : "ws:";
export const WS_URL = `${wsProtocol}//${location.host}/ws/quotes`;
export const MAX_TICKS = 60;
export const TRADING_DAYS_PER_YEAR = 252;
export const TRADING_HOURS_PER_DAY = 19; // 台指期日盤 5 小時 + 夜盤 14 小時
export const SAMPLE_COUNT = 121;
export const DEFAULT_IV_FALLBACK = 0.35;
export const FALLBACK_MANUAL_SPOT = 39640;
export const FALLBACK_MANUAL_PREV_CLOSE = 39455;

export const state = {
    mode: "sim", // 'sim' = 即時 WebSocket | 'manual' = 離線手動
    palette: "intl", // 'intl' | 'tw'
    wsStatus: "idle", // 'idle' | 'connecting' | 'open' | 'error' | 'closed'
    wsConn: null,
    pendingPayload: null,
    wsRafPending: false,
    subDebounceTimer: null,
    timeTimer: null,
    prevClose: null,
    spot: null,
    lastTickTime: "",
    lastTickRawTs: null,
    settlementDate: "2027-01-20",
    hasApiDeliveryDate: false,
    apiStrikes: [],
    wsQuotes: {},
    hasInitLiveLegs: false,
    riskFreePct: 1.5,
    ivOffsetPct: 0,
    marginPoints: 1000,
    multiplier: 50,
    priceRangePct: 0.08,
    anchorSpot: 39500, // 鎖定 X 軸中心避免每筆 Tick 抖動
    hoverPrice: null,
    pinnedPrice: null,
    nextLegId: 1,
    legs: [],
    ticks: [],
    rafPending: false,
    cachedSeries: null,
    cachedMatrixRows: [],
    lastTickTime: "",
    lastTickRawTs: null,
    lastTickSeq: 0,
};

/* DOM references (matches new app_.js interface 1:1) */
export const dom = {
    masthead: document.getElementById("masthead"),
    spotDisplay: document.getElementById("spot-display"),
    spotInput: document.getElementById("spot-input"),
    spotChange: document.getElementById("spot-change"),
    tickTime: document.getElementById("tick-time"),
    settlementDate: document.getElementById("settlement-date"),
    daysLeft: document.getElementById("days-left"),
    modeButtons: document.querySelectorAll("[data-mode]"),
    paletteButtons: document.querySelectorAll("[data-palette]"),
    rangeButtons: document.querySelectorAll("[data-range]"),
    strategyPreset: document.getElementById("strategy-preset"),
    applyPreset: document.getElementById("apply-preset"),
    legsList: document.getElementById("legs-list"),
    addLeg: document.getElementById("add-leg"),
    ivOffset: document.getElementById("iv-offset"),
    ivOffsetValue: document.getElementById("iv-offset-value"),
    resetIv: document.getElementById("reset-iv"),
    marginPoints: document.getElementById("margin-points"),
    riskFree: document.getElementById("risk-free"),
    multiplier: document.getElementById("multiplier"),
    marginRoi: document.getElementById("margin-roi"),
    tickTbody: document.getElementById("tick-tbody"),
    kpiCredit: document.getElementById("kpi-credit"),
    kpiCreditTwd: document.getElementById("kpi-credit-twd"),
    kpiPnl: document.getElementById("kpi-pnl"),
    kpiPnlTwd: document.getElementById("kpi-pnl-twd"),
    kpiDelta: document.getElementById("kpi-delta"),
    kpiGamma: document.getElementById("kpi-gamma"),
    kpiTheta: document.getElementById("kpi-theta"),
    kpiThetaHour: document.getElementById("kpi-theta-hour"),
    kpiVega: document.getElementById("kpi-vega"),
    pnlReadout: document.getElementById("pnl-readout"),
    readoutDelta: document.getElementById("readout-delta"),
    readoutGamma: document.getElementById("readout-gamma"),
    readoutTheta: document.getElementById("readout-theta"),
    readoutVega: document.getElementById("readout-vega"),
    unpinBtn: document.getElementById("unpin-btn"),
    pinLegend: document.getElementById("pin-legend"),
    matrixCaption: document.getElementById("matrix-caption"),
    matrixTbody: document.getElementById("matrix-tbody"),
    copyCsv: document.getElementById("copy-csv"),
    /* Optional legacy time-basis controls if ever added back */
    timeBasis: document.getElementById("timeBasis"),
    exactTVal: document.getElementById("exactTVal"),
    exactHoursVal: document.getElementById("exactHoursVal"),
    canvases: {
        pnl: document.getElementById("chart-pnl"),
        delta: document.getElementById("chart-delta"),
        gamma: document.getElementById("chart-gamma"),
        theta: document.getElementById("chart-theta"),
        vega: document.getElementById("chart-vega"),
    },
};

/* 同時相容新介面 (app_.js) 與舊版 (app.js) 的策略鍵名 */
export const STRATEGY_DEFS = {
    "short-put": [{ type: "P", side: "S", offset: 0, sigma: 0.35, slip: -20 }],
    "bull-put": [
        { type: "P", side: "S", offset: 0, sigma: 0.34, slip: -20 },
        { type: "P", side: "B", offset: -1000, sigma: 0.36, slip: 10 },
    ],
    "bear-call": [
        { type: "C", side: "S", offset: 0, sigma: 0.33, slip: -15 },
        { type: "C", side: "B", offset: 1000, sigma: 0.35, slip: 10 },
    ],
    "short-straddle": [
        { type: "C", side: "S", offset: 0, sigma: 0.34, slip: 25 },
        { type: "P", side: "S", offset: 0, sigma: 0.35, slip: -15 },
    ],
    "short-strangle": [
        { type: "C", side: "S", offset: 1200, sigma: 0.33, slip: 20 },
        { type: "P", side: "S", offset: -1200, sigma: 0.36, slip: 15 },
    ],
    "iron-condor": [
        { type: "P", side: "B", offset: -2000, sigma: 0.39, slip: 5 },
        { type: "P", side: "S", offset: -1000, sigma: 0.36, slip: -15 },
        { type: "C", side: "S", offset: 1000, sigma: 0.33, slip: -10 },
        { type: "C", side: "B", offset: 2000, sigma: 0.35, slip: 5 },
    ],
    /* Legacy app.js strategy keys */
    bull_put_49000_48000: [
        { type: "P", side: "S", fixedStrike: 36000, sigma: 0.34, slip: 0 },
        { type: "P", side: "B", fixedStrike: 35000, sigma: 0.36, slip: 0 },
    ],
    bull_call_spread: [
        { type: "C", side: "B", offset: -300, sigma: 0.34, slip: 0 },
        { type: "C", side: "S", offset: 300, sigma: 0.33, slip: 0 },
    ],
    bear_put_spread: [
        { type: "P", side: "B", offset: 300, sigma: 0.35, slip: 0 },
        { type: "P", side: "S", offset: -300, sigma: 0.36, slip: 0 },
    ],
    long_straddle: [
        { type: "C", side: "B", offset: 0, sigma: 0.34, slip: 0 },
        { type: "P", side: "B", offset: 0, sigma: 0.35, slip: 0 },
    ],
    short_straddle: [
        { type: "C", side: "S", offset: 0, sigma: 0.34, slip: 0 },
        { type: "P", side: "S", offset: 0, sigma: 0.35, slip: 0 },
    ],
    long_strangle: [
        { type: "C", side: "B", offset: 400, sigma: 0.33, slip: 0 },
        { type: "P", side: "B", offset: -400, sigma: 0.36, slip: 0 },
    ],
    short_strangle: [
        { type: "C", side: "S", offset: 400, sigma: 0.33, slip: 0 },
        { type: "P", side: "S", offset: -400, sigma: 0.36, slip: 0 },
    ],
    calendar_spread: [
        { type: "C", side: "S", offset: 0, sigma: 0.34, slip: 0 },
        { type: "C", side: "B", offset: 0, sigma: 0.34, slip: 0 },
    ],
    iron_condor: [
        { type: "P", side: "B", offset: -1000, sigma: 0.37, slip: 0 },
        { type: "P", side: "S", offset: -500, sigma: 0.35, slip: 0 },
        { type: "C", side: "S", offset: 500, sigma: 0.33, slip: 0 },
        { type: "C", side: "B", offset: 1000, sigma: 0.35, slip: 0 },
    ],
    iron_butterfly: [
        { type: "P", side: "B", offset: -600, sigma: 0.37, slip: 0 },
        { type: "P", side: "S", offset: 0, sigma: 0.35, slip: 0 },
        { type: "C", side: "S", offset: 0, sigma: 0.34, slip: 0 },
        { type: "C", side: "B", offset: 600, sigma: 0.35, slip: 0 },
    ],
};
