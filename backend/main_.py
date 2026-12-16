import asyncio
import json
from contextlib import asynccontextmanager, suppress
from pathlib import Path

from fastapi import FastAPI, WebSocket, WebSocketDisconnect  #type:ignore
from fastapi.responses import FileResponse  #type:ignore
from fastapi.staticfiles import StaticFiles  #type:ignore


@asynccontextmanager
async def lifespan(app: FastAPI):
    task = asyncio.create_task(mock_price_stream())
    try:
        yield
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


app = FastAPI(title="TXO Intraday Mock Server", lifespan=lifespan)


# 定位前端目錄路徑
FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"
app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")


@app.get("/")
def serve_index():
    return FileResponse(str(FRONTEND_DIR / "index.html"))


class ConnectionManager:
    def __init__(self):
        self.subscriptions: dict[WebSocket, list[dict]] = {}

    async def connect(self, websocket: WebSocket):
        await websocket.accept()
        self.subscriptions[websocket] = []

    def disconnect(self, websocket: WebSocket):
        self.subscriptions.pop(websocket, None)

    def set_subscriptions(self, websocket: WebSocket, contracts: list[dict]):
        if websocket in self.subscriptions:
            self.subscriptions[websocket] = contracts



manager = ConnectionManager()

# 儲存前端當前訂閱的腳位
current_subscriptions = []


@app.websocket("/ws/quotes")
async def websocket_endpoint(websocket: WebSocket):
    await manager.connect(websocket)
    try:
        while True:
            data = await websocket.receive_text()
            msg = json.loads(data)
            if msg.get("action") == "subscribe":
                contracts = msg.get("contracts", [])
                manager.set_subscriptions(websocket, contracts)
                quotes = {
                    f"{c['type']}_{c['strike']}_{c.get('daysOffset', 0)}": 250.0
                    for c in contracts
                }
                await websocket.send_text(json.dumps({"quotes": quotes}))
    except WebSocketDisconnect:
        manager.disconnect(websocket)



async def mock_price_stream():
    step = 0
    while True:
        await asyncio.sleep(1.0)
        if not manager.subscriptions:
            continue

        step += 1
        offset = (step % 5) * 2

        for ws, contracts in list(manager.subscriptions.items()):
            quotes = {}
            for c in contracts:
                key = f"{c['type']}_{c['strike']}_{c.get('daysOffset', 0)}"
                quotes[key] = 250.0 + (offset * 0.3)

            payload = {"spot": 48500 + offset, "quotes": quotes}
            try:
                await ws.send_text(json.dumps(payload))
            except Exception:
                manager.disconnect(ws)

