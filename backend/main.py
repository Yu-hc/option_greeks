import asyncio
import json
import os
import threading
import time
from collections import deque
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime
from pathlib import Path

import shioaji as sj
from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from shioaji import BidAskFOPv1, Exchange, TickFOPv1

load_dotenv()

API_KEY = os.environ["API_KEY"]
SECRET_KEY = os.environ["SECRET_KEY"]

MAX_TICK_HISTORY = 200  # 保留最近 200 筆逐筆成交（固定記憶體上限）

api = sj.Shioaji()

state_lock = threading.Lock()
state_dirty = False


def mark_dirty():
    global state_dirty
    state_dirty = True


def _to_int(val, default: int = 0) -> int:
    """安全轉型 int / Enum / None"""
    if val is None:
        return default
    return int(getattr(val, "value", val))


# 儲存主執行緒的 asyncio Loop，供 Shioaji 背景執行緒跨執行緒推播
main_loop: asyncio.AbstractEventLoop | None = None

# 雙向映射：前端 Key ("P_49000") <-> Shioaji 商品代碼 ("TXO49000W6")
ui_key_to_code: dict[str, str] = {}
code_to_ui_key: dict[str, str] = {}
subscribed_codes: set[str] = set()
txf_target_code: str = "TXFR1"

# 逐筆成交緩衝區（皆須在 state_lock 保護下讀寫）
tick_seq = 0
tick_history: deque[dict] = deque(maxlen=MAX_TICK_HISTORY)
pending_ticks: deque[dict] = deque(maxlen=MAX_TICK_HISTORY)

# 最新盤中報價狀態
market_state: dict = {
    "spot": None,  # 等待 TXFR1 API 填入
    "spot_time": None,  # 最新 TXFR1 成交時間 (HH:MM:SS.mmm)
    "delivery_month": None,  # 近月月份，例如 "202612"
    "delivery_date": None,  # 實際到期結算日，例如 "2026/12/16"
    "strikes": [],  # 近月實際可交易的履約價清單
    "quotes": {},
}


def append_tick(
    code: str,
    price: float,
    volume: int,
    total_volume: int,
    dt: datetime,
    tick_type: int = 0,
    ui_key: str | None = None,
) -> dict:
    """需在 state_lock 保護下呼叫：寫入歷史緩衝與待推播佇列"""
    global tick_seq
    tick_seq += 1
    entry = {
        "seq": tick_seq,
        "code": code,
        "ui_key": ui_key,  # TXFR1 為 None；選擇權為例如 "P_49000"
        "price": price,
        "volume": volume,
        "total_volume": total_volume,
        "tick_type": tick_type,  # 1=外盤, 2=內盤, 0=無法判定
        "time": dt.strftime("%H:%M:%S.%f")[:-3],
        "datetime": dt.isoformat(sep=" ", timespec="milliseconds"),
    }
    tick_history.append(entry)
    pending_ticks.append(entry)
    mark_dirty()
    return entry


# ─── WebSocket 連線管理 ────────────────────────────────────────────────────────
class ConnectionManager:
    def __init__(self):
        self.active_connections: list[WebSocket] = []

    async def connect(self, websocket: WebSocket):
        await websocket.accept()
        self.active_connections.append(websocket)

    def disconnect(self, websocket: WebSocket):
        if websocket in self.active_connections:
            self.active_connections.remove(websocket)

    async def broadcast(self, message: dict):
        text_data = json.dumps(message)
        for connection in list(self.active_connections):
            try:
                await connection.send_text(text_data)
            except Exception:
                self.disconnect(connection)


manager = ConnectionManager()


async def broadcast_loop():
    """每 150ms 檢查一次是否有新報價或新 Tick，安全複製快照並推播增量給所有前端"""
    global state_dirty
    while True:
        await asyncio.sleep(0.15)
        if not state_dirty:
            continue

        with state_lock:
            if not manager.active_connections:
                # 無前端連線時仍保留 tick_history 供下次連線讀取，只清空待推播佇列
                pending_ticks.clear()
                state_dirty = False
                continue

            new_ticks = list(pending_ticks)
            pending_ticks.clear()
            snapshot = {
                "type": "update",
                "spot": market_state["spot"],
                "spot_time": market_state["spot_time"],
                "delivery_month": market_state["delivery_month"],
                "delivery_date": market_state["delivery_date"],
                "quotes": dict(market_state["quotes"]),
                "new_ticks": new_ticks,  # 本區間新增的逐筆成交（舊→新）
                "ts": time.time(),
            }
            state_dirty = False

        await manager.broadcast(snapshot)


# ─── Shioaji 即時回呼 (執行於 Shioaji 背景 Thread) ──────────────────────────────
def on_tick(exchange: Exchange, tick: TickFOPv1):
    # 略過開盤前試撮 Tick
    if getattr(tick, "simtrade", False):
        return

    price = float(tick.close)
    raw_dt = getattr(tick, "datetime", None)
    tick_dt = raw_dt if isinstance(raw_dt, datetime) else datetime.now()
    volume = _to_int(getattr(tick, "volume", 0))
    total_volume = _to_int(getattr(tick, "total_volume", 0))
    tick_type = _to_int(getattr(tick, "tick_type", 0))

    print(
        f"{tick_dt} | {tick.code} | 成交價: {price} | 單量: {volume} | 總量: {total_volume}",
        flush=True,
    )

    # 1. 若為台指期近月 (TXFR1)，更新現貨/期貨基準價 spot 並記錄 Tick 歷史
    if tick.code in ("TXFR1", txf_target_code):
        if price > 0:
            with state_lock:
                market_state["spot"] = price
                market_state["spot_time"] = tick_dt.strftime("%H:%M:%S.%f")[:-3]
                append_tick(
                    code=tick.code,
                    price=price,
                    volume=volume,
                    total_volume=total_volume,
                    dt=tick_dt,
                    tick_type=tick_type,
                )
        return

    # 2. 已訂閱的選擇權腳位 -> 更新對應權利金
    ui_key = code_to_ui_key.get(tick.code)
    if ui_key and price > 0:
        with state_lock:
            market_state["quotes"][ui_key] = price
            # 若希望選擇權逐筆也混入同一份 tick_history 推播，取消下方註解：
            # append_tick(
            #     code=tick.code,
            #     price=price,
            #     volume=volume,
            #     total_volume=total_volume,
            #     dt=tick_dt,
            #     tick_type=tick_type,
            #     ui_key=ui_key,
            # )
            mark_dirty()


def on_bidask(exchange: Exchange, bidask: BidAskFOPv1):
    """選擇權價外常無成交 Tick，用最佳買賣價中價 (Mid Price) 即時更新 IV 更準確"""
    if getattr(bidask, "simtrade", False):
        return
    ui_key = code_to_ui_key.get(bidask.code)
    if not ui_key:
        return

    bid = float(bidask.bid_price[0]) if bidask.bid_price else 0.0
    ask = float(bidask.ask_price[0]) if bidask.ask_price else 0.0
    if bid > 0 and ask > 0:
        with state_lock:
            market_state["quotes"][ui_key] = round((bid + ask) / 2.0, 2)
            mark_dirty()


# ─── 建立近月 TXO 合約索引與動態訂閱 ──────────────────────────────────────────
def build_txo_contract_map():
    global txf_target_code
    txf_r1 = api.contracts.get("TXFR1")
    if txf_r1 and getattr(txf_r1, "target_code", None):
        txf_target_code = txf_r1.target_code

    options = api.contracts.options("TXO")
    if not options:
        return

    front_month = min(opt.delivery_month for opt in options if opt.delivery_month)
    delivery_date = None
    strikes_set: set[int] = set()

    for opt in options:
        if opt.delivery_month == front_month:
            if not delivery_date and getattr(opt, "delivery_date", None):
                delivery_date = str(opt.delivery_date)
            right = (
                "C"
                if str(opt.option_right).endswith("C") or opt.option_right == "C"
                else "P"
            )
            strike = int(float(opt.strike_price))
            strikes_set.add(strike)
            ui_key = f"{right}_{strike}"
            ui_key_to_code[ui_key] = opt.code
            code_to_ui_key[opt.code] = ui_key

    with state_lock:
        market_state["delivery_month"] = front_month
        market_state["delivery_date"] = delivery_date
        market_state["strikes"] = sorted(strikes_set)
        mark_dirty()

    print(
        f"已載入 {front_month} (結算日 {delivery_date}) TXO 合約，共 {len(ui_key_to_code)} 檔"
    )


def subscribe_frontend_legs(contracts: list[dict]):
    """根據前端傳來的 [{'type': 'P', 'strike': 49000}] 向 Shioaji 請求 Snapshot 並訂閱 Tick/BidAsk"""
    new_contract_objs = []
    for c in contracts:
        ui_key = f"{c['type']}_{int(c['strike'])}"
        code = ui_key_to_code.get(ui_key)
        if not code:
            print(f"找不到對應的選擇權合約: {ui_key}")
            continue

        contract_obj = api.contracts.get(code)
        if contract_obj is None:
            continue

        new_contract_objs.append((ui_key, code, contract_obj))

    # 先拉一次 Snapshot 填入初始報價，避免冷門履約價等待下一筆 Tick 期間空白
    if new_contract_objs:
        try:
            snaps = api.snapshots([item[2] for item in new_contract_objs])
            updates = {}
            for (ui_key, code, _), snap in zip(new_contract_objs, snaps):
                buy = float(getattr(snap, "buy_price", 0) or 0)
                sell = float(getattr(snap, "sell_price", 0) or 0)
                close = float(getattr(snap, "close", 0) or 0)
                if buy > 0 and sell > 0:
                    updates[ui_key] = round((buy + sell) / 2.0, 2)
                elif close > 0:
                    updates[ui_key] = close
            if updates:
                with state_lock:
                    market_state["quotes"].update(updates)
                    mark_dirty()
        except Exception as e:
            print(f"Snapshot 查詢失敗: {e}")

        # 訂閱即時 Tick 與 BidAsk
        for _, code, contract_obj in new_contract_objs:
            if code not in subscribed_codes:
                api.subscribe(contract_obj, quote_type=sj.QuoteType.Tick)  # type: ignore
                api.subscribe(contract_obj, quote_type=sj.QuoteType.BidAsk)  # type: ignore
                subscribed_codes.add(code)
                print(f"已向 Shioaji 訂閱選擇權: {code}")


# ─── FastAPI 生命週期與路由 ────────────────────────────────────────────────────
@asynccontextmanager
async def lifespan(app: FastAPI):
    global main_loop
    main_loop = asyncio.get_running_loop()

    print("正在登入 Shioaji API...")
    api.login(api_key=API_KEY, secret_key=SECRET_KEY, subscribe_trade=False)
    api.set_on_tick_fop_v1_callback(on_tick)  # type: ignore
    api.set_on_bidask_fop_v1_callback(on_bidask)  # type: ignore
    build_txo_contract_map()

    # 訂閱台指期近月 (TXFR1) 作為即時 Spot 價格來源
    txf_contract = api.contracts.get("TXFR1")
    if txf_contract:
        try:
            snapshots = api.snapshots([txf_contract])  # type: ignore
            if snapshots:
                snap = snapshots[0]
                sec, nsec = divmod(snap.ts, 1_000_000_000)
                snap_dt = datetime.fromtimestamp(sec, tz=UTC).replace(
                    microsecond=nsec // 1000, tzinfo=None
                )
                volume = _to_int(getattr(snap, "volume", 0))
                total_volume = _to_int(getattr(snap, "total_volume", 0))
                print(
                    f"{snap_dt} | {snap.code} | 成交價: {snap.close} | 單量: {volume} | 總量: {total_volume}",
                    flush=True,
                )
                if snap.close and float(snap.close) > 0:
                    spot_price = float(snap.close)
                    with state_lock:
                        market_state["spot"] = spot_price
                        market_state["spot_time"] = snap_dt.strftime("%H:%M:%S.%f")[:-3]
                        append_tick(
                            code=getattr(snap, "code", "TXFR1"),
                            price=spot_price,
                            volume=volume,
                            total_volume=total_volume,
                            dt=snap_dt,
                            tick_type=_to_int(getattr(snap, "tick_type", 0)),
                        )
        except Exception as e:
            print(f"TXFR1 Snapshot 查詢失敗: {e}", flush=True)
        api.subscribe(contract=txf_contract, quote_type=sj.QuoteType.Tick)  # type: ignore
        print(f"已訂閱近月台指期: TXFR1 (target={txf_target_code})", flush=True)

    # 啟動背景推播協程 (不會阻塞 FastAPI 啟動)
    broadcaster_task = asyncio.create_task(broadcast_loop())

    try:
        yield  # FastAPI 在這裡開始正式接收 HTTP 與 WebSocket 請求
    finally:
        # 伺服器關閉時，先取消背景推播任務，再登出 Shioaji
        broadcaster_task.cancel()
        with suppress(asyncio.CancelledError):
            await broadcaster_task

        print("正在登出 Shioaji API...")
        with suppress(Exception):
            api.logout()


app = FastAPI(title="TXO Intraday Shioaji Server", lifespan=lifespan)

FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"
app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")


@app.get("/")
def serve_index():
    return FileResponse(str(FRONTEND_DIR / "index.html"))


def get_market_snapshot() -> dict:
    with state_lock:
        return {
            "type": "snapshot",
            "spot": market_state["spot"],
            "spot_time": market_state["spot_time"],
            "delivery_month": market_state["delivery_month"],
            "delivery_date": market_state["delivery_date"],
            "strikes": list(market_state["strikes"]),
            "quotes": dict(market_state["quotes"]),
            "ticks": list(tick_history),  # 完整滾動歷史（舊→新，最多 200 筆）
            "ts": time.time(),
        }


@app.websocket("/ws/quotes")
async def websocket_endpoint(websocket: WebSocket):
    await manager.connect(websocket)
    print("前端網頁已成功連線 WebSocket！")
    try:
        # 連線時立即發送最新期貨價、報價與已累積的 tick_history
        await websocket.send_text(json.dumps(get_market_snapshot()))

        while True:
            data = await websocket.receive_text()
            msg = json.loads(data)
            if msg.get("action") == "subscribe":
                contracts = msg.get("contracts", [])
                print(f"收到前端訂閱合約: {contracts}")
                await asyncio.to_thread(subscribe_frontend_legs, contracts)
                await websocket.send_text(json.dumps(get_market_snapshot()))

    except WebSocketDisconnect:
        manager.disconnect(websocket)
        print("前端已斷開連線")
