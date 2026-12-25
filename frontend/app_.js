(() => {
  'use strict';

  /* =====================================================================
   * 1. Configuration & State
   * ===================================================================== */
  const WS_URL = 'ws://127.0.0.1:8000/ws/quotes';
  const MAX_TICKS = 60;
  const TRADING_DAYS_PER_YEAR = 252;
  const TRADING_HOURS_PER_DAY = 19; // 台指期日盤 5 小時 + 夜盤 14 小時
  const SAMPLE_COUNT = 121;
  const DEFAULT_IV_FALLBACK = 0.35;
  const FALLBACK_MANUAL_SPOT = 39640;
  const FALLBACK_MANUAL_PREV_CLOSE = 39455;

  const state = {
    mode: 'sim',              // 'sim' = 即時 WebSocket | 'manual' = 離線手動
    palette: 'intl',          // 'intl' | 'tw'
    wsStatus: 'idle',         // 'idle' | 'connecting' | 'open' | 'error' | 'closed'
    wsConn: null,
    pendingPayload: null,
    wsRafPending: false,
    subDebounceTimer: null,
    timeTimer: null,
    prevClose: null,
    spot: null,
    lastTickTime: '',
    lastTickRawTs: null,
    settlementDate: '2027-01-20',
    hasApiDeliveryDate: false,
    apiStrikes: [],
    wsQuotes: {},
    hasInitLiveLegs: false,
    riskFreePct: 1.5,
    ivOffsetPct: 0,
    marginPoints: 1000,
    multiplier: 50,
    priceRangePct: 0.08,
    anchorSpot: 39500,        // 鎖定 X 軸中心避免每筆 Tick 抖動
    hoverPrice: null,
    pinnedPrice: null,
    nextLegId: 1,
    legs: [],
    ticks: [],
    rafPending: false,
    cachedSeries: null,
    cachedMatrixRows: [],
  };

  /* DOM references (matches new app_.js interface 1:1) */
  const dom = {
    masthead: document.getElementById('masthead'),
    spotDisplay: document.getElementById('spot-display'),
    spotInput: document.getElementById('spot-input'),
    spotChange: document.getElementById('spot-change'),
    tickTime: document.getElementById('tick-time'),
    settlementDate: document.getElementById('settlement-date'),
    daysLeft: document.getElementById('days-left'),
    modeButtons: document.querySelectorAll('[data-mode]'),
    paletteButtons: document.querySelectorAll('[data-palette]'),
    rangeButtons: document.querySelectorAll('[data-range]'),
    strategyPreset: document.getElementById('strategy-preset'),
    applyPreset: document.getElementById('apply-preset'),
    legsList: document.getElementById('legs-list'),
    addLeg: document.getElementById('add-leg'),
    ivOffset: document.getElementById('iv-offset'),
    ivOffsetValue: document.getElementById('iv-offset-value'),
    resetIv: document.getElementById('reset-iv'),
    marginPoints: document.getElementById('margin-points'),
    riskFree: document.getElementById('risk-free'),
    multiplier: document.getElementById('multiplier'),
    marginRoi: document.getElementById('margin-roi'),
    tickTbody: document.getElementById('tick-tbody'),
    kpiCredit: document.getElementById('kpi-credit'),
    kpiCreditTwd: document.getElementById('kpi-credit-twd'),
    kpiPnl: document.getElementById('kpi-pnl'),
    kpiPnlTwd: document.getElementById('kpi-pnl-twd'),
    kpiDelta: document.getElementById('kpi-delta'),
    kpiGamma: document.getElementById('kpi-gamma'),
    kpiTheta: document.getElementById('kpi-theta'),
    kpiThetaHour: document.getElementById('kpi-theta-hour'),
    kpiVega: document.getElementById('kpi-vega'),
    pnlReadout: document.getElementById('pnl-readout'),
    readoutDelta: document.getElementById('readout-delta'),
    readoutGamma: document.getElementById('readout-gamma'),
    readoutTheta: document.getElementById('readout-theta'),
    readoutVega: document.getElementById('readout-vega'),
    unpinBtn: document.getElementById('unpin-btn'),
    pinLegend: document.getElementById('pin-legend'),
    matrixCaption: document.getElementById('matrix-caption'),
    matrixTbody: document.getElementById('matrix-tbody'),
    copyCsv: document.getElementById('copy-csv'),
    /* Optional legacy time-basis controls if ever added back */
    timeBasis: document.getElementById('timeBasis'),
    exactTVal: document.getElementById('exactTVal'),
    exactHoursVal: document.getElementById('exactHoursVal'),
    canvases: {
      pnl: document.getElementById('chart-pnl'),
      delta: document.getElementById('chart-delta'),
      gamma: document.getElementById('chart-gamma'),
      theta: document.getElementById('chart-theta'),
      vega: document.getElementById('chart-vega'),
    },
  };

  /* =====================================================================
   * 2. Black-Scholes Pricing, Continuous Time & IV Solver
   * ===================================================================== */
  const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

  function normPDF(x) {
    return INV_SQRT_2PI * Math.exp(-0.5 * x * x);
  }

  /* Abramowitz & Stegun 7.1.26 approximation */
  function normCDF(x) {
    const sign = x < 0 ? -1 : 1;
    const absX = Math.abs(x) / Math.SQRT2;
    const t = 1 / (1 + 0.3275911 * absX);
    const a1 = 0.254829592;
    const a2 = -0.284496736;
    const a3 = 1.421413741;
    const a4 = -1.453152027;
    const a5 = 1.061405429;
    const poly = (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t);
    const erf = 1 - poly * Math.exp(-absX * absX);
    return 0.5 * (1 + sign * erf);
  }

  function normalizeDeliveryDate(raw) {
    if (!raw) return null;
    const datePart = String(raw).trim().split(/\s+/)[0].replace(/\//g, '-');
    const parts = datePart.split('-').map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
    const [y, m, d] = parts;
    const pad = (v) => String(v).padStart(2, '0');
    return `${y}-${pad(m)}-${pad(d)}`;
  }

  /* 連續時間計算（結算日 13:30:00 到期） */
  function getExactTimeParams() {
    const basis = dom.timeBasis?.value === 'calendar' ? 'calendar' : 'trading';
    const daysPerYear = basis === 'calendar' ? 365 : TRADING_DAYS_PER_YEAR;
    const hoursPerDay = basis === 'calendar' ? 24 : TRADING_HOURS_PER_DAY;

    const parts = (state.settlementDate || '').split(/[/-]/).map(Number);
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
    const diffMs = Math.max(0, expiryTime - Date.now());
    const totalHoursLeft = diffMs / 3600000;
    const calendarDaysLeft = totalHoursLeft / 24;
    const remainingDaysFloat =
      basis === 'calendar'
        ? calendarDaysLeft
        : calendarDaysLeft * (TRADING_DAYS_PER_YEAR / 365);
    const T = remainingDaysFloat / daysPerYear;

    if (dom.exactTVal) dom.exactTVal.textContent = `${T.toFixed(5)} 年`;
    if (dom.exactHoursVal) dom.exactHoursVal.textContent = totalHoursLeft.toFixed(1);

    return {
      T,
      daysPerYear,
      hoursPerDay,
      remainingDaysFloat,
      calendarDaysLeft,
      totalHoursLeft,
    };
  }

  function getLegT(leg, timeParams) {
    const legDays = Math.max(0, timeParams.remainingDaysFloat + (leg.daysOffset || 0));
    return legDays / timeParams.daysPerYear;
  }

  function intrinsicValue(S, K, type) {
    return type === 'C' ? Math.max(0, S - K) : Math.max(0, K - S);
  }

  function bsPrice(S, K, T, r, sigma, type) {
    if (S <= 0 || K <= 0 || T <= 1e-8 || sigma <= 0) {
      return intrinsicValue(S, K, type);
    }
    const sqrtT = Math.sqrt(T);
    const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
    const d2 = d1 - sigma * sqrtT;
    const disc = Math.exp(-r * T);
    if (type === 'C') {
      return S * normCDF(d1) - K * disc * normCDF(d2);
    }
    return K * disc * normCDF(-d2) - S * normCDF(-d1);
  }

  function bsMetrics(S, K, T, r, sigma, type, daysPerYear = TRADING_DAYS_PER_YEAR, hoursPerDay = TRADING_HOURS_PER_DAY) {
    if (S <= 0 || K <= 0 || T <= 1e-8 || sigma <= 0) {
      const itm = type === 'C' ? S > K : S < K;
      return {
        price: intrinsicValue(S, K, type),
        delta: type === 'C' ? (itm ? 1 : 0) : (itm ? -1 : 0),
        gamma: 0,
        thetaDaily: 0,
        thetaHourly: 0,
        vega: 0,
      };
    }
    const sqrtT = Math.sqrt(T);
    const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
    const d2 = d1 - sigma * sqrtT;
    const pdf = normPDF(d1);
    const disc = Math.exp(-r * T);

    let price;
    let delta;
    let thetaYear;

    if (type === 'C') {
      price = S * normCDF(d1) - K * disc * normCDF(d2);
      delta = normCDF(d1);
      thetaYear = -(S * pdf * sigma) / (2 * sqrtT) - r * K * disc * normCDF(d2);
    } else {
      price = K * disc * normCDF(-d2) - S * normCDF(-d1);
      delta = normCDF(d1) - 1;
      thetaYear = -(S * pdf * sigma) / (2 * sqrtT) + r * K * disc * normCDF(-d2);
    }

    const gamma = pdf / (S * sigma * sqrtT);
    const vega = S * pdf * sqrtT * 0.01; // 每 1% IV 敏感度
    const thetaDaily = thetaYear / daysPerYear;
    const thetaHourly = thetaDaily / hoursPerDay;

    return { price, delta, gamma, thetaDaily, thetaHourly, vega };
  }

  /* 混合 Newton-Raphson + 二分搜尋反推隱含波動率 */
  function solveImpliedVol(targetPrice, S, K, T, r, type) {
    if (S <= 0 || K <= 0 || T <= 1e-8 || targetPrice <= 0) return null;
    const disc = Math.exp(-r * T);
    const lowerBound = type === 'C'
      ? Math.max(0, S - K * disc)
      : Math.max(0, K * disc - S);

    if (targetPrice < lowerBound - 1e-4) return null;

    let sigma = 0.30;
    const sqrtT = Math.sqrt(T);

    for (let i = 0; i < 40; i++) {
      const price = bsPrice(S, K, T, r, sigma, type);
      const diff = price - targetPrice;
      if (Math.abs(diff) < 1e-4) return sigma;
      const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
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

  /* =====================================================================
   * 3. Portfolio Valuation, Strike Snapping & Strategy Presets
   * ===================================================================== */
  function snapToRealStrike(target) {
    if (!state.apiStrikes.length) return Math.round(target / 100) * 100;
    return state.apiStrikes.reduce((best, s) =>
      Math.abs(s - target) < Math.abs(best - target) ? s : best
    );
  }

  function effectiveVol(leg) {
    const base = leg.baseIV != null ? leg.baseIV : DEFAULT_IV_FALLBACK;
    return Math.max(0.01, Math.min(5.0, base + state.ivOffsetPct / 100));
  }

  function evaluatePortfolioAt(S) {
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
      const sign = (leg.side === 'B' ? 1 : -1) * qty;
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
        timeParams.hoursPerDay
      );
      const intr = intrinsicValue(S, strike, leg.type);

      netCredit += sign * (-entry);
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

  function recalcLegIVFromMarket(leg) {
    if (!state.spot || leg.market <= 0) {
      leg.baseIV = null;
      leg.ivValid = false;
      return;
    }
    const timeParams = getExactTimeParams();
    const legT = getLegT(leg, timeParams);
    const r = state.riskFreePct / 100;
    const iv = solveImpliedVol(leg.market, state.spot, leg.strike, legT, r, leg.type);
    if (iv != null) {
      leg.baseIV = iv;
      leg.ivValid = true;
    } else {
      leg.baseIV = null;
      leg.ivValid = false;
    }
  }

  function recalcAllIVs() {
    for (const leg of state.legs) {
      recalcLegIVFromMarket(leg);
    }
  }

  function createLeg({ type, side, qty, strike, entry, market, autoFillEntry = false }) {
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

  /* 同時相容新介面 (app_.js) 與舊版 (app.js) 的策略鍵名 */
  const STRATEGY_DEFS = {
    'short-put': [
      { type: 'P', side: 'S', offset: 0, sigma: 0.35, slip: -20 },
    ],
    'bull-put': [
      { type: 'P', side: 'S', offset: 0, sigma: 0.34, slip: -20 },
      { type: 'P', side: 'B', offset: -1000, sigma: 0.36, slip: 10 },
    ],
    'bear-call': [
      { type: 'C', side: 'S', offset: 0, sigma: 0.33, slip: -15 },
      { type: 'C', side: 'B', offset: 1000, sigma: 0.35, slip: 10 },
    ],
    'short-straddle': [
      { type: 'C', side: 'S', offset: 0, sigma: 0.34, slip: 25 },
      { type: 'P', side: 'S', offset: 0, sigma: 0.35, slip: -15 },
    ],
    'short-strangle': [
      { type: 'C', side: 'S', offset: 1200, sigma: 0.33, slip: 20 },
      { type: 'P', side: 'S', offset: -1200, sigma: 0.36, slip: 15 },
    ],
    'iron-condor': [
      { type: 'P', side: 'B', offset: -2000, sigma: 0.39, slip: 5 },
      { type: 'P', side: 'S', offset: -1000, sigma: 0.36, slip: -15 },
      { type: 'C', side: 'S', offset: 1000, sigma: 0.33, slip: -10 },
      { type: 'C', side: 'B', offset: 2000, sigma: 0.35, slip: 5 },
    ],
    /* Legacy app.js strategy keys */
    bull_put_49000_48000: [
      { type: 'P', side: 'S', fixedStrike: 36000, sigma: 0.34, slip: 0 },
      { type: 'P', side: 'B', fixedStrike: 35000, sigma: 0.36, slip: 0 },
    ],
    bull_call_spread: [
      { type: 'C', side: 'B', offset: -300, sigma: 0.34, slip: 0 },
      { type: 'C', side: 'S', offset: 300, sigma: 0.33, slip: 0 },
    ],
    bear_put_spread: [
      { type: 'P', side: 'B', offset: 300, sigma: 0.35, slip: 0 },
      { type: 'P', side: 'S', offset: -300, sigma: 0.36, slip: 0 },
    ],
    long_straddle: [
      { type: 'C', side: 'B', offset: 0, sigma: 0.34, slip: 0 },
      { type: 'P', side: 'B', offset: 0, sigma: 0.35, slip: 0 },
    ],
    short_straddle: [
      { type: 'C', side: 'S', offset: 0, sigma: 0.34, slip: 0 },
      { type: 'P', side: 'S', offset: 0, sigma: 0.35, slip: 0 },
    ],
    long_strangle: [
      { type: 'C', side: 'B', offset: 400, sigma: 0.33, slip: 0 },
      { type: 'P', side: 'B', offset: -400, sigma: 0.36, slip: 0 },
    ],
    short_strangle: [
      { type: 'C', side: 'S', offset: 400, sigma: 0.33, slip: 0 },
      { type: 'P', side: 'S', offset: -400, sigma: 0.36, slip: 0 },
    ],
    calendar_spread: [
      { type: 'C', side: 'S', offset: 0, sigma: 0.34, slip: 0 },
      { type: 'C', side: 'B', offset: 0, sigma: 0.34, slip: 0 },
    ],
    iron_condor: [
      { type: 'P', side: 'B', offset: -1000, sigma: 0.37, slip: 0 },
      { type: 'P', side: 'S', offset: -500, sigma: 0.35, slip: 0 },
      { type: 'C', side: 'S', offset: 500, sigma: 0.33, slip: 0 },
      { type: 'C', side: 'B', offset: 1000, sigma: 0.35, slip: 0 },
    ],
    iron_butterfly: [
      { type: 'P', side: 'B', offset: -600, sigma: 0.37, slip: 0 },
      { type: 'P', side: 'S', offset: 0, sigma: 0.35, slip: 0 },
      { type: 'C', side: 'S', offset: 0, sigma: 0.34, slip: 0 },
      { type: 'C', side: 'B', offset: 600, sigma: 0.35, slip: 0 },
    ],
  };

  function buildStrategyLegs(presetKey, fromLive = false) {
    const def = STRATEGY_DEFS[presetKey];
    if (!def || !state.spot) return [];

    const atm = Math.round(state.spot / 100) * 100;
    const { T } = getExactTimeParams();
    const r = state.riskFreePct / 100;

    return def.map((tpl) => {
      const rawStrike = tpl.fixedStrike != null ? tpl.fixedStrike : atm + (tpl.offset || 0);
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
        Math.round(bsPrice(state.spot, strike, T, r, tpl.sigma || DEFAULT_IV_FALLBACK, tpl.type) * 2) / 2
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

  /* =====================================================================
   * 4. Formatting & Real-Time WebSocket Feed (from old app.js)
   * ===================================================================== */
  function fmtInt(n) {
    return Math.round(n).toLocaleString('en-US');
  }

  function fmtNum(n, digits = 1, signed = false) {
    const fixed = n.toLocaleString('en-US', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    if (signed && n > 0) return `+${fixed}`;
    return fixed;
  }

  function fmtSignedInt(n) {
    const r = Math.round(n);
    const s = r.toLocaleString('en-US');
    return r > 0 ? `+${s}` : s;
  }

  function fmtGamma(g) {
    if (Math.abs(g) === 0) return '0';
    if (Math.abs(g) < 0.001) {
      return (g > 0 ? '+' : '') + g.toExponential(2);
    }
    return fmtNum(g, 5, true);
  }

  function fmtTimeFromDate(d) {
    const pad = (v, len = 2) => String(v).padStart(len, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  }

  function fmtPayloadTime(ts) {
    if (ts == null) return fmtTimeFromDate(new Date());
    const num = Number(ts);
    if (!Number.isFinite(num)) return String(ts);
    const ms = num < 1e12 ? num * 1000 : num;
    return fmtTimeFromDate(new Date(ms));
  }

  function pnlClass(v) {
    if (v > 0.005) return 'is-profit';
    if (v < -0.005) return 'is-loss';
    return 'is-flat';
  }

  function getLegIvLabel(leg) {
    if (leg.market <= 0) return '等待報價';
    if (leg.ivValid && leg.baseIV != null) {
      return `反推 IV ${fmtNum(effectiveVol(leg) * 100, 1)}%`;
    }
    return 'IV 無法反推';
  }

  function sendSubscriptionToWS() {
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

    state.wsConn.send(JSON.stringify({ action: 'subscribe', contracts }));
  }

  function scheduleSubscriptionToWS() {
    if (state.subDebounceTimer !== null) {
      window.clearTimeout(state.subDebounceTimer);
    }
    state.subDebounceTimer = window.setTimeout(() => {
      sendSubscriptionToWS();
    }, 250);
  }

  function scheduleTickRender(payload) {
    if (!state.pendingPayload) {
      state.pendingPayload = {
        ...payload,
        quotes: payload.quotes ? { ...payload.quotes } : undefined,
      };
    } else {
      const prevQuotes = state.pendingPayload.quotes || {};
      state.pendingPayload = {
        ...state.pendingPayload,
        ...payload,
        quotes: payload.quotes ? { ...prevQuotes, ...payload.quotes } : state.pendingPayload.quotes,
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

    if (payload.quotes && typeof payload.quotes === 'object') {
      Object.assign(state.wsQuotes, payload.quotes);
    }

    const prevSpot = state.spot;
    const incomingSpot = payload.spot != null ? Number(payload.spot) : null;
    const validSpot = incomingSpot != null && Number.isFinite(incomingSpot) && incomingSpot > 0;

    if (validSpot) {
      state.spot = incomingSpot;
    }

    if (payload.prev_close != null && Number.isFinite(Number(payload.prev_close))) {
      state.prevClose = Number(payload.prev_close);
    } else if (payload.reference != null && Number.isFinite(Number(payload.reference))) {
      state.prevClose = Number(payload.reference);
    } else if (state.prevClose == null && validSpot) {
      state.prevClose = state.spot;
    }

    const tickTime = fmtPayloadTime(payload.ts);
    const shouldPushTick =
      validSpot &&
      (state.ticks.length === 0 || payload.ts !== state.lastTickRawTs || state.spot !== prevSpot);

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
    } else if (payload.ts != null) {
      state.lastTickTime = tickTime;
      state.lastTickRawTs = payload.ts;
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
        const presetKey = dom.strategyPreset?.value || 'short-put';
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

  function disconnectWebSocket() {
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
    state.wsStatus = 'closed';
  }

  function connectWebSocket() {
    disconnectWebSocket();
    state.wsStatus = 'connecting';
    renderMasthead();

    let ws;
    try {
      ws = new WebSocket(WS_URL);
    } catch (err) {
      console.error('WebSocket URL 初始化失敗:', err);
      state.wsStatus = 'error';
      renderMasthead();
      return;
    }

    state.wsConn = ws;

    ws.onopen = () => {
      if (state.wsConn !== ws) return;
      state.wsStatus = 'open';
      renderMasthead();
      sendSubscriptionToWS();
    };

    ws.onmessage = (evt) => {
      if (state.wsConn !== ws) return;
      try {
        const payload = JSON.parse(evt.data);
        scheduleTickRender(payload);
      } catch (err) {
        console.warn('無法解析 WebSocket 報價:', err, evt.data);
      }
    };

    ws.onerror = (err) => {
      if (state.wsConn !== ws) return;
      console.warn('WebSocket 連線錯誤，請確認本地 Python 後端已啟動:', WS_URL, err);
      state.wsStatus = 'error';
      renderMasthead();
    };

    ws.onclose = () => {
      if (state.wsConn !== ws) return;
      state.wsConn = null;
      if (state.wsStatus !== 'error') {
        state.wsStatus = 'closed';
      }
      renderMasthead();
    };
  }

  function startTimeDecayTimer() {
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

  /* =====================================================================
   * 5. Synchronized HiDPI Canvas Chart Engine
   * ===================================================================== */
  function readCssColors() {
    const cs = getComputedStyle(document.documentElement);
    return {
      textPrimary: cs.getPropertyValue('--text-primary').trim(),
      textMuted: cs.getPropertyValue('--text-muted').trim(),
      border: cs.getPropertyValue('--border').trim(),
      borderStrong: cs.getPropertyValue('--border-strong').trim(),
      accent: cs.getPropertyValue('--accent').trim(),
      spot: cs.getPropertyValue('--spot-color').trim(),
      pin: cs.getPropertyValue('--pin-color').trim(),
      profit: cs.getPropertyValue('--profit').trim(),
      profitSoft: cs.getPropertyValue('--profit-soft').trim(),
      loss: cs.getPropertyValue('--loss').trim(),
      lossSoft: cs.getPropertyValue('--loss-soft').trim(),
      delta: cs.getPropertyValue('--greek-delta').trim(),
      gamma: cs.getPropertyValue('--greek-gamma').trim(),
      theta: cs.getPropertyValue('--greek-theta').trim(),
      vega: cs.getPropertyValue('--greek-vega').trim(),
      fontSans: cs.getPropertyValue('--font-sans').trim(),
    };
  }

  function computeSeriesData() {
    if (state.spot == null || state.legs.length === 0) {
      state.cachedSeries = null;
      return null;
    }

    const center = Math.round(state.anchorSpot / 100) * 100;
    const minS = Math.max(1000, Math.round((center * (1 - state.priceRangePct)) / 100) * 100);
    const maxS = Math.round((center * (1 + state.priceRangePct)) / 100) * 100;
    const step = (maxS - minS) / (SAMPLE_COUNT - 1);

    const points = [];
    for (let i = 0; i < SAMPLE_COUNT; i++) {
      points.push(evaluatePortfolioAt(minS + step * i));
    }

    state.cachedSeries = { minS, maxS, points };
    return state.cachedSeries;
  }

  function setupCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(100, Math.floor(rect.width));
    const height = Math.max(100, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
    }

    const ctx = canvas.getContext('2d');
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
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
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

    const xTicks = w < 460 ? 3 : (w < 680 ? 4 : 6);
    ctx.textBaseline = 'top';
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

      if (i === 0) ctx.textAlign = 'left';
      else if (i === xTicks) ctx.textAlign = 'right';
      else ctx.textAlign = 'center';
      ctx.fillText(fmtInt(price), x, h - pad.bottom + 8);
    }
  }

  function mapX(price, minS, maxS, pad, w) {
    return pad.left + ((price - minS) / (maxS - minS)) * (w - pad.left - pad.right);
  }

  function mapY(val, bounds, pad, h) {
    return pad.top + ((bounds.max - val) / (bounds.max - bounds.min)) * (h - pad.top - pad.bottom);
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
      ctx.strokeStyle = '#ffffff';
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
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let msg = '請在左側新增至少一個選擇權腳位';
    if (state.spot == null) {
      msg = state.wsStatus === 'error'
        ? '無法連線至本地 WebSocket 報價伺服器，可切回手動模式測試'
        : '等待即時報價連線中...';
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

    drawAxes(ctx, bounds, minS, maxS, pad, w, h, colors, (v) => fmtSignedInt(v));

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
    ctx.rect(pad.left, pad.top, w - pad.left - pad.right, Math.max(0, y0 - pad.top));
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(mapX(points[0].price, minS, maxS, pad, w), y0);
    for (const p of points) {
      ctx.lineTo(mapX(p.price, minS, maxS, pad, w), mapY(p.t0Pnl, bounds, pad, h));
    }
    ctx.lineTo(mapX(points[points.length - 1].price, minS, maxS, pad, w), y0);
    ctx.closePath();
    ctx.fillStyle = colors.profitSoft;
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, y0, w - pad.left - pad.right, Math.max(0, h - pad.bottom - y0));
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(mapX(points[0].price, minS, maxS, pad, w), y0);
    for (const p of points) {
      ctx.lineTo(mapX(p.price, minS, maxS, pad, w), mapY(p.t0Pnl, bounds, pad, h));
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
        false
      );
    }

    if (state.pinnedPrice !== null && state.pinnedPrice >= minS && state.pinnedPrice <= maxS) {
      const pinEval = evaluatePortfolioAt(state.pinnedPrice);
      drawVerticalMarker(
        ctx,
        mapX(state.pinnedPrice, minS, maxS, pad, w),
        mapY(pinEval.t0Pnl, bounds, pad, h),
        pad,
        h,
        colors.pin,
        true
      );
    }

    if (state.hoverPrice !== null && state.hoverPrice >= minS && state.hoverPrice <= maxS) {
      const hoverEval = evaluatePortfolioAt(state.hoverPrice);
      drawVerticalMarker(
        ctx,
        mapX(state.hoverPrice, minS, maxS, pad, w),
        mapY(hoverEval.t0Pnl, bounds, pad, h),
        pad,
        h,
        colors.accent,
        true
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
    const values = points.map((p) => (key === 'theta' ? p.thetaDaily : p[key]));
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
      const v = key === 'theta' ? p.thetaDaily : p[key];
      const x = mapX(p.price, minS, maxS, pad, w);
      const y = mapY(v, bounds, pad, h);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    if (state.spot >= minS && state.spot <= maxS) {
      const sEval = evaluatePortfolioAt(state.spot);
      const sVal = key === 'theta' ? sEval.thetaDaily : sEval[key];
      drawVerticalMarker(
        ctx,
        mapX(state.spot, minS, maxS, pad, w),
        mapY(sVal, bounds, pad, h),
        pad,
        h,
        colors.spot,
        false
      );
    }

    if (state.pinnedPrice !== null && state.pinnedPrice >= minS && state.pinnedPrice <= maxS) {
      const pEval = evaluatePortfolioAt(state.pinnedPrice);
      const pVal = key === 'theta' ? pEval.thetaDaily : pEval[key];
      drawVerticalMarker(
        ctx,
        mapX(state.pinnedPrice, minS, maxS, pad, w),
        mapY(pVal, bounds, pad, h),
        pad,
        h,
        colors.pin,
        true
      );
    }

    if (state.hoverPrice !== null && state.hoverPrice >= minS && state.hoverPrice <= maxS) {
      const hEval = evaluatePortfolioAt(state.hoverPrice);
      const hVal = key === 'theta' ? hEval.thetaDaily : hEval[key];
      drawVerticalMarker(
        ctx,
        mapX(state.hoverPrice, minS, maxS, pad, w),
        mapY(hVal, bounds, pad, h),
        pad,
        h,
        lineColor,
        true
      );
    }
  }

  function renderChartsOnly() {
    const series = state.cachedSeries || computeSeriesData();
    const colors = readCssColors();

    drawPnlChart(series, colors);
    drawGreekChart('delta', series, colors, colors.delta, (v) => fmtNum(v, 2), 58);
    drawGreekChart('gamma', series, colors, colors.gamma, (v) => (Math.abs(v) < 1e-7 ? '0' : v.toExponential(1)), 76);
    drawGreekChart('theta', series, colors, colors.theta, (v) => fmtNum(v, 1), 58);
    drawGreekChart('vega', series, colors, colors.vega, (v) => fmtNum(v, 1), 58);

    updateChartReadouts();
  }

  function scheduleChartRedraw() {
    if (state.rafPending) return;
    state.rafPending = true;
    window.requestAnimationFrame(() => {
      state.rafPending = false;
      renderChartsOnly();
    });
  }

  function updateChartReadouts() {
    const targetPrice = getActiveInspectPrice();
    if (targetPrice == null || state.legs.length === 0) {
      dom.pnlReadout.textContent = state.spot == null ? '等待報價連線' : '尚未建立部位';
      dom.readoutDelta.textContent = '—';
      dom.readoutGamma.textContent = '—';
      dom.readoutTheta.textContent = '—';
      dom.readoutVega.textContent = '—';
      dom.unpinBtn.hidden = state.pinnedPrice === null;
      dom.pinLegend.hidden = state.pinnedPrice === null;
      return;
    }

    const m = evaluatePortfolioAt(targetPrice);
    const label = state.hoverPrice !== null
      ? '指標價位'
      : (state.pinnedPrice !== null ? '鎖定價位' : '目前價位');

    dom.pnlReadout.textContent = `${label} ${fmtInt(targetPrice)} · T+0 ${fmtNum(m.t0Pnl, 1, true)} 點 · 到期 ${fmtNum(m.expPnl, 1, true)} 點`;
    dom.readoutDelta.textContent = fmtNum(m.delta, 3, true);
    dom.readoutGamma.textContent = fmtGamma(m.gamma);
    dom.readoutTheta.textContent = fmtNum(m.thetaDaily, 1, true);
    dom.readoutVega.textContent = fmtNum(m.vega, 2, true);

    dom.unpinBtn.hidden = state.pinnedPrice === null;
    dom.pinLegend.hidden = state.pinnedPrice === null;
  }

  /* =====================================================================
   * 6. DOM Rendering (Masthead, Legs, Tick Stream, KPIs, Matrix)
   * ===================================================================== */
  function renderMasthead() {
    const hasSpot = state.spot != null && Number.isFinite(state.spot);
    dom.spotDisplay.textContent = hasSpot ? fmtInt(state.spot) : '—';
    if (document.activeElement !== dom.spotInput) {
      dom.spotInput.value = hasSpot ? String(state.spot) : '';
    }
    dom.spotDisplay.hidden = state.mode === 'manual';
    dom.spotInput.hidden = state.mode !== 'manual';

    if (hasSpot && state.prevClose != null && state.prevClose > 0) {
      const diff = state.spot - state.prevClose;
      const pct = (diff / state.prevClose) * 100;
      dom.spotChange.textContent = `${fmtSignedInt(diff)} (${fmtNum(pct, 2, true)}%)`;
      dom.spotChange.className = `spot-change tabular ${pnlClass(diff)}`;
    } else {
      dom.spotChange.textContent = '—';
      dom.spotChange.className = 'spot-change tabular is-flat';
    }

    if (state.mode === 'manual') {
      dom.tickTime.textContent = state.lastTickTime ? `${state.lastTickTime} (手動)` : '手動模式';
    } else if (state.wsStatus === 'connecting') {
      dom.tickTime.textContent = 'WS 連線中...';
    } else if (state.wsStatus === 'error') {
      dom.tickTime.textContent = 'WS 連線失敗（重試請點模式）';
    } else if (state.wsStatus === 'closed') {
      dom.tickTime.textContent = state.lastTickTime ? `${state.lastTickTime} (已斷線)` : 'WS 已斷線';
    } else {
      dom.tickTime.textContent = state.lastTickTime || 'WS 已連線，等待首筆報價...';
    }

    if (document.activeElement !== dom.settlementDate) {
      dom.settlementDate.value = state.settlementDate;
    }

    const { calendarDaysLeft, totalHoursLeft } = getExactTimeParams();
    if (totalHoursLeft <= 0) {
      dom.daysLeft.textContent = '已到期';
    } else if (calendarDaysLeft < 2) {
      dom.daysLeft.textContent = `剩餘 ${totalHoursLeft.toFixed(1)} 小時`;
    } else {
      dom.daysLeft.textContent = `剩餘 ${calendarDaysLeft.toFixed(1)} 天`;
    }

    dom.modeButtons.forEach((btn) => {
      btn.setAttribute('aria-checked', btn.dataset.mode === state.mode ? 'true' : 'false');
    });
    dom.paletteButtons.forEach((btn) => {
      btn.setAttribute('aria-checked', btn.dataset.palette === state.palette ? 'true' : 'false');
    });
    dom.rangeButtons.forEach((btn) => {
      btn.setAttribute('aria-checked', Number(btn.dataset.range) === state.priceRangePct ? 'true' : 'false');
    });
  }

  function renderLegsFull() {
    if (state.legs.length === 0) {
      dom.legsList.innerHTML = '<div class="leg-empty">尚未建立部位，請點擊下方按鈕或套用策略範本。</div>';
      return;
    }

    const fragment = document.createDocumentFragment();
    state.legs.forEach((leg, index) => {
      const row = document.createElement('div');
      row.className = 'leg-row';
      row.dataset.legId = String(leg.id);

      const codeText = `${leg.side}${leg.type} ${fmtInt(leg.strike)}`;
      const ivText = getLegIvLabel(leg);

      row.innerHTML = `
        <div class="leg-top">
          <div class="leg-summary">
            <span class="leg-code tabular">腳位 ${index + 1} · ${codeText}</span>
            <span class="leg-iv tabular" data-role="iv">${ivText}</span>
          </div>
          <button type="button" class="leg-remove" data-action="remove" aria-label="刪除腳位 ${index + 1}">×</button>
        </div>
        <div class="leg-grid">
          <div class="input-group">
            <label for="leg-type-${leg.id}">類型</label>
            <select id="leg-type-${leg.id}" data-field="type">
              <option value="C" ${leg.type === 'C' ? 'selected' : ''}>Call</option>
              <option value="P" ${leg.type === 'P' ? 'selected' : ''}>Put</option>
            </select>
          </div>
          <div class="input-group">
            <label for="leg-side-${leg.id}">方向</label>
            <select id="leg-side-${leg.id}" data-field="side">
              <option value="B" ${leg.side === 'B' ? 'selected' : ''}>買進 B</option>
              <option value="S" ${leg.side === 'S' ? 'selected' : ''}>賣出 S</option>
            </select>
          </div>
          <div class="input-group">
            <label for="leg-qty-${leg.id}">口數</label>
            <input id="leg-qty-${leg.id}" type="number" class="tabular" data-field="qty" min="1" step="1" value="${leg.qty}">
          </div>
          <div class="input-group">
            <label for="leg-strike-${leg.id}">履約價</label>
            <input id="leg-strike-${leg.id}" type="number" class="tabular" data-field="strike" min="100" step="100" value="${leg.strike}">
          </div>
          <div class="input-group">
            <label for="leg-entry-${leg.id}">建倉成本</label>
            <input id="leg-entry-${leg.id}" type="number" class="tabular" data-field="entry" min="0" step="0.5" value="${leg.entry}">
          </div>
          <div class="input-group">
            <label for="leg-market-${leg.id}">盤中市價</label>
            <input id="leg-market-${leg.id}" type="number" class="tabular" data-field="market" min="0" step="0.5" value="${leg.market}">
          </div>
        </div>
      `;
      fragment.appendChild(row);
    });

    dom.legsList.innerHTML = '';
    dom.legsList.appendChild(fragment);
  }

  /* 僅更新文字與未聚焦的輸入值，避免即時 Tick 中斷使用者編輯焦點 */
  function syncLegDisplaysInPlace() {
    const activeEl = document.activeElement;
    state.legs.forEach((leg, idx) => {
      const row = dom.legsList.querySelector(`[data-leg-id="${leg.id}"]`);
      if (!row) return;

      const codeEl = row.querySelector('.leg-code');
      const ivEl = row.querySelector('[data-role="iv"]');
      if (codeEl) codeEl.textContent = `腳位 ${idx + 1} · ${leg.side}${leg.type} ${fmtInt(leg.strike)}`;
      if (ivEl) ivEl.textContent = getLegIvLabel(leg);

      if (state.mode === 'sim') {
        const marketInput = row.querySelector('[data-field="market"]');
        if (marketInput && marketInput !== activeEl) {
          marketInput.value = String(leg.market);
        }
        const entryInput = row.querySelector('[data-field="entry"]');
        if (entryInput && entryInput !== activeEl && !leg.autoFillEntry) {
          entryInput.value = String(leg.entry);
        }
      }
    });
  }

  function renderTicks() {
    const fragment = document.createDocumentFragment();
    state.ticks.forEach((tick, idx) => {
      const tr = document.createElement('tr');
      if (idx === 0) tr.className = 'is-latest';
      tr.dataset.price = String(tick.price);
      const cls = tick.delta > 0 ? 'is-profit' : (tick.delta < 0 ? 'is-loss' : '');
      const deltaStr = tick.delta > 0 ? `+${fmtInt(tick.delta)}` : fmtInt(tick.delta);
      const volStr = tick.vol != null ? fmtInt(tick.vol) : '—';
      const totalStr = tick.totalVol != null ? fmtInt(tick.totalVol) : '—';

      tr.innerHTML = `
        <td class="tabular">${tick.time}</td>
        <td class="num">${fmtInt(tick.price)}</td>
        <td class="num ${cls}">${deltaStr}</td>
        <td class="num">${volStr}</td>
        <td class="num">${totalStr}</td>
      `;
      fragment.appendChild(tr);
    });
    dom.tickTbody.innerHTML = '';
    dom.tickTbody.appendChild(fragment);
  }

  function renderKPIs() {
    dom.ivOffsetValue.textContent = `${fmtNum(state.ivOffsetPct, 1, true)}%`;

    if (state.legs.length === 0 || state.spot == null) {
      dom.kpiCredit.textContent = '—';
      dom.kpiCredit.className = 'kpi-value tabular is-flat';
      dom.kpiCreditTwd.textContent = '—';
      dom.kpiPnl.textContent = '—';
      dom.kpiPnl.className = 'kpi-value tabular is-flat';
      dom.kpiPnlTwd.textContent = '—';
      dom.kpiDelta.textContent = '—';
      dom.kpiGamma.textContent = '—';
      dom.kpiTheta.textContent = '—';
      dom.kpiThetaHour.textContent = '—';
      dom.kpiVega.textContent = '—';
      dom.marginRoi.textContent = '—';
      dom.marginRoi.className = 'roi-value tabular is-flat';
      return;
    }

    let livePnlPts = 0;
    let netCreditPts = 0;
    for (const leg of state.legs) {
      const qty = Math.max(0, Number(leg.qty) || 0);
      const sign = (leg.side === 'B' ? 1 : -1) * qty;
      netCreditPts += sign * (-Number(leg.entry) || 0);
      livePnlPts += sign * ((Number(leg.market) || 0) - (Number(leg.entry) || 0));
    }

    const spotEval = evaluatePortfolioAt(state.spot);
    const displayPnl = state.ivOffsetPct === 0 ? livePnlPts : spotEval.t0Pnl;
    const pnlTwd = displayPnl * state.multiplier;
    const creditTwd = netCreditPts * state.multiplier;

    const creditPrefix = netCreditPts >= 0 ? '淨收入' : '淨支出';
    dom.kpiCredit.textContent = `${fmtNum(netCreditPts, 1, true)} 點`;
    dom.kpiCredit.className = `kpi-value tabular ${netCreditPts > 0 ? 'is-profit' : (netCreditPts < 0 ? 'is-loss' : 'is-flat')}`;
    dom.kpiCreditTwd.textContent = `${creditPrefix} ${fmtInt(Math.abs(creditTwd))} 元`;

    dom.kpiPnl.textContent = `${fmtNum(displayPnl, 1, true)} 點`;
    dom.kpiPnl.className = `kpi-value tabular ${pnlClass(displayPnl)}`;
    dom.kpiPnlTwd.textContent = `${fmtSignedInt(pnlTwd)} 元`;

    dom.kpiDelta.textContent = fmtNum(spotEval.delta, 3, true);
    dom.kpiGamma.textContent = fmtGamma(spotEval.gamma);
    dom.kpiTheta.textContent = fmtNum(spotEval.thetaDaily, 1, true);
    dom.kpiThetaHour.textContent = `${fmtNum(spotEval.thetaHourly, 2, true)} / 小時`;
    dom.kpiVega.textContent = fmtNum(spotEval.vega, 2, true);

    const margin = Math.max(1, Number(state.marginPoints) || 1);
    const roi = (displayPnl / margin) * 100;
    dom.marginRoi.textContent = `${fmtNum(roi, 2, true)}%`;
    dom.marginRoi.className = `roi-value tabular ${pnlClass(roi)}`;
  }

  function buildMatrixPrices(minS, maxS) {
    const rawStep = (maxS - minS) / 14;
    const niceStep = rawStep >= 500 ? 500 : (rawStep >= 250 ? 250 : 200);
    const priceSet = new Set();
    const start = Math.ceil(minS / niceStep) * niceStep;
    for (let p = start; p <= maxS; p += niceStep) {
      priceSet.add(p);
    }
    if (state.spot != null) priceSet.add(Math.round(state.spot));
    if (state.pinnedPrice !== null) priceSet.add(Math.round(state.pinnedPrice));
    return Array.from(priceSet).sort((a, b) => a - b);
  }

  function renderMatrix(series) {
    if (!series || state.spot == null || state.legs.length === 0) {
      state.cachedMatrixRows = [];
      dom.matrixCaption.textContent = state.spot == null ? '等待報價資料' : '尚未建立部位';
      dom.matrixTbody.innerHTML = '';
      return;
    }

    const prices = buildMatrixPrices(series.minS, series.maxS);
    const rows = prices.map((p) => evaluatePortfolioAt(p));
    state.cachedMatrixRows = rows;

    dom.matrixCaption.textContent = `範圍 ${fmtInt(series.minS)} 至 ${fmtInt(series.maxS)} · 點選列可鎖定上方圖表`;

    const fragment = document.createDocumentFragment();
    for (const r of rows) {
      const tr = document.createElement('tr');
      const isSpot = Math.round(r.price) === Math.round(state.spot);
      const isPin = state.pinnedPrice !== null && Math.round(r.price) === Math.round(state.pinnedPrice);

      if (isPin) tr.className = 'row-pin';
      else if (isSpot) tr.className = 'row-spot';

      tr.dataset.price = String(Math.round(r.price));
      const diffPct = ((r.price - state.spot) / state.spot) * 100;
      const t0Twd = r.t0Pnl * state.multiplier;

      let tagHtml = '';
      if (isSpot) tagHtml += '<span class="row-tag">現價</span>';
      if (isPin) tagHtml += '<span class="row-tag row-tag-pin">鎖定</span>';

      tr.innerHTML = `
        <td class="sticky-col tabular">${fmtInt(r.price)}${tagHtml}</td>
        <td class="num">${fmtNum(diffPct, 2, true)}%</td>
        <td class="num ${pnlClass(r.t0Pnl)}">${fmtNum(r.t0Pnl, 1, true)}</td>
        <td class="num ${pnlClass(t0Twd)}">${fmtSignedInt(t0Twd)}</td>
        <td class="num ${pnlClass(r.expPnl)}">${fmtNum(r.expPnl, 1, true)}</td>
        <td class="num">${fmtNum(r.delta, 3, true)}</td>
        <td class="num">${fmtGamma(r.gamma)}</td>
        <td class="num">${fmtNum(r.thetaDaily, 1, true)} / ${fmtNum(r.thetaHourly, 2, true)}</td>
        <td class="num">${fmtNum(r.vega, 2, true)}</td>
      `;
      fragment.appendChild(tr);
    }

    dom.matrixTbody.innerHTML = '';
    dom.matrixTbody.appendChild(fragment);
  }

  function updateAllVisuals(inPlaceLegs = false) {
    renderMasthead();
    if (inPlaceLegs) syncLegDisplaysInPlace();
    else renderLegsFull();
    renderTicks();
    renderKPIs();
    const series = computeSeriesData();
    renderChartsOnly();
    renderMatrix(series);
  }

  /* =====================================================================
   * 7. Event Listeners & Interaction Wiring
   * ===================================================================== */
  function attachChartInteractions(key, leftPad) {
    const canvas = dom.canvases[key];

    const getPriceFromPointer = (ev) => {
      if (!state.cachedSeries) return null;
      const rect = canvas.getBoundingClientRect();
      const padRight = key === 'pnl' ? 16 : 14;
      const usableW = Math.max(1, rect.width - leftPad - padRight);
      const x = Math.min(Math.max(ev.clientX - rect.left - leftPad, 0), usableW);
      const { minS, maxS } = state.cachedSeries;
      return Math.round(minS + (x / usableW) * (maxS - minS));
    };

    canvas.addEventListener('pointermove', (ev) => {
      const p = getPriceFromPointer(ev);
      if (p !== null && p !== state.hoverPrice) {
        state.hoverPrice = p;
        scheduleChartRedraw();
      }
    });

    canvas.addEventListener('pointerleave', () => {
      if (state.hoverPrice !== null) {
        state.hoverPrice = null;
        scheduleChartRedraw();
      }
    });

    canvas.addEventListener('click', (ev) => {
      const p = getPriceFromPointer(ev);
      if (p === null) return;
      state.pinnedPrice = state.pinnedPrice !== null && Math.abs(state.pinnedPrice - p) < 25 ? null : p;
      const series = state.cachedSeries || computeSeriesData();
      renderMatrix(series);
      scheduleChartRedraw();
    });
  }

  function exportMatrixCsv() {
    if (!state.cachedMatrixRows.length || state.spot == null) return;
    const headers = [
      '台指價格',
      '距現價(%)',
      '即時損益(點)',
      '即時損益(元)',
      '結算損益(點)',
      'Delta',
      'Gamma',
      'Theta(日)',
      'Theta(時)',
      'Vega',
    ];
    const lines = [headers.join(',')];
    for (const r of state.cachedMatrixRows) {
      const diffPct = ((r.price - state.spot) / state.spot) * 100;
      lines.push([
        Math.round(r.price),
        diffPct.toFixed(2),
        r.t0Pnl.toFixed(1),
        Math.round(r.t0Pnl * state.multiplier),
        r.expPnl.toFixed(1),
        r.delta.toFixed(4),
        r.gamma.toExponential(3),
        r.thetaDaily.toFixed(2),
        r.thetaHourly.toFixed(2),
        r.vega.toFixed(2),
      ].join(','));
    }
    const csv = '\uFEFF' + lines.join('\n');

    const notifyCopied = () => {
      const prev = dom.copyCsv.textContent;
      dom.copyCsv.textContent = '已複製';
      window.setTimeout(() => {
        dom.copyCsv.textContent = prev;
      }, 1500);
    };

    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(csv).then(notifyCopied).catch(() => fallbackCopy(csv, notifyCopied));
    } else {
      fallbackCopy(csv, notifyCopied);
    }
  }

  function fallbackCopy(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      done();
    } catch (_err) {
      dom.copyCsv.textContent = '複製失敗';
    }
    document.body.removeChild(ta);
  }

  function bindEvents() {
    window.addEventListener('scroll', () => {
      dom.masthead.classList.toggle('is-scrolled', window.scrollY > 4);
    }, { passive: true });

    window.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && state.pinnedPrice !== null) {
        state.pinnedPrice = null;
        renderMatrix(state.cachedSeries || computeSeriesData());
        scheduleChartRedraw();
      }
    });

    /* Mode switch: 'sim' = 即時 WebSocket, 'manual' = 離線手動 */
    dom.modeButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.mode;
        if (nextMode === 'sim') {
          state.mode = 'sim';
          if (!state.wsConn || state.wsConn.readyState > WebSocket.OPEN) {
            connectWebSocket();
          } else {
            renderMasthead();
          }
          return;
        }

        state.mode = 'manual';
        disconnectWebSocket();
        if (state.spot == null) {
          state.spot = FALLBACK_MANUAL_SPOT;
          state.prevClose = FALLBACK_MANUAL_PREV_CLOSE;
          state.anchorSpot = Math.round(state.spot / 500) * 500;
        }
        if (state.legs.length === 0) {
          state.legs = buildStrategyLegs(dom.strategyPreset?.value || 'short-put', false);
          updateAllVisuals(false);
          return;
        }
        updateAllVisuals(true);
      });
    });

    /* Palette switch (intl / tw) */
    dom.paletteButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.palette = btn.dataset.palette;
        document.documentElement.setAttribute('data-palette', state.palette);
        renderMasthead();
        renderTicks();
        renderKPIs();
        renderMatrix(state.cachedSeries || computeSeriesData());
        scheduleChartRedraw();
      });
    });

    /* Range selector */
    dom.rangeButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.priceRangePct = Number(btn.dataset.range);
        if (state.spot != null) {
          state.anchorSpot = Math.round(state.spot / 500) * 500;
        }
        updateAllVisuals(true);
      });
    });

    /* Manual spot input */
    dom.spotInput.addEventListener('input', () => {
      const val = Number(dom.spotInput.value);
      if (!Number.isFinite(val) || val < 1000) return;
      state.spot = Math.round(val);
      if (state.prevClose == null) state.prevClose = state.spot;
      state.anchorSpot = Math.round(state.spot / 500) * 500;
      recalcAllIVs();
      updateAllVisuals(true);
    });

    /* Settlement date */
    dom.settlementDate.addEventListener('change', () => {
      const normalized = normalizeDeliveryDate(dom.settlementDate.value);
      if (!normalized) return;
      state.settlementDate = normalized;
      recalcAllIVs();
      updateAllVisuals(true);
    });

    if (dom.timeBasis) {
      dom.timeBasis.addEventListener('change', () => {
        recalcAllIVs();
        updateAllVisuals(true);
      });
    }

    /* Strategy preset */
    dom.applyPreset.addEventListener('click', () => {
      const key = dom.strategyPreset.value;
      if (!key) return;
      if (state.spot == null) {
        if (state.mode === 'sim') return;
        state.spot = FALLBACK_MANUAL_SPOT;
        state.prevClose = FALLBACK_MANUAL_PREV_CLOSE;
      }
      state.legs = buildStrategyLegs(key, state.mode === 'sim');
      state.pinnedPrice = null;
      state.anchorSpot = Math.round(state.spot / 500) * 500;
      updateAllVisuals(false);
      if (state.mode === 'sim') sendSubscriptionToWS();
    });

    /* Add leg */
    dom.addLeg.addEventListener('click', () => {
      if (state.spot == null && state.mode === 'manual') {
        state.spot = FALLBACK_MANUAL_SPOT;
        state.prevClose = FALLBACK_MANUAL_PREV_CLOSE;
        state.anchorSpot = Math.round(state.spot / 500) * 500;
      }
      const baseSpot = state.spot ?? FALLBACK_MANUAL_SPOT;
      const strike = snapToRealStrike(Math.round(baseSpot / 100) * 100);
      const isLive = state.mode === 'sim';

      if (isLive) {
        const cached = state.wsQuotes[`P_${strike}`];
        const hasCached = cached != null && Number.isFinite(Number(cached));
        const price = hasCached ? Number(cached) : 0;
        state.legs.push(createLeg({
          type: 'P',
          side: 'S',
          qty: 1,
          strike,
          entry: price,
          market: price,
          autoFillEntry: !hasCached,
        }));
        updateAllVisuals(false);
        sendSubscriptionToWS();
        return;
      }

      const { T } = getExactTimeParams();
      const r = state.riskFreePct / 100;
      const est = Math.max(1, Math.round(bsPrice(baseSpot, strike, T, r, DEFAULT_IV_FALLBACK, 'P') * 2) / 2);
      state.legs.push(createLeg({
        type: 'P',
        side: 'S',
        qty: 1,
        strike,
        entry: est,
        market: est,
        autoFillEntry: false,
      }));
      updateAllVisuals(false);
    });

    /* Delegated leg remove handler */
    dom.legsList.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-action="remove"]');
      if (!btn) return;
      const row = btn.closest('[data-leg-id]');
      if (!row) return;
      const id = Number(row.dataset.legId);
      state.legs = state.legs.filter((l) => l.id !== id);
      updateAllVisuals(false);
      if (state.mode === 'sim') sendSubscriptionToWS();
    });

    /* Delegated leg input handler */
    dom.legsList.addEventListener('input', (ev) => {
      const target = ev.target;
      const field = target.dataset.field;
      if (!field) return;
      const row = target.closest('[data-leg-id]');
      if (!row) return;
      const leg = state.legs.find((l) => l.id === Number(row.dataset.legId));
      if (!leg) return;

      if (field === 'type' || field === 'side') {
        leg[field] = target.value;
        if (field === 'type') {
          if (state.mode === 'sim') {
            const cached = state.wsQuotes[`${leg.type}_${Math.round(Number(leg.strike))}`];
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
        if (field === 'qty') {
          leg.qty = Math.max(0, Math.round(num));
        } else if (field === 'entry') {
          leg.entry = num;
          leg.autoFillEntry = false;
        } else if (field === 'market') {
          leg.market = num;
          recalcLegIVFromMarket(leg);
        } else if (field === 'strike') {
          leg.strike = num;
          if (state.mode === 'sim' && num >= 1000) {
            const cached = state.wsQuotes[`${leg.type}_${Math.round(num)}`];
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
    dom.legsList.addEventListener('change', (ev) => {
      const field = ev.target.dataset?.field;
      if (state.mode === 'sim' && (field === 'type' || field === 'strike')) {
        sendSubscriptionToWS();
      }
    });

    /* IV offset slider */
    dom.ivOffset.addEventListener('input', () => {
      state.ivOffsetPct = Number(dom.ivOffset.value);
      syncLegDisplaysInPlace();
      renderKPIs();
      const series = computeSeriesData();
      renderMatrix(series);
      scheduleChartRedraw();
    });

    dom.resetIv.addEventListener('click', () => {
      state.ivOffsetPct = 0;
      dom.ivOffset.value = '0';
      syncLegDisplaysInPlace();
      renderKPIs();
      const series = computeSeriesData();
      renderMatrix(series);
      scheduleChartRedraw();
    });

    /* Account & model params */
    dom.marginPoints.addEventListener('input', () => {
      const v = Number(dom.marginPoints.value);
      if (Number.isFinite(v) && v > 0) {
        state.marginPoints = v;
        renderKPIs();
      }
    });

    dom.riskFree.addEventListener('input', () => {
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

    dom.multiplier.addEventListener('input', () => {
      const v = Number(dom.multiplier.value);
      if (Number.isFinite(v) && v > 0) {
        state.multiplier = v;
        renderKPIs();
        renderMatrix(state.cachedSeries || computeSeriesData());
      }
    });

    /* Click tick row or matrix row to pin price */
    dom.tickTbody.addEventListener('click', (ev) => {
      const tr = ev.target.closest('tr[data-price]');
      if (!tr) return;
      state.pinnedPrice = Number(tr.dataset.price);
      renderMatrix(state.cachedSeries || computeSeriesData());
      scheduleChartRedraw();
    });

    dom.matrixTbody.addEventListener('click', (ev) => {
      const tr = ev.target.closest('tr[data-price]');
      if (!tr) return;
      const p = Number(tr.dataset.price);
      state.pinnedPrice = state.pinnedPrice === p ? null : p;
      renderMatrix(state.cachedSeries || computeSeriesData());
      scheduleChartRedraw();
    });

    dom.unpinBtn.addEventListener('click', () => {
      state.pinnedPrice = null;
      renderMatrix(state.cachedSeries || computeSeriesData());
      scheduleChartRedraw();
    });

    dom.copyCsv.addEventListener('click', exportMatrixCsv);

    /* Synchronized crosshair across all 5 charts */
    attachChartInteractions('pnl', 66);
    attachChartInteractions('delta', 58);
    attachChartInteractions('gamma', 76);
    attachChartInteractions('theta', 58);
    attachChartInteractions('vega', 58);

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

  init();
})();
