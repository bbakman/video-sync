// ==UserScript==
// @name         Video Sync – Eş zamanlı izleme
// @namespace    video-sync
// @version      1.0.0
// @description  Sayfadaki videoyu aynı odadaki diğer cihazlarla eş zamanlı oynatır (oynat / durdur / ileri-geri sar).
// @match        *://*/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @updateURL    __SERVER_HTTP__/video-sync.user.js
// @downloadURL  __SERVER_HTTP__/video-sync.user.js
// ==/UserScript==

(function () {
  'use strict';

  // ------------------------------------------------------------ ayarlar
  const SERVER = '__SERVER_WS__';     // sunucu, script'i verirken burayı kendi adresiyle doldurur
  const MIN_DURATION = 60;             // bundan kısa videolar (reklamlar vb.) yok sayılır
  const TICK_MS = 4000;                // oynatırken konum yayınlama aralığı
  const DRIFT_TICK = 1.5;              // periyodik kontrolde bu kadar saniye kayma varsa düzelt
  const DRIFT_ACTION = 0.5;            // oynat/durdur/atla komutunda bu kadar kayma varsa düzelt

  // Tampermonkey yoksa (ör. test için konsola yapıştırınca) localStorage kullan
  const store = {
    get(k, d) {
      try { if (typeof GM_getValue === 'function') return GM_getValue(k, d); } catch (e) { /* yok */ }
      const v = localStorage.getItem('vsync_' + k);
      return v === null ? d : v;
    },
    set(k, v) {
      try { if (typeof GM_setValue === 'function') return GM_setValue(k, v); } catch (e) { /* yok */ }
      localStorage.setItem('vsync_' + k, v);
    },
  };

  const isMobile = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);

  // ------------------------------------------------------------ durum
  let video = null;
  let ws = null;
  let wsRoom = null;            // bağlantının katıldığı oda
  let connected = false;
  let retry = 0;
  let retryTimer = null;
  let leader = false;           // son hareketi yapan biz miyiz (periyodik konumu o yayınlar)
  let peers = [];
  let offset = 0;               // sunucu saati - yerel saat (ms)
  let bestRtt = Infinity;
  let ignoreUntil = 0;          // uzaktan uyguladığımız değişikliğin olaylarını geri yollamamak için
  const pending = { seek: null, paused: null, until: 0 };

  // ------------------------------------------------------------ video bulma
  function pickVideo() {
    let best = null;
    let bestArea = 0;
    for (const v of document.querySelectorAll('video')) {
      if (!(v.duration >= MIN_DURATION)) continue;
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) { best = v; bestArea = area; }
    }
    return best;
  }

  const EVENTS = ['play', 'pause', 'seeked'];
  function attach(v) {
    if (video) EVENTS.forEach((e) => video.removeEventListener(e, onLocalEvent));
    video = v;
    if (video) {
      EVENTS.forEach((e) => video.addEventListener(e, onLocalEvent));
      ui.show();
    }
  }

  // ------------------------------------------------------------ yerel olaylar
  function onLocalEvent(e) {
    const t = Date.now();
    if (t < ignoreUntil) return;
    if (t < pending.until) {
      if (e.type === 'seeked' && pending.seek !== null && Math.abs(video.currentTime - pending.seek) < 0.75) {
        pending.seek = null;
        return;
      }
      if ((e.type === 'play' && pending.paused === false) || (e.type === 'pause' && pending.paused === true)) {
        pending.paused = null;
        return;
      }
    }
    leader = true;
    sendState('state', e.type);
  }

  function sendState(type, event) {
    if (!video || !connected) return;
    send({ type, event, paused: video.paused, time: video.currentTime });
  }

  // ------------------------------------------------------------ uzaktan gelen
  function serverNow() { return Date.now() + offset; }

  function applyRemote(msg, isCatchUp) {
    if (!video) return;
    if (msg.type === 'state') leader = false;

    const elapsed = msg.paused ? 0 : Math.max(0, serverNow() - msg.server) / 1000;
    const target = msg.time + elapsed;
    const drift = Math.abs(video.currentTime - target);
    const limit = msg.type === 'tick' ? DRIFT_TICK : DRIFT_ACTION;
    const t = Date.now();

    if (drift > limit) {
      pending.seek = target;
      pending.until = t + 3000;
      ignoreUntil = t + 250;
      video.currentTime = target;
    }
    if (msg.paused && !video.paused) {
      pending.paused = true;
      pending.until = t + 3000;
      video.pause();
    } else if (!msg.paused && video.paused) {
      pending.paused = false;
      pending.until = t + 3000;
      const p = video.play();
      if (p && p.catch) {
        p.catch(() => ui.toast('Oynatmak için videoya bir kez dokun', 5000));
      }
    }

    if (msg.type === 'state' && !isCatchUp) {
      const what = { play: 'oynattı', pause: 'durdurdu', seeked: 'sardı' }[msg.event] || 'eşitledi';
      ui.toast(`${msg.from} ${what} (${fmt(target)})`);
    } else if (isCatchUp) {
      ui.toast(`Odaya eşitlendi (${fmt(target)})`);
    }
  }

  // ------------------------------------------------------------ WebSocket
  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function connect() {
    clearTimeout(retryTimer);
    const room = String(store.get('room', '') || '').trim();
    if (!room || !video) return;
    if (ws) { try { ws.onclose = null; ws.close(); } catch (e) { /* yok */ } }

    wsRoom = room;
    connected = false;
    ui.render();

    let sock;
    try {
      sock = new WebSocket(SERVER);
    } catch (e) {
      ui.toast('Sunucu adresi geçersiz: ' + SERVER, 6000);
      return;
    }
    ws = sock;

    sock.onopen = () => {
      retry = 0;
      bestRtt = Infinity;
      send({ type: 'join', room, name: String(store.get('name', isMobile ? 'Telefon' : 'Bilgisayar')) });
      ping();
    };
    sock.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === 'pong') {
        const t1 = Date.now();
        const rtt = t1 - msg.t0;
        if (rtt <= bestRtt * 1.5 || rtt < 150) {
          bestRtt = Math.min(bestRtt, rtt);
          offset = msg.server - (msg.t0 + t1) / 2;
        }
      } else if (msg.type === 'joined') {
        connected = true;
        ui.render();
        if (msg.last) applyRemote(msg.last, true);
      } else if (msg.type === 'peers') {
        peers = msg.peers || [];
        ui.render();
      } else if (msg.type === 'state' || msg.type === 'tick') {
        applyRemote(msg, false);
      }
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      connected = false;
      peers = [];
      ui.render();
      const delay = Math.min(15000, 1000 * 2 ** retry++);
      retryTimer = setTimeout(connect, delay);
    };
    sock.onerror = () => { /* onclose zaten tekrar dener */ };
  }

  function ping() { send({ type: 'ping', t0: Date.now() }); }

  // ------------------------------------------------------------ arayüz
  const ui = (() => {
    let host = null;
    let root = null;
    let open = false;
    let toastTimer = null;

    function build() {
      host = document.createElement('div');
      host.style.cssText = 'position:fixed;top:10px;left:10px;z-index:2147483647;';
      root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `
        <style>
          *{box-sizing:border-box;font-family:system-ui,-apple-system,sans-serif}
          .bubble{width:36px;height:36px;border-radius:50%;border:0;background:rgba(20,20,20,.75);color:#fff;
                  font-size:18px;cursor:pointer;position:relative;padding:0}
          .dot{position:absolute;right:1px;bottom:1px;width:10px;height:10px;border-radius:50%;background:#888;border:2px solid #111}
          .dot.on{background:#22c55e}.dot.wait{background:#f59e0b}
          .panel{display:none;margin-top:6px;width:240px;background:rgba(20,20,20,.92);color:#eee;border-radius:10px;
                 padding:10px;font-size:13px;line-height:1.4}
          .panel.open{display:block}
          label{display:block;margin:6px 0 2px;color:#aaa;font-size:11px}
          input{width:100%;padding:6px 8px;border-radius:6px;border:1px solid #444;background:#222;color:#fff;font-size:14px}
          button.a{margin-top:8px;width:100%;padding:7px;border:0;border-radius:6px;background:#2563eb;color:#fff;font-size:13px;cursor:pointer}
          button.b{background:#374151}
          .st{margin-top:8px;color:#ccc}
          .toast{display:none;margin-top:6px;max-width:260px;background:rgba(20,20,20,.88);color:#fff;padding:6px 10px;
                 border-radius:8px;font-size:13px}
        </style>
        <button class="bubble" title="Video Sync">⟳<span class="dot"></span></button>
        <div class="panel">
          <b>Video Sync</b>
          <label>Oda kodu</label><input class="room" placeholder="ör. RICK" autocapitalize="characters">
          <label>İsmin</label><input class="name">
          <button class="a join">Katıl</button>
          <button class="a b sync">Herkesi bana eşitle</button>
          <div class="st"></div>
        </div>
        <div class="toast"></div>`;

      const $ = (s) => root.querySelector(s);
      $('.room').value = store.get('room', '');
      $('.name').value = store.get('name', isMobile ? 'Telefon' : 'Bilgisayar');

      $('.bubble').addEventListener('click', () => { open = !open; render(); });
      $('.join').addEventListener('click', () => {
        const room = $('.room').value.trim().toUpperCase();
        const name = $('.name').value.trim() || (isMobile ? 'Telefon' : 'Bilgisayar');
        if (!room) { toast('Bir oda kodu yaz'); return; }
        $('.room').value = room;
        store.set('room', room);
        store.set('name', name);
        retry = 0;
        connect();
      });
      $('.sync').addEventListener('click', () => {
        if (!connected) { toast('Önce odaya katıl'); return; }
        leader = true;
        sendState('state', 'sync');
        toast('Diğerleri sana eşitlendi');
      });
      // panel içindeki tuşlar sayfanın kısayollarını (boşluk = oynat vb.) tetiklemesin
      ['keydown', 'keyup', 'keypress'].forEach((t) => root.addEventListener(t, (e) => e.stopPropagation()));

      document.addEventListener('fullscreenchange', place);
      document.addEventListener('webkitfullscreenchange', place);
      place();
    }

    // Tam ekranda panel görünür kalsın diye tam ekran olan kapsayıcıya taşı
    function place() {
      if (!host) return;
      const fs = document.fullscreenElement || document.webkitFullscreenElement;
      const parent = fs && fs.tagName !== 'VIDEO' ? fs : (document.body || document.documentElement);
      if (host.parentNode !== parent) parent.appendChild(host);
    }

    function render() {
      if (!root) return;
      const $ = (s) => root.querySelector(s);
      $('.panel').classList.toggle('open', open);
      const dot = $('.dot');
      dot.className = 'dot' + (connected ? ' on' : wsRoom ? ' wait' : '');
      const st = $('.st');
      if (connected) {
        st.textContent = `Oda ${wsRoom} · ${peers.length} kişi: ${peers.join(', ')}`;
      } else if (wsRoom) {
        st.textContent = 'Bağlanıyor… (sunucu uykudaysa ~30 sn sürebilir)';
      } else {
        st.textContent = 'Bağlı değil';
      }
    }

    function toast(text, ms = 2500) {
      if (!root) return;
      const el = root.querySelector('.toast');
      el.textContent = text;
      el.style.display = 'block';
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { el.style.display = 'none'; }, ms);
    }

    function show() {
      if (!host) build();
      place();
      render();
    }

    return { show, render, toast };
  })();

  function fmt(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  // ------------------------------------------------------------ ana döngü
  setInterval(() => {
    const v = pickVideo();
    if (v && v !== video) {
      attach(v);
      if (connected && wsRoom) send({ type: 'join', room: wsRoom, name: String(store.get('name', '')) || '?' });
    }
    if (!video) return;

    // oda kodu başka bir sekmede / çerçevede değiştiyse yeniden bağlan
    const room = String(store.get('room', '') || '').trim();
    if (room && room !== wsRoom) { retry = 0; connect(); }
  }, 1500);

  setInterval(() => {
    if (leader && connected && video && !video.paused) sendState('tick', 'tick');
  }, TICK_MS);

  setInterval(() => { if (connected) ping(); }, 10000);
})();
