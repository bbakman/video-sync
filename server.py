"""
Video Sync sunucusu
-------------------
- /                    : Kurulum sayfası (script'i yükleme bağlantısı)
- /video-sync.user.js  : Tampermonkey script'i (bu sunucunun adresi içine yazılmış olarak)
- /demo                : Senkronu denemek için örnek video sayfası
- /ws                  : WebSocket (oda bazlı oynat / durdur / atla mesajları)

Çalıştırma:  pip install -r requirements.txt  &&  python server.py
"""

import asyncio
import json
import os
import time
from pathlib import Path

from aiohttp import web, WSMsgType

HERE = Path(__file__).parent
SCRIPT_FILE = HERE / "video-sync.user.js"

# oda kodu -> {"clients": set[WebSocketResponse], "last": dict | None}
rooms: dict[str, dict] = {}

# Gönderilebilecek emojiler (script'teki REACTIONS listesiyle aynı olmalı)
REACTIONS = {"😂", "❤️", "😡", "😮", "😭", "👍", "🔥", "💀"}
REACT_LIMIT = 6  # bir cihaz saniyede en fazla bu kadar emoji gönderebilir


def now_ms() -> int:
    return int(time.time() * 1000)


def base_urls(request: web.Request) -> tuple[str, str]:
    proto = request.headers.get("X-Forwarded-Proto", request.scheme).split(",")[0].strip()
    host = request.headers.get("X-Forwarded-Host", request.host)
    ws_proto = "wss" if proto == "https" else "ws"
    return f"{proto}://{host}", f"{ws_proto}://{host}/ws"


# ---------------------------------------------------------------- HTTP

async def userscript(request: web.Request) -> web.Response:
    http_url, ws_url = base_urls(request)
    src = SCRIPT_FILE.read_text(encoding="utf-8")
    src = src.replace("__SERVER_WS__", ws_url).replace("__SERVER_HTTP__", http_url)
    return web.Response(
        text=src,
        content_type="text/javascript",
        charset="utf-8",
        headers={"Cache-Control": "no-cache"},
    )


INDEX_HTML = """<!DOCTYPE html>
<html lang="tr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Video Sync</title>
<style>
 body{font-family:system-ui,sans-serif;max-width:560px;margin:32px auto;padding:0 16px;line-height:1.55;color:#222}
 a.btn{display:inline-block;background:#2563eb;color:#fff;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:600}
 code{background:#f1f1f1;padding:2px 6px;border-radius:4px}
 li{margin:6px 0}
</style></head><body>
<h1>Video Sync</h1>
<p>Sunucu çalışıyor. Şu an <b>__ROOMS__</b> oda, <b>__CLIENTS__</b> bağlı cihaz var.</p>
<h2>Kurulum</h2>
<ol>
 <li>Tarayıcına <b>Tampermonkey</b> eklentisini kur (bilgisayarda Chrome, Android'de Firefox).</li>
 <li>Aşağıdaki butona bas, açılan Tampermonkey sayfasında <b>Yükle / Install</b> de.</li>
</ol>
<p><a class="btn" href="/video-sync.user.js">Script'i yükle</a></p>
<h2>Kullanım</h2>
<ol>
 <li>İkiniz de aynı videoyu açın.</li>
 <li>Videonun sol üstündeki küçük <b>⟳</b> düğmesine dokun, aynı <b>oda kodunu</b> yazıp <b>Katıl</b> de.</li>
 <li>Biriniz oynat / durdur / ileri sar yaptığında diğerinde de aynısı olur.</li>
</ol>
<p>Önce denemek için iki cihazda da <a href="/demo">demo sayfasını</a> aç.</p>
</body></html>"""

DEMO_HTML = """<!DOCTYPE html>
<html lang="tr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Video Sync – Demo</title>
<style>body{font-family:system-ui,sans-serif;margin:0;padding:16px;background:#111;color:#eee}
video{width:100%;max-width:900px;display:block;margin:12px auto;background:#000}</style>
</head><body>
<p>Demo: iki cihazda bu sayfayı aç, aynı oda koduna katıl, birinde oynat.</p>
<video controls playsinline preload="metadata"
 src="https://upload.wikimedia.org/wikipedia/commons/transcoded/c/c0/Big_Buck_Bunny_4K.webm/Big_Buck_Bunny_4K.webm.480p.vp9.webm"></video>
</body></html>"""


async def index(request: web.Request) -> web.Response:
    n_clients = sum(len(r["clients"]) for r in rooms.values())
    html = INDEX_HTML.replace("__ROOMS__", str(len(rooms))).replace("__CLIENTS__", str(n_clients))
    return web.Response(text=html, content_type="text/html", charset="utf-8")


async def demo(request: web.Request) -> web.Response:
    return web.Response(text=DEMO_HTML, content_type="text/html", charset="utf-8")


async def health(request: web.Request) -> web.Response:
    return web.Response(text="ok")


# ---------------------------------------------------------------- WebSocket

async def send(ws: web.WebSocketResponse, data: dict) -> None:
    if not ws.closed:
        try:
            await ws.send_str(json.dumps(data))
        except (ConnectionResetError, RuntimeError):
            pass


async def broadcast_peers(code: str) -> None:
    room = rooms.get(code)
    if not room:
        return
    names = [c["name"] for c in room["clients"]]
    for c in list(room["clients"]):
        await send(c, {"type": "peers", "peers": names})


async def leave(ws: web.WebSocketResponse) -> None:
    code = ws.get("room")  # type: ignore[attr-defined]
    if not code:
        return
    room = rooms.get(code)
    if room:
        room["clients"].discard(ws)
        if not room["clients"]:
            rooms.pop(code, None)
        else:
            await broadcast_peers(code)
    ws["room"] = None


async def ws_handler(request: web.Request) -> web.WebSocketResponse:
    ws = web.WebSocketResponse(heartbeat=25)
    await ws.prepare(request)
    ws["room"] = None
    ws["name"] = "?"
    ws["reacts"] = []

    try:
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                data = json.loads(msg.data)
            except ValueError:
                continue
            if not isinstance(data, dict):
                continue
            kind = data.get("type")

            if kind == "ping":
                await send(ws, {"type": "pong", "t0": data.get("t0"), "server": now_ms()})

            elif kind == "join":
                await leave(ws)
                code = str(data.get("room") or "").strip().upper()[:32]
                if not code:
                    continue
                ws["room"] = code
                ws["name"] = str(data.get("name") or "?").strip()[:32] or "?"
                room = rooms.setdefault(code, {"clients": set(), "last": None, "url": None})
                room["clients"].add(ws)
                await send(ws, {"type": "joined", "room": code, "last": room["last"], "url": room["url"]})
                await broadcast_peers(code)

            elif kind == "nav":
                # biri yeni bir sayfa açtı: odadaki herkes o sayfaya gitsin
                room = rooms.get(ws["room"]) if ws["room"] else None
                url = str(data.get("url") or "")
                if not room or len(url) > 2048 or not url.startswith(("http://", "https://")):
                    continue
                if url == room["url"]:
                    continue
                room["url"] = url
                room["last"] = None  # yeni sayfa, eski video konumu artık geçersiz
                out = {"type": "nav", "url": url, "from": ws["name"]}
                for c in list(room["clients"]):
                    if c is not ws:
                        await send(c, out)

            elif kind in ("state", "tick"):
                room = rooms.get(ws["room"]) if ws["room"] else None
                if not room:
                    continue
                try:
                    pos = float(data.get("time") or 0)
                except (TypeError, ValueError):
                    pos = 0.0
                out = {
                    "type": kind,
                    "paused": bool(data.get("paused")),
                    "time": pos,
                    "event": str(data.get("event") or "")[:16],
                    "from": ws["name"],
                    "server": now_ms(),
                }
                room["last"] = out
                for c in list(room["clients"]):
                    if c is not ws:
                        await send(c, out)

            elif kind == "react":
                room = rooms.get(ws["room"]) if ws["room"] else None
                emoji = data.get("emoji")
                if not room or emoji not in REACTIONS:
                    continue
                t = now_ms()
                recent = [x for x in ws["reacts"] if t - x < 1000]
                if len(recent) >= REACT_LIMIT:
                    ws["reacts"] = recent
                    continue
                recent.append(t)
                ws["reacts"] = recent
                out = {"type": "react", "emoji": emoji, "from": ws["name"]}
                # gönderen dahil herkese: herkes kendi ekranında da görsün
                for c in list(room["clients"]):
                    await send(c, out)
    finally:
        await leave(ws)
    return ws


def make_app() -> web.Application:
    app = web.Application()
    app.router.add_get("/", index)
    app.router.add_get("/demo", demo)
    app.router.add_get("/health", health)
    app.router.add_get("/video-sync.user.js", userscript)
    app.router.add_get("/ws", ws_handler)
    return app


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "3000"))
    print(f"Video Sync sunucusu: http://localhost:{port}")
    web.run_app(make_app(), host="0.0.0.0", port=port, print=None)
