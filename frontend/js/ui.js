"use strict";

import { renderChartsOnly } from "./charts.js";
import { dom, state } from "./config.js";
import { fmtGamma, fmtInt, fmtNum, fmtSignedInt, pnlClass } from "./format.js";
import {
    buildMatrixPrices,
    computeSeriesData,
    evaluatePortfolioAt,
    getExactTimeParams,
    getLegIvLabel,
} from "./portfolio.js";

/* =====================================================================
 * DOM Rendering (Masthead, Legs, Tick Stream, KPIs, Matrix, CSV)
 * ===================================================================== */
export function renderMasthead() {
    const hasSpot = state.spot != null && Number.isFinite(state.spot);
    dom.spotDisplay.textContent = hasSpot ? fmtInt(state.spot) : "—";
    if (document.activeElement !== dom.spotInput) {
        dom.spotInput.value = hasSpot ? String(state.spot) : "";
    }
    dom.spotDisplay.hidden = state.mode === "manual";
    dom.spotInput.hidden = state.mode !== "manual";

    if (hasSpot && state.prevClose != null && state.prevClose > 0) {
        const diff = state.spot - state.prevClose;
        const pct = (diff / state.prevClose) * 100;
        dom.spotChange.textContent = `${fmtSignedInt(diff)} (${fmtNum(pct, 2, true)}%)`;
        dom.spotChange.className = `spot-change tabular ${pnlClass(diff)}`;
    } else {
        dom.spotChange.textContent = "—";
        dom.spotChange.className = "spot-change tabular is-flat";
    }

    if (state.mode === "manual") {
        dom.tickTime.textContent = state.lastTickTime
            ? `${state.lastTickTime} (手動)`
            : "手動模式";
    } else if (state.wsStatus === "connecting") {
        dom.tickTime.textContent = "WS 連線中...";
    } else if (state.wsStatus === "error") {
        dom.tickTime.textContent = "WS 連線失敗（重試請點模式）";
    } else if (state.wsStatus === "closed") {
        dom.tickTime.textContent = state.lastTickTime
            ? `${state.lastTickTime} (已斷線)`
            : "WS 已斷線";
    } else {
        dom.tickTime.textContent =
            state.lastTickTime || "WS 已連線，等待首筆報價...";
    }

    if (document.activeElement !== dom.settlementDate) {
        dom.settlementDate.value = state.settlementDate;
    }

    const { T, calendarDaysLeft, totalHoursLeft } = getExactTimeParams();
    if (dom.exactTVal) dom.exactTVal.textContent = `${T.toFixed(5)} 年`;
    if (dom.exactHoursVal)
        dom.exactHoursVal.textContent = totalHoursLeft.toFixed(1);

    if (totalHoursLeft <= 0) {
        dom.daysLeft.textContent = "已到期";
    } else if (calendarDaysLeft < 2) {
        dom.daysLeft.textContent = `剩餘 ${totalHoursLeft.toFixed(1)} 小時`;
    } else {
        dom.daysLeft.textContent = `剩餘 ${calendarDaysLeft.toFixed(1)} 天`;
    }

    dom.modeButtons.forEach((btn) => {
        btn.setAttribute(
            "aria-checked",
            btn.dataset.mode === state.mode ? "true" : "false",
        );
    });
    dom.paletteButtons.forEach((btn) => {
        btn.setAttribute(
            "aria-checked",
            btn.dataset.palette === state.palette ? "true" : "false",
        );
    });
    dom.rangeButtons.forEach((btn) => {
        btn.setAttribute(
            "aria-checked",
            Number(btn.dataset.range) === state.priceRangePct
                ? "true"
                : "false",
        );
    });
}

export function renderLegsFull() {
    if (state.legs.length === 0) {
        dom.legsList.innerHTML =
            '<div class="leg-empty">尚未建立部位，請點擊下方按鈕或套用策略範本。</div>';
        return;
    }

    const fragment = document.createDocumentFragment();
    state.legs.forEach((leg, index) => {
        const row = document.createElement("div");
        row.className = "leg-row";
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
            <option value="C" ${leg.type === "C" ? "selected" : ""}>Call</option>
            <option value="P" ${leg.type === "P" ? "selected" : ""}>Put</option>
          </select>
        </div>
        <div class="input-group">
          <label for="leg-side-${leg.id}">方向</label>
          <select id="leg-side-${leg.id}" data-field="side">
            <option value="B" ${leg.side === "B" ? "selected" : ""}>買進 B</option>
            <option value="S" ${leg.side === "S" ? "selected" : ""}>賣出 S</option>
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

    dom.legsList.innerHTML = "";
    dom.legsList.appendChild(fragment);
}

/* 僅更新文字與未聚焦的輸入值，避免即時 Tick 中斷使用者編輯焦點 */
export function syncLegDisplaysInPlace() {
    const activeEl = document.activeElement;
    state.legs.forEach((leg, idx) => {
        const row = dom.legsList.querySelector(`[data-leg-id="${leg.id}"]`);
        if (!row) return;

        const codeEl = row.querySelector(".leg-code");
        const ivEl = row.querySelector('[data-role="iv"]');
        if (codeEl)
            codeEl.textContent = `腳位 ${idx + 1} · ${leg.side}${leg.type} ${fmtInt(leg.strike)}`;
        if (ivEl) ivEl.textContent = getLegIvLabel(leg);

        if (state.mode === "sim") {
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

export function renderTicks() {
    const fragment = document.createDocumentFragment();
    state.ticks.forEach((tick, idx) => {
        const tr = document.createElement("tr");
        if (idx === 0) tr.className = "is-latest";
        tr.dataset.price = String(tick.price);
        const cls =
            tick.delta > 0 ? "is-profit" : tick.delta < 0 ? "is-loss" : "";
        const deltaStr =
            tick.delta > 0 ? `+${fmtInt(tick.delta)}` : fmtInt(tick.delta);
        const volStr = tick.vol != null ? fmtInt(tick.vol) : "—";
        const totalStr = tick.totalVol != null ? fmtInt(tick.totalVol) : "—";

        tr.innerHTML = `
      <td class="tabular">${tick.time}</td>
      <td class="num">${fmtInt(tick.price)}</td>
      <td class="num ${cls}">${deltaStr}</td>
      <td class="num">${volStr}</td>
      <td class="num">${totalStr}</td>
    `;
        fragment.appendChild(tr);
    });
    dom.tickTbody.innerHTML = "";
    dom.tickTbody.appendChild(fragment);
}

export function renderKPIs() {
    dom.ivOffsetValue.textContent = `${fmtNum(state.ivOffsetPct, 1, true)}%`;

    if (state.legs.length === 0 || state.spot == null) {
        dom.kpiCredit.textContent = "—";
        dom.kpiCredit.className = "kpi-value tabular is-flat";
        dom.kpiCreditTwd.textContent = "—";
        dom.kpiPnl.textContent = "—";
        dom.kpiPnl.className = "kpi-value tabular is-flat";
        dom.kpiPnlTwd.textContent = "—";
        dom.kpiDelta.textContent = "—";
        dom.kpiGamma.textContent = "—";
        dom.kpiTheta.textContent = "—";
        dom.kpiThetaHour.textContent = "—";
        dom.kpiVega.textContent = "—";
        dom.marginRoi.textContent = "—";
        dom.marginRoi.className = "roi-value tabular is-flat";
        return;
    }

    let livePnlPts = 0;
    let netCreditPts = 0;
    for (const leg of state.legs) {
        const qty = Math.max(0, Number(leg.qty) || 0);
        const sign = (leg.side === "B" ? 1 : -1) * qty;
        netCreditPts += sign * (-Number(leg.entry) || 0);
        livePnlPts +=
            sign * ((Number(leg.market) || 0) - (Number(leg.entry) || 0));
    }

    const spotEval = evaluatePortfolioAt(state.spot);
    const displayPnl = state.ivOffsetPct === 0 ? livePnlPts : spotEval.t0Pnl;
    const pnlTwd = displayPnl * state.multiplier;
    const creditTwd = netCreditPts * state.multiplier;

    const creditPrefix = netCreditPts >= 0 ? "淨收入" : "淨支出";
    dom.kpiCredit.textContent = `${fmtNum(netCreditPts, 1, true)} 點`;
    dom.kpiCredit.className = `kpi-value tabular ${netCreditPts > 0 ? "is-profit" : netCreditPts < 0 ? "is-loss" : "is-flat"}`;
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

export function renderMatrix(series) {
    if (!series || state.spot == null || state.legs.length === 0) {
        state.cachedMatrixRows = [];
        dom.matrixCaption.textContent =
            state.spot == null ? "等待報價資料" : "尚未建立部位";
        dom.matrixTbody.innerHTML = "";
        return;
    }

    const prices = buildMatrixPrices(series.minS, series.maxS);
    const rows = prices.map((p) => evaluatePortfolioAt(p));
    state.cachedMatrixRows = rows;

    dom.matrixCaption.textContent = `範圍 ${fmtInt(series.minS)} 至 ${fmtInt(series.maxS)} · 點選列可鎖定上方圖表`;

    const fragment = document.createDocumentFragment();
    for (const r of rows) {
        const tr = document.createElement("tr");
        const isSpot = Math.round(r.price) === Math.round(state.spot);
        const isPin =
            state.pinnedPrice !== null &&
            Math.round(r.price) === Math.round(state.pinnedPrice);

        if (isPin) tr.className = "row-pin";
        else if (isSpot) tr.className = "row-spot";

        tr.dataset.price = String(Math.round(r.price));
        const diffPct = ((r.price - state.spot) / state.spot) * 100;
        const t0Twd = r.t0Pnl * state.multiplier;

        let tagHtml = "";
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

    dom.matrixTbody.innerHTML = "";
    dom.matrixTbody.appendChild(fragment);
}

export function updateAllVisuals(inPlaceLegs = false) {
    renderMasthead();
    if (inPlaceLegs) syncLegDisplaysInPlace();
    else renderLegsFull();
    renderTicks();
    renderKPIs();
    const series = computeSeriesData();
    renderChartsOnly();
    renderMatrix(series);
}

function fallbackCopy(text, done) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
        document.execCommand("copy");
        done();
    } catch (_err) {
        dom.copyCsv.textContent = "複製失敗";
    }
    document.body.removeChild(ta);
}

export function exportMatrixCsv() {
    if (!state.cachedMatrixRows.length || state.spot == null) return;
    const headers = [
        "台指價格",
        "距現價(%)",
        "即時損益(點)",
        "即時損益(元)",
        "結算損益(點)",
        "Delta",
        "Gamma",
        "Theta(日)",
        "Theta(時)",
        "Vega",
    ];
    const lines = [headers.join(",")];
    for (const r of state.cachedMatrixRows) {
        const diffPct = ((r.price - state.spot) / state.spot) * 100;
        lines.push(
            [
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
            ].join(","),
        );
    }
    const csv = "\uFEFF" + lines.join("\n");

    const notifyCopied = () => {
        const prev = dom.copyCsv.textContent;
        dom.copyCsv.textContent = "已複製";
        window.setTimeout(() => {
            dom.copyCsv.textContent = prev;
        }, 1500);
    };

    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard
            .writeText(csv)
            .then(notifyCopied)
            .catch(() => fallbackCopy(csv, notifyCopied));
    } else {
        fallbackCopy(csv, notifyCopied);
    }
}
