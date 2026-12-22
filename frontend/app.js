// ─── Constants ────────────────────────────────────────────────────────────────
const RISK_FREE = 0.015; // 1.5% 無風險利率
const X_HALF_SPAN = 3500;
const X_STEP = 50;

// ─── State ────────────────────────────────────────────────────────────────────
let legs = [];
let legCounter = 0;
let charts = {};
let wsConn = null;
let simTimer = null;

// ─── Black-Scholes Mathematical Engine ────────────────────────────────────────
function normCDF(x) {
    const a1 = 0.254829592,
        a2 = -0.284496736,
        a3 = 1.421413741;
    const a4 = -1.453152027,
        a5 = 1.061405429,
        p = 0.3275911;
    const sign = x < 0 ? -1 : 1;
    const t = 1 / (1 + (p * Math.abs(x)) / Math.SQRT2);
    const y =
        1 -
        ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) *
            t *
            Math.exp(-0.5 * x * x);
    return 0.5 * (1 + sign * y);
}

function normPDF(x) {
    return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function bsPrice(S, K, T, r, sigma, isCall) {
    if (T <= 1e-8) return isCall ? Math.max(S - K, 0) : Math.max(K - S, 0);
    sigma = Math.max(sigma, 1e-6);
    const sqrtT = Math.sqrt(T);
    const d1 =
        (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
    const d2 = d1 - sigma * sqrtT;
    return isCall
        ? S * normCDF(d1) - K * Math.exp(-r * T) * normCDF(d2)
        : K * Math.exp(-r * T) * normCDF(-d2) - S * normCDF(-d1);
}

function bsGreeks(S, K, T, r, sigma, isCall, daysPerYear = 365) {
    if (T <= 1e-8) {
        return {
            delta: isCall ? (S > K ? 1 : 0) : S < K ? -1 : 0,
            gamma: 0,
            theta: 0,
            vega: 0,
        };
    }
    sigma = Math.max(sigma, 1e-6);
    const sqrtT = Math.sqrt(T);
    const d1 =
        (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
    const d2 = d1 - sigma * sqrtT;
    const pdf1 = normPDF(d1);

    const delta = isCall ? normCDF(d1) : normCDF(d1) - 1;
    const gamma = pdf1 / (S * sigma * sqrtT);

    // 年化 Theta 再除以基準天數，得出「每日」時間價值衰減
    const thetaAnnualCommon = (-S * pdf1 * sigma) / (2 * sqrtT);
    const thetaAnnual = isCall
        ? thetaAnnualCommon - r * K * Math.exp(-r * T) * normCDF(d2)
        : thetaAnnualCommon + r * K * Math.exp(-r * T) * normCDF(-d2);
    const theta = thetaAnnual / daysPerYear;

    const vega = (S * pdf1 * sqrtT) / 100; // 每 1% IV 變動
    return { delta, gamma, theta, vega };
}

// 盤中即時反推隱含波動率 (Newton-Raphson + Bisection Fallback 確保深價外不發散)
function impliedVol(marketPrice, S, K, T, r, isCall) {
    if (T <= 1e-8 || marketPrice <= 0) return null;
    const intrinsic = isCall ? Math.max(S - K, 0) : Math.max(K - S, 0);
    if (marketPrice <= intrinsic + 1e-4) {
        marketPrice = intrinsic + 0.05;
    }

    let low = 0.005,
        high = 5.0,
        sigma = 0.3;
    for (let i = 0; i < 100; i++) {
        const price = bsPrice(S, K, T, r, sigma, isCall);
        const diff = price - marketPrice;
        if (Math.abs(diff) < 1e-5) return sigma;

        if (diff > 0) high = sigma;
        else low = sigma;

        const sqrtT = Math.sqrt(T);
        const d1 =
            (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
        const vegaRaw = S * normPDF(d1) * sqrtT;

        if (vegaRaw > 1e-7) {
            const nextSigma = sigma - diff / vegaRaw;
            sigma =
                nextSigma > low && nextSigma < high
                    ? nextSigma
                    : 0.5 * (low + high);
        } else {
            sigma = 0.5 * (low + high);
        }
    }
    return sigma;
}

// ─── 盤中連續時間計算 (解決早盤 vs 夜盤 Theta 與 IV 精度問題) ──────────────────
function getExactTimeParams() {
    const basis = document.getElementById("timeBasis").value;
    const daysPerYear = basis === "calendar" ? 365 : 252;
    const hoursPerDay = basis === "calendar" ? 24 : 19;

    if (!apiDeliveryDate) {
        return { T: 0, daysPerYear, hoursPerDay, remainingDaysFloat: 0 };
    }

    // 解析 Shioaji 格式 "2026/12/16" -> 該日 13:30:00 結算
    const [y, m, d] = apiDeliveryDate.split(/[/-]/).map(Number);
    const expiryTime = new Date(y, m - 1, d, 13, 30, 0).getTime();
    const diffMs = Math.max(0, expiryTime - Date.now());

    const totalHoursLeft = diffMs / (1000 * 60 * 60);
    const calendarDaysLeft = totalHoursLeft / 24;
    const remainingDaysFloat =
        basis === "calendar"
            ? calendarDaysLeft
            : calendarDaysLeft * (252 / 365);
    const T = remainingDaysFloat / daysPerYear;

    const elT = document.getElementById("exactTVal");
    const elH = document.getElementById("exactHoursVal");
    if (elT) elT.textContent = T.toFixed(5) + " 年";
    if (elH) elH.textContent = totalHoursLeft.toFixed(1);

    return { T, daysPerYear, hoursPerDay, remainingDaysFloat };
}
// ─── Leg Management ───────────────────────────────────────────────────────────
function getLegT(leg, timeParams) {
    const legDays = Math.max(
        0,
        timeParams.remainingDaysFloat + (leg.daysOffset || 0),
    );
    return legDays / timeParams.daysPerYear;
}

function getLegSymbol(l) {
    return `${l.dir}${l.type} ${l.strike}`;
}

function addLeg() {
    const spot = getSpot();
    const atm = Math.round(spot / 100) * 100;
    legs.push({
        id: ++legCounter,
        type: "P",
        dir: "S",
        strike: atm,
        entryPremium: 0, // 建倉成交成本
        livePrice: 150, // 盤中 API 即時報價
        qty: 1,
        iv: null,
    });
    renderLegs();
    recalcIVs();
    updateCharts();
    sendSubscriptionToWS();
}

function removeLeg(id) {
    legs = legs.filter((l) => l.id !== id);
    renderLegs();
    recalcIVs();
    updateCharts();
    sendSubscriptionToWS();
}

function syncLeg(id) {
    const l = legs.find((l) => l.id === id);
    if (!l) return;
    l.type = document.getElementById(`lt_${id}`).value;
    l.dir = document.getElementById(`ld_${id}`).value;
    l.strike = parseFloat(document.getElementById(`lk_${id}`).value) || 0;
    l.entryPremium =
        parseFloat(document.getElementById(`lep_${id}`).value) || 0;
    l.livePrice = parseFloat(document.getElementById(`llp_${id}`).value) || 0;
    l.qty = parseFloat(document.getElementById(`lq_${id}`).value) || 1;
}

function onLegChange(id) {
    syncLeg(id);
    const tagEl = document.getElementById(`ltag_${id}`);
    const l = legs.find((x) => x.id === id);
    if (tagEl && l) tagEl.textContent = getLegSymbol(l);
    recalcIVs();
    updateCharts();
    sendSubscriptionToWS();
}

function renderLegs() {
    const el = document.getElementById("legsList");
    if (legs.length === 0) {
        el.innerHTML = '<div class="empty-state">尚未新增腳位</div>';
        return;
    }
    el.innerHTML = legs
        .map(
            (l) => `
    <div class="leg-card">
      <div class="leg-card-header">
        <div>
          <span class="leg-card-title">腳位 #${l.id}</span>
          <span class="leg-code-tag" id="ltag_${l.id}">${getLegSymbol(l)}</span>
        </div>
        <button class="btn-remove" onclick="removeLeg(${l.id})" title="刪除">✕</button>
      </div>
      <div class="grid3">
        <div>
          <label>類型</label>
          <select id="lt_${l.id}" onchange="onLegChange(${l.id})">
            <option value="C" ${l.type === "C" ? "selected" : ""}>Call</option>
            <option value="P" ${l.type === "P" ? "selected" : ""}>Put</option>
          </select>
        </div>
        <div>
          <label>方向</label>
          <select id="ld_${l.id}" onchange="onLegChange(${l.id})">
            <option value="B" ${l.dir === "B" ? "selected" : ""}>買入 B</option>
            <option value="S" ${l.dir === "S" ? "selected" : ""}>賣出 S</option>
          </select>
        </div>
        <div>
          <label>口數</label>
          <input type="number" id="lq_${l.id}" value="${l.qty}" step="1" min="1" onchange="onLegChange(${l.id})">
        </div>
      </div>
      <div class="grid3" style="margin-top:6px;">
        <div>
          <label>履約價</label>
          <input type="number" id="lk_${l.id}" value="${l.strike}" step="100" onchange="onLegChange(${l.id})">
        </div>
        <div>
          <label>建倉成本(點)</label>
          <input type="number" id="lep_${l.id}" value="${l.entryPremium}" step="1" min="0" onchange="onLegChange(${l.id})">
        </div>
        <div>
          <label>盤中市價(API)</label>
          <input type="number" class="live-price-input" id="llp_${l.id}" value="${l.livePrice}" step="1" min="0" onchange="onLegChange(${l.id})">
        </div>
      </div>
      <div class="leg-iv-row">
        <span>盤中即時反推 IV</span>
        <span class="iv-badge" id="liv_${l.id}">${l.iv != null ? (l.iv * 100).toFixed(1) + "%" : "—"}</span>
      </div>
    </div>
  `,
        )
        .join("");
}

// Update recalcIVs()
function recalcIVs() {
    if (!getSpot() || !apiDeliveryDate) return;
    const spot = getSpot();
    const timeParams = getExactTimeParams();
    legs.forEach((l) => {
        const legT = getLegT(l, timeParams);
        l.iv = impliedVol(
            l.livePrice,
            spot,
            l.strike,
            legT,
            RISK_FREE,
            l.type === "C",
        );
        const el = document.getElementById(`liv_${l.id}`);
        if (el)
            el.textContent = l.iv != null ? (l.iv * 100).toFixed(1) + "%" : "—";
    });
}

// ─── Chart Series Computation ─────────────────────────────────────────────────
let apiDeliveryDate = null; // 例如 "2026/12/16"
let apiStrikes = []; // 後端回傳的近月實際履約價清單
let hasInitLiveLegs = false;

function getSpot() {
    const val = parseFloat(document.getElementById("spotPrice").value);
    return Number.isFinite(val) && val > 0 ? val : null;
}

function getIVAdj() {
    return parseFloat(document.getElementById("ivAdj").value) / 100;
}

function buildXPoints(spot) {
    const center = Math.round(spot / 50) * 50;
    const pts = [];
    for (let x = center - X_HALF_SPAN; x <= center + X_HALF_SPAN; x += X_STEP)
        pts.push(x);
    return pts;
}

function computeSeries() {
    if (!getSpot() || !apiDeliveryDate) return;
    const spot = getSpot();
    const ivAdj = getIVAdj();
    const { T, daysPerYear } = getExactTimeParams();
    const r = RISK_FREE;
    const xPts = buildXPoints(spot);

    const pnlInstant = [],
        pnlExpiry = [],
        delta = [],
        gamma = [],
        theta = [],
        vega = [];

    xPts.forEach((S) => {
        let pInst = 0,
            pExp = 0,
            d = 0,
            g = 0,
            th = 0,
            v = 0;
        legs.forEach((l) => {
            const sign = l.dir === "B" ? 1 : -1;
            const qty = l.qty || 1;
            const isC = l.type === "C";
            const iv =
                l.iv != null
                    ? Math.max(0.001, l.iv + ivAdj)
                    : Math.max(0.001, 0.25 + ivAdj);

            // T+0 盤中即時理論價值 vs 建倉成本
            const curVal = bsPrice(S, l.strike, T, r, iv, isC);
            pInst += sign * qty * (curVal - l.entryPremium);

            // 到期結算價值
            const expVal = bsPrice(S, l.strike, 0, r, iv, isC);
            pExp += sign * qty * (expVal - l.entryPremium);

            const gr = bsGreeks(S, l.strike, T, r, iv, isC, daysPerYear);
            d += sign * qty * gr.delta;
            g += sign * qty * gr.gamma;
            th += sign * qty * gr.theta;
            v += sign * qty * gr.vega;
        });
        pnlInstant.push(pInst);
        pnlExpiry.push(pExp);
        delta.push(d);
        gamma.push(g);
        theta.push(th);
        vega.push(v);
    });

    return { xPts, pnlInstant, pnlExpiry, delta, gamma, theta, vega };
}

function getSpotMetrics() {
    const spot = getSpot();
    const ivAdj = getIVAdj();
    const { T, daysPerYear, hoursPerDay } = getExactTimeParams();
    const r = RISK_FREE;

    let pnl = 0,
        d = 0,
        g = 0,
        th = 0,
        v = 0;
    legs.forEach((l) => {
        const sign = l.dir === "B" ? 1 : -1;
        const qty = l.qty || 1;
        const isC = l.type === "C";
        const iv =
            l.iv != null
                ? Math.max(0.001, l.iv + ivAdj)
                : Math.max(0.001, 0.25 + ivAdj);

        const theoNow = bsPrice(spot, l.strike, T, r, iv, isC);
        pnl += sign * qty * (theoNow - l.entryPremium);

        const gr = bsGreeks(spot, l.strike, T, r, iv, isC, daysPerYear);
        d += sign * qty * gr.delta;
        g += sign * qty * gr.gamma;
        th += sign * qty * gr.theta;
        v += sign * qty * gr.vega;
    });

    return {
        pnl,
        delta: d,
        gamma: g,
        thetaDay: th,
        thetaHour: th / hoursPerDay,
        vega: v,
    };
}

// ─── Charts Initialization & Rendering ────────────────────────────────────────
function chartOpts(yLabel) {
    return {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        plugins: {
            legend: { display: false },
            tooltip: {
                mode: "index",
                intersect: false,
                callbacks: {
                    title: (ctx) =>
                        `指數: ${Number(ctx[0].label).toLocaleString()}`,
                    label: (ctx) => {
                        if (
                            ctx.dataset.label === "零線" ||
                            ctx.dataset.label === "現貨位置"
                        )
                            return null;
                        const v = ctx.raw;
                        if (v == null) return null;
                        return ` ${ctx.dataset.label || yLabel}: ${v >= 0 ? "+" : ""}${v.toFixed(4)}`;
                    },
                },
                backgroundColor: "#ffffff",
                borderColor: "#dde1ee",
                borderWidth: 1,
                titleColor: "#4f46e5",
                bodyColor: "#1e293b",
            },
        },
        scales: {
            x: {
                ticks: {
                    color: "#9399b0",
                    maxTicksLimit: 8,
                    callback: function (value) {
                        return Number(
                            this.getLabelForValue(value),
                        ).toLocaleString();
                    },
                },
                grid: { color: "#eef0f7" },
            },
            y: {
                ticks: { color: "#9399b0" },
                grid: { color: "#eef0f7" },
            },
        },
    };
}

function initCharts() {
    charts.payoff = new Chart(document.getElementById("payoffChart"), {
        type: "line",
        data: {
            labels: [],
            datasets: [
                {
                    label: "盤中即時損益 (T+0)",
                    data: [],
                    borderColor: "#4f46e5",
                    borderWidth: 2.2,
                    pointRadius: 0,
                    fill: {
                        target: { value: 0 },
                        above: "rgba(34,197,94,0.08)",
                        below: "rgba(239,68,68,0.08)",
                    },
                    tension: 0.2,
                },
                {
                    label: "到期結算損益",
                    data: [],
                    borderColor: "#94a3b8",
                    borderWidth: 1.3,
                    borderDash: [5, 5],
                    pointRadius: 0,
                    fill: false,
                    tension: 0,
                },
                {
                    label: "零線",
                    data: [],
                    borderColor: "#334155",
                    borderWidth: 1,
                    borderDash: [3, 3],
                    pointRadius: 0,
                    fill: false,
                },
                {
                    label: "現貨位置",
                    data: [],
                    borderColor: "#f59e0b",
                    backgroundColor: "#f59e0b",
                    pointRadius: 5,
                    pointHoverRadius: 7,
                    showLine: false,
                },
            ],
        },
        options: chartOpts("損益"),
    });

    const mkChart = (id, color, label) =>
        new Chart(document.getElementById(id), {
            type: "line",
            data: {
                labels: [],
                datasets: [
                    {
                        label,
                        data: [],
                        borderColor: color,
                        borderWidth: 1.8,
                        pointRadius: 0,
                        fill: false,
                        tension: 0.2,
                    },
                    {
                        label: "零線",
                        data: [],
                        borderColor: "#cbd5e1",
                        borderWidth: 1,
                        borderDash: [3, 3],
                        pointRadius: 0,
                        fill: false,
                    },
                ],
            },
            options: chartOpts(label),
        });

    charts.delta = mkChart("deltaChart", "#16a34a", "Delta");
    charts.gamma = mkChart("gammaChart", "#ea580c", "Gamma");
    charts.theta = mkChart("thetaChart", "#dc2626", "Theta");
    charts.vega = mkChart("vegaChart", "#9333ea", "Vega");
}

function updateCharts() {
    if (!getSpot() || !apiDeliveryDate) return;
    if (legs.length === 0) {
        Object.values(charts).forEach((ch) => {
            ch.data.labels = [];
            ch.data.datasets.forEach((ds) => {
                ds.data = [];
            });
            ch.update("none");
        });
        updatePortfolioInfo(null);
        updateCostReturn();
        return;
    }

    const { xPts, pnlInstant, pnlExpiry, delta, gamma, theta, vega } =
        computeSeries();
    const labels = xPts.map(String);
    const zeros = xPts.map(() => 0);

    const spot = getSpot();
    const closestIdx = xPts.reduce(
        (best, x, i) =>
            Math.abs(x - spot) < Math.abs(xPts[best] - spot) ? i : best,
        0,
    );
    charts.payoff.data.datasets[3].data = xPts.map((_, i) =>
        i === closestIdx ? pnlInstant[i] : null,
    );

    charts.payoff.data.labels = labels;
    charts.payoff.data.datasets[0].data = pnlInstant;
    charts.payoff.data.datasets[1].data = pnlExpiry;
    charts.payoff.data.datasets[2].data = zeros;
    charts.payoff.update("none");

    const setGreek = (ch, data) => {
        ch.data.labels = labels;
        ch.data.datasets[0].data = data;
        ch.data.datasets[1].data = zeros;
        ch.update("none");
    };
    setGreek(charts.delta, delta);
    setGreek(charts.gamma, gamma);
    setGreek(charts.theta, theta);
    setGreek(charts.vega, vega);

    const m = getSpotMetrics();
    updatePortfolioInfo(m);
    updateCostReturn();
}

// ─── Portfolio Summary Tiles ──────────────────────────────────────────────────
function updatePortfolioInfo(metrics) {
    const netPrem = legs.reduce(
        (s, l) => s + (l.dir === "B" ? 1 : -1) * (l.qty || 1) * l.entryPremium,
        0,
    );
    const isDebit = netPrem >= 0;

    document.getElementById("tileNet").textContent = legs.length
        ? `${isDebit ? "淨支出 " : "淨收入 "}${Math.abs(netPrem).toFixed(0)} 點`
        : "—";
    document.getElementById("tileNet").className =
        "tile-value " +
        (legs.length ? (isDebit ? "negative" : "positive") : "");

    if (metrics) {
        const p = metrics.pnl;
        document.getElementById("tileSpotPnl").textContent =
            `${p >= 0 ? "+" : ""}${p.toFixed(1)} 點`;
        document.getElementById("tileSpotPnl").className =
            "tile-value " + (p >= 0 ? "positive" : "negative");
        document.getElementById("tileSpotDelta").textContent =
            `${metrics.delta >= 0 ? "+" : ""}${metrics.delta.toFixed(3)}`;
        document.getElementById("tileSpotGamma").textContent =
            metrics.gamma.toExponential(2);
        document.getElementById("tileSpotTheta").textContent =
            `${metrics.thetaDay >= 0 ? "+" : ""}${metrics.thetaDay.toFixed(1)} / ${metrics.thetaHour >= 0 ? "+" : ""}${metrics.thetaHour.toFixed(2)}h`;
        document.getElementById("tileSpotVega").textContent =
            `${metrics.vega >= 0 ? "+" : ""}${metrics.vega.toFixed(2)}`;
    } else {
        [
            "tileSpotPnl",
            "tileSpotDelta",
            "tileSpotGamma",
            "tileSpotTheta",
            "tileSpotVega",
        ].forEach((id) => {
            document.getElementById(id).textContent = "—";
        });
    }
}

function updateCostReturn() {
    const cost = parseFloat(document.getElementById("userCost").value);
    const el = document.getElementById("costReturn");
    if (!cost || cost <= 0 || legs.length === 0) {
        el.textContent = "—";
        el.style.color = "#3d4460";
        return;
    }
    const m = getSpotMetrics();
    const pct = (m.pnl / cost) * 100;
    el.textContent = `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%（即時浮動報酬率）`;
    el.style.color = pct >= 0 ? "#16a34a" : "#dc2626";
}

// TODO: delete this 
// ─── WebSocket & 盤中即時報價處理 ──────────────────────────────────────────────
// function setBadge(state, text) {
//     const b = document.getElementById("connBadge");
//     b.className = `conn-badge ${state}`;
//     b.textContent = text;
// }
// FIXME : delete commen
function toggleWebSocket() {
    // if (wsConn) {
    //     wsConn.close();
    //     wsConn = null;
    //     setBadge("offline", "離線手動");
    //     document.getElementById("btnWsToggle").textContent = "連線";
    //     return;
    // }
    // const url = document.getElementById("wsUrl").value.trim();
    const url = "ws://127.0.0.1:8000/ws/quotes";
    try {
        wsConn = new WebSocket(url);
        wsConn.onopen = () => {
            // stopSimFeed();
            // setBadge("live", "API 已連線");
            // document.getElementById("btnWsToggle").textContent = "斷線";
            sendSubscriptionToWS();
        };
        wsConn.onmessage = (evt) => {
            // 接收來自 Python 券商 API 橋接器的 JSON 報價格式：
            // { "spot": 48925, "quotes": { "P_49000": 1380, "P_48000": 980 } }
            const payload = JSON.parse(evt.data);
            scheduleTickRender(payload);
        };
        wsConn.onerror = () => {
            alert(
                "無法連線至本地 Python 報價伺服器，請確認後端已啟動，或先點擊下方「啟動盤中模擬報價」測試！",
            );
        };
        wsConn.onclose = () => {
            wsConn = null;
            // setBadge("offline", "離線手動");
            // document.getElementById("btnWsToggle").textContent = "連線";
        };
    } catch (err) {
        alert("WebSocket URL 格式錯誤");
    }
}

function sendSubscriptionToWS() {
    if (!wsConn || wsConn.readyState !== WebSocket.OPEN) return;
    const contracts = legs.map((l) => ({ type: l.type, strike: l.strike }));
    wsConn.send(JSON.stringify({ action: "subscribe", contracts }));
}
let pendingPayload = null;
let rafScheduled = false;

function scheduleTickRender(payload) {
    // 若同一個畫面週期內收到多筆推播，只保留最新的一筆
    pendingPayload = payload;
    if (rafScheduled) return;
    rafScheduled = true;

    requestAnimationFrame(() => {
        rafScheduled = false;
        if (pendingPayload) {
            applyIncomingTick(pendingPayload);
            pendingPayload = null;
        }
    });
}

function applyIncomingTick(payload) {
    console.log("hello")
    console.log(payload)
    if (payload.strikes && payload.strikes.length > 0) {
        apiStrikes = payload.strikes;
    }

    if (payload.delivery_date) {
        apiDeliveryDate = payload.delivery_date;
        const elExp = document.getElementById("deliveryDate");
        if (elExp) elExp.value = `${payload.delivery_date} 13:30`;
    }

    if (payload.spot != null) {
        document.getElementById("spotPrice").value = payload.spot;
    }

    if (payload.ts) {
        const elTime = document.getElementById("lastTickTime");
        if (elTime) {
            elTime.value = new Date(payload.ts * 1000).toLocaleTimeString(
                "zh-TW",
                {
                    hour12: false,
                },
            );
        }
    }

    // 首次收到真實現貨價後，自動以實際 ATM 履約價載入預設策略並訂閱
    if (!hasInitLiveLegs && payload.spot != null) {
        hasInitLiveLegs = true;
        applyStrategy(true);
    }

    if (payload.quotes) {
        legs.forEach((l) => {
            const key = `${l.type}_${l.strike}`;
            if (payload.quotes[key] != null) {
                l.livePrice = payload.quotes[key];
                const inputEl = document.getElementById(`llp_${l.id}`);
                if (inputEl) inputEl.value = l.livePrice.toFixed(1);

                // 若建倉成本尚未填寫 (0)，先自動帶入首筆實際市價，讓損益從真實報價起算
                if (!l.entryPremium || l.entryPremium === 0) {
                    l.entryPremium = l.livePrice;
                    const epEl = document.getElementById(`lep_${l.id}`);
                    if (epEl) epEl.value = l.entryPremium.toFixed(1);
                }
            }
        });
    }
    recalcIVs();
    updateCharts();
}

// TODO : delete this
// 內建盤中即時模擬器（無須開啟 Python 即可展示即時跳動與反推 IV）
// function toggleSimFeed() {
//     if (simTimer) {
//         stopSimFeed();
//         setBadge("offline", "離線手動");
//     } else {
//         if (wsConn) wsConn.close();
//         setBadge("sim", "盤中模擬中");
//         const btn = document.getElementById("btnSimToggle");
//         btn.classList.add("active");
//         btn.textContent = "⏹ 停止盤中模擬報價";

//         simTimer = setInterval(() => {
//             const curSpot = getSpot();
//             const shock = Math.round((Math.random() - 0.495) * 30);
//             const nextSpot = curSpot + shock;
//             const { T } = getExactTimeParams();

//             const quotes = {};
//             legs.forEach((l) => {
//                 const baseIv = l.iv || 0.35;
//                 // 模擬盤中波動率微幅跳動 + 標的移動帶動的權利金變化
//                 const noisyIv = Math.max(
//                     0.05,
//                     baseIv + (Math.random() - 0.5) * 0.004,
//                 );
//                 const newTheo = bsPrice(
//                     nextSpot,
//                     l.strike,
//                     T,
//                     RISK_FREE,
//                     noisyIv,
//                     l.type === "C",
//                 );
//                 quotes[`${l.type}_${l.strike}`] = Math.max(
//                     1,
//                     Math.round(newTheo * 2) / 2,
//                 );
//             });

//             applyIncomingTick({ spot: nextSpot, quotes });
//         }, 800);
//     }
// }

// function stopSimFeed() {
//     if (simTimer) {
//         clearInterval(simTimer);
//         simTimer = null;
//     }
//     const btn = document.getElementById("btnSimToggle");
//     btn.classList.remove("active");
//     btn.textContent = "⚡ 啟動盤中模擬報價 (Demo)";
// }

// ─── Event Handlers ───────────────────────────────────────────────────────────
function onParamChange() {
    recalcIVs();
    updateCharts();
}

function onTimeConfigChange() {
    recalcIVs();
    updateCharts();
}

function onIVChange() {
    const v = parseInt(document.getElementById("ivAdj").value);
    document.getElementById("ivAdjVal").textContent =
        `${v >= 0 ? "+" : ""}${v}%`;
    updateCharts();
}

function snapToRealStrike(target) {
    if (!apiStrikes.length) return Math.round(target / 100) * 100;
    return apiStrikes.reduce((best, s) =>
        Math.abs(s - target) < Math.abs(best - target) ? s : best,
    );
}

// ─── Strategy Templates ───────────────────────────────────────────────────────
const STRATEGIES = {
    bull_put_49000_48000: {
        name: "賣權看多價差 Bull Put Spread (SP 49000 + BP 48000)",
        icon: "🔥",
        hint: "這是委託人指定的盤中組合範例：<strong>賣出 49000 Put (SP 49000)</strong> 收取高權利金，同時<strong>買入 48000 Put (BP 48000)</strong> 鎖定下方最大風險。兩腳合成為單一商品，可切換早盤/夜盤觀察 Theta 收租變化。",
        fixedSpot: 48500,
        legs: [
            {
                type: "P",
                dir: "S",
                fixedStrike: 36000,
                premium: 780,
                label: "SP 36000（賣出 Put 收租腳）",
                tagClass: "tag-sell-put",
            },
            {
                type: "P",
                dir: "B",
                fixedStrike: 35000,
                premium: 360,
                label: "BP 35000（買入 Put 保護腳）",
                tagClass: "tag-buy-put",
            },
        ],
    },
    bull_call_spread: {
        name: "多頭買權價差 Bull Call Spread",
        icon: "📈",
        hint: "請將<strong>買入 Call</strong> 設於較低履約價（靠近現貨），<strong>賣出 Call</strong> 設於較高履約價（價外）。兩腳同月份到期。",
        legs: [
            {
                type: "C",
                dir: "B",
                strikeOffset: -300,
                premium: 520,
                label: "買入 Call（低履約價）",
                tagClass: "tag-buy-call",
            },
            {
                type: "C",
                dir: "S",
                strikeOffset: +300,
                premium: 240,
                label: "賣出 Call（高履約價）",
                tagClass: "tag-sell-call",
            },
        ],
    },
    bear_put_spread: {
        name: "空頭賣權價差 Bear Put Spread",
        icon: "📉",
        hint: "請將<strong>買入 Put</strong> 設於較高履約價（靠近現貨），<strong>賣出 Put</strong> 設於較低履約價（價外）。",
        legs: [
            {
                type: "P",
                dir: "B",
                strikeOffset: +300,
                premium: 540,
                label: "買入 Put（高履約價）",
                tagClass: "tag-buy-put",
            },
            {
                type: "P",
                dir: "S",
                strikeOffset: -300,
                premium: 250,
                label: "賣出 Put（低履約價）",
                tagClass: "tag-sell-put",
            },
        ],
    },
    long_straddle: {
        name: "買進跨式 Long Straddle",
        icon: "⚡",
        hint: "兩腳皆設為<strong>同一履約價（ATM 平價）</strong>。預期大波動但方向未明時使用。",
        legs: [
            {
                type: "C",
                dir: "B",
                strikeOffset: 0,
                premium: 380,
                label: "買入 Call（平價）",
                tagClass: "tag-buy-call",
            },
            {
                type: "P",
                dir: "B",
                strikeOffset: 0,
                premium: 380,
                label: "買入 Put（平價）",
                tagClass: "tag-buy-put",
            },
        ],
    },
    short_straddle: {
        name: "賣出跨式 Short Straddle",
        icon: "🎯",
        hint: "同時賣出平價 Call 與 Put，賺取雙倍時間價值（正 Theta），但需嚴防單邊突破的 Gamma 風險。",
        legs: [
            {
                type: "C",
                dir: "S",
                strikeOffset: 0,
                premium: 380,
                label: "賣出 Call（平價）",
                tagClass: "tag-sell-call",
            },
            {
                type: "P",
                dir: "S",
                strikeOffset: 0,
                premium: 380,
                label: "賣出 Put（平價）",
                tagClass: "tag-sell-put",
            },
        ],
    },
    long_strangle: {
        name: "買進勒式 Long Strangle",
        icon: "🌪️",
        hint: "買入價外 Call 與價外 Put，成本較跨式低，但需更大波動才能獲利。",
        legs: [
            {
                type: "C",
                dir: "B",
                strikeOffset: +400,
                premium: 210,
                label: "買入 Call（價外）",
                tagClass: "tag-buy-call",
            },
            {
                type: "P",
                dir: "B",
                strikeOffset: -400,
                premium: 210,
                label: "買入 Put（價外）",
                tagClass: "tag-buy-put",
            },
        ],
    },
    short_strangle: {
        name: "賣出勒式 Short Strangle",
        icon: "📦",
        hint: "賣出價外 Call 與價外 Put，獲利區間寬廣，適合盤整收租。",
        legs: [
            {
                type: "C",
                dir: "S",
                strikeOffset: +400,
                premium: 210,
                label: "賣出 Call（價外）",
                tagClass: "tag-sell-call",
            },
            {
                type: "P",
                dir: "S",
                strikeOffset: -400,
                premium: 210,
                label: "賣出 Put（價外）",
                tagClass: "tag-sell-put",
            },
        ],
    },
    calendar_spread: {
        name: "時間價差 Calendar Spread",
        icon: "🗓️",
        hint: "賣出近月選擇權、買進遠月選擇權，賺取近月 Theta 加速衰退的時間差。",
        legs: [
            {
                type: "C",
                dir: "S",
                strikeOffset: 0,
                premium: 260,
                label: "賣出 Call（近月）",
                tagClass: "tag-sell-call",
            },
            {
                type: "C",
                dir: "B",
                strikeOffset: 0,
                premium: 480,
                label: "買入 Call（遠月）",
                tagClass: "tag-buy-call",
            },
        ],
    },
    iron_condor: {
        name: "鐵兀鷹 Iron Condor",
        icon: "🦅",
        hint: "台灣期交所將自動拆分為兩組價差計算保證金（取兩組中較大者）。建議各腳履約價間距 200～500 點，並於<strong>高 IV 環境</strong>建倉以收取足夠權利金。",
        legs: [
            {
                type: "P",
                dir: "B",
                strikeOffset: -1000,
                premium: 180,
                label: "買入 Put（保護翼，最低）",
                tagClass: "tag-buy-put",
            },
            {
                type: "P",
                dir: "S",
                strikeOffset: -500,
                premium: 320,
                label: "賣出 Put（收租腳）",
                tagClass: "tag-sell-put",
            },
            {
                type: "C",
                dir: "S",
                strikeOffset: +500,
                premium: 310,
                label: "賣出 Call（收租腳）",
                tagClass: "tag-sell-call",
            },
            {
                type: "C",
                dir: "B",
                strikeOffset: +1000,
                premium: 170,
                label: "買入 Call（保護翼，最高）",
                tagClass: "tag-buy-call",
            },
        ],
    },
    iron_butterfly: {
        name: "鐵蝴蝶 Iron Butterfly",
        icon: "🦋",
        hint: "中間兩腳（賣出 Call + 賣出 Put）履約價相同（ATM），翅膀設於等距價外，風險封頂且收租豐厚。",
        legs: [
            {
                type: "P",
                dir: "B",
                strikeOffset: -600,
                premium: 190,
                label: "買入 Put（保護翼）",
                tagClass: "tag-buy-put",
            },
            {
                type: "P",
                dir: "S",
                strikeOffset: 0,
                premium: 420,
                label: "賣出 Put（ATM）",
                tagClass: "tag-sell-put",
            },
            {
                type: "C",
                dir: "S",
                strikeOffset: 0,
                premium: 420,
                label: "賣出 Call（ATM）",
                tagClass: "tag-sell-call",
            },
            {
                type: "C",
                dir: "B",
                strikeOffset: +600,
                premium: 190,
                label: "買入 Call（保護翼）",
                tagClass: "tag-buy-call",
            },
        ],
    },
};

function onStrategySelect() {
    const key = document.getElementById("strategySelect").value;
    const panel = document.getElementById("hintPanel");
    if (!key) {
        panel.classList.remove("visible");
        return;
    }
    const s = STRATEGIES[key];
    document.getElementById("hintTitle").innerHTML = `${s.icon} ${s.name}`;
    document.getElementById("hintBody").innerHTML = s.hint;
    document.getElementById("hintLegs").innerHTML = s.legs
        .map(
            (l) => `
    <div class="hint-leg">
      <span class="leg-tag ${l.tagClass}">${l.dir === "B" ? "買" : "賣"} ${l.type}</span>
      <span>${l.label}</span>
    </div>
  `,
        )
        .join("");
    panel.classList.add("visible");
}
function applyStrategy(skipConfirm = false) {
    const key = document.getElementById("strategySelect").value;
    if (!key) {
        alert("請先選擇策略");
        return;
    }
    const spot = getSpot();
    if (!spot) {
        alert("尚未取得 API 現貨報價，請稍候再試");
        return;
    }
    if (
        !skipConfirm &&
        legs.length > 0 &&
        !confirm("套用策略將清除現有所有腳位，確定繼續？")
    )
        return;

    const s = STRATEGIES[key];
    const atm = Math.round(spot / 100) * 100;

    legs = [];
    legCounter = 0;

    s.legs.forEach((tpl) => {
        const rawStrike =
            tpl.fixedStrike != null
                ? tpl.fixedStrike
                : atm + (tpl.strikeOffset || 0);
        const strike = snapToRealStrike(rawStrike);
        legs.push({
            id: ++legCounter,
            type: tpl.type,
            dir: tpl.dir,
            strike: strike,
            entryPremium: 0,
            livePrice: 0,
            qty: 1,
            iv: null,
        });
    });

    renderLegs();
    recalcIVs();
    updateCharts();
    sendSubscriptionToWS();
}

// ─── Init (預設載入委託人要求的 SP 49000 + BP 48000 組合) ─────────────────────
document.addEventListener("DOMContentLoaded", () => {
    initCharts();
    // document.getElementById("strategySelect").value = "bull_call_spread"; // 或任一相對 ATM 的策略
    onStrategySelect();
    toggleWebSocket();

    // 每秒更新真實剩餘時間 T 與 Theta 衰減
    setInterval(() => {
        if (apiDeliveryDate && getSpot()) {
            recalcIVs();
            updateCharts();
        }
    }, 1000);
});
