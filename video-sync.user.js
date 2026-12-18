// ==UserScript==
// @name         Video Sync – Eş zamanlı izleme
// @namespace    video-sync
// @version      1.1.0
// @description  Sayfadaki videoyu aynı odadaki diğer cihazlarla eş zamanlı oynatır, ekranda emoji tepkileri gösterir.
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
  // sunucudaki REACTIONS listesiyle aynı olmalı
  const REACTIONS = ['😂', '❤️', '😡', '😮', '😭', '👍', '🔥', '💀'];

  // Cihaz genelinde (tüm sekmeler) ortak değerler: isim, son oda kodu, aktif sekme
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

  // Sadece bu sekmeye ait değerler (sayfa yenilense / sonraki bölüme geçilse de sekmede kalır)
  const tabStore = (() => {
    const mem = {};
    let ss = null;
    try { ss = window.sessionStorage; ss.getItem('x'); } catch (e) { ss = null; }
    return {
      get(k) { return ss ? ss.getItem('vsync_' + k) : (mem[k] ?? null); },
      set(k, v) { if (ss) ss.setItem('vsync_' + k, v); else mem[k] = v; },
      del(k) { if (ss) ss.removeItem('vsync_' + k); else delete mem[k]; },
    };
  })();

  const isMobile = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  const defaultName = isMobile ? 'Telefon' : 'Bilgisayar';

  let tabId = tabStore.get('tab');
  if (!tabId) { tabId = Math.random().toString(36).slice(2, 10); tabStore.set('tab', tabId); }

  // ------------------------------------------------------------ durum
  let video = null;
  let ws = null;
  let wsRoom = null;            // bu sekmenin katıldığı oda (yoksa null)
  let connected = false;
  let retry = 0;
  let retryTimer = null;
  let leader = false;           // son hareketi yapan biz miyiz (periyodik konumu o yayınlar)
  let peers = [];
  let offset = 0;               // sunucu saati - yerel saat (ms)
  let bestRtt = Infinity;
  let ignoreUntil = 0;          // uzaktan uyguladığımız değişikliğin olaylarını geri yollamamak için
  let lastReact = 0;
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
    if (!connected) return;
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

  // ------------------------------------------------------------ oda: katıl / ayrıl
  function join(room) {
    wsRoom = room;
    tabStore.set('room', room);
    store.set('room', room);          // bir dahaki sefere kutuya hazır gelsin
    store.set('active', tabId);       // bu cihazda aktif sekme artık bu; diğerleri çekilir
    retry = 0;
    connect();
  }

  function leave(reason) {
    tabStore.del('room');
    wsRoom = null;
    disconnect();
    if (reason) ui.toast(reason, 4000);
  }

  function disconnect() {
    clearTimeout(retryTimer);
    if (ws) { try { ws.onclose = null; ws.close(); } catch (e) { /* yok */ } }
    ws = null;
    connected = false;
    peers = [];
    leader = false;
    ui.render();
  }

  // ------------------------------------------------------------ WebSocket
  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function connect() {
    clearTimeout(retryTimer);
    if (!wsRoom || !video) return;
    if (ws) { try { ws.onclose = null; ws.close(); } catch (e) { /* yok */ } }
    const room = wsRoom;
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
      send({ type: 'join', room, name: String(store.get('name', defaultName)) });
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
      } else if (msg.type === 'react') {
        ui.float(msg.emoji, msg.from);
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

  function react(emoji) {
    if (!connected) { ui.toast('Önce odaya katıl'); return; }
    const t = Date.now();
    if (t - lastReact < 250) return;   // basılı tutup spam'lemeyi biraz yavaşlat
    lastReact = t;
    send({ type: 'react', emoji });     // sunucu bize de geri yollar, ekranda öyle çıkar
  }

  // ------------------------------------------------------------ arayüz
  const ui = (() => {
    let host = null;
    let root = null;
    let open = false;
    let barOpen = false;
    let barTimer = null;
    let toastTimer = null;

    function build() {
      host = document.createElement('div');
      host.style.cssText = 'position:fixed;top:10px;left:10px;z-index:2147483647;';
      root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `
        <style>
          *{box-sizing:border-box;font-family:system-ui,-apple-system,"Segoe UI Emoji","Noto Color Emoji",sans-serif}
          .row{display:flex;gap:6px;align-items:center}
          .bubble{width:36px;height:36px;border-radius:50%;border:0;background:rgba(20,20,20,.75);color:#fff;
                  font-size:18px;cursor:pointer;position:relative;padding:0;flex:none}
          .emo{display:none}
          .emo.show{display:block}
          .dot{position:absolute;right:1px;bottom:1px;width:10px;height:10px;border-radius:50%;background:#888;border:2px solid #111}
          .dot.on{background:#22c55e}.dot.wait{background:#f59e0b}
          .bar{display:none;gap:2px;background:rgba(20,20,20,.85);border-radius:20px;padding:3px 6px}
          .bar.open{display:flex}
          .bar button{border:0;background:none;font-size:22px;line-height:1;padding:4px;cursor:pointer;border-radius:8px}
          .bar button:active{transform:scale(1.3)}
          .panel{display:none;margin-top:6px;width:240px;background:rgba(20,20,20,.92);color:#eee;border-radius:10px;
                 padding:10px;font-size:13px;line-height:1.4}
          .panel.open{display:block}
          label{display:block;margin:6px 0 2px;color:#aaa;font-size:11px}
          input{width:100%;padding:6px 8px;border-radius:6px;border:1px solid #444;background:#222;color:#fff;font-size:14px}
          button.a{margin-top:8px;width:100%;padding:7px;border:0;border-radius:6px;background:#2563eb;color:#fff;font-size:13px;cursor:pointer}
          button.b{background:#374151}
          button.r{background:#7f1d1d}
          .hide{display:none!important}
          .st{margin-top:8px;color:#ccc}
          .toast{display:none;margin-top:6px;max-width:260px;background:rgba(20,20,20,.88);color:#fff;padding:6px 10px;
                 border-radius:8px;font-size:13px}
          .layer{position:fixed;inset:0;pointer-events:none;overflow:hidden}
          .fly{position:absolute;display:flex;flex-direction:column;align-items:center;transform-origin:center bottom;
               animation:fly 2.8s ease-out forwards;will-change:transform,opacity}
          .fly .e{font-size:56px;line-height:1;filter:drop-shadow(0 2px 4px rgba(0,0,0,.5))}
          .fly .n{margin-top:2px;font-size:12px;color:#fff;background:rgba(0,0,0,.55);padding:1px 6px;border-radius:8px;white-space:nowrap}
          @keyframes fly{
            0%{transform:translateY(0) scale(.4);opacity:0}
            12%{transform:translateY(-20px) scale(1.25);opacity:1}
            25%{transform:translateY(-60px) scale(1)}
            80%{opacity:1}
            100%{transform:translateY(var(--rise,-50vh)) scale(1);opacity:0}
          }
        </style>
        <div class="layer"></div>
        <div class="row">
          <button class="bubble main" title="Video Sync">⟳<span class="dot"></span></button>
          <button class="bubble emo" title="Emoji gönder">😊</button>
          <div class="bar">${REACTIONS.map((e) => `<button data-e="${e}">${e}</button>`).join('')}</div>
        </div>
        <div class="panel">
          <b>Video Sync</b>
          <label>Oda kodu</label><input class="room" placeholder="ör. RICK" autocapitalize="characters">
          <label>İsmin</label><input class="name">
          <button class="a join">Bu sekmede katıl</button>
          <button class="a b sync">Herkesi bana eşitle</button>
          <button class="a r leave">Ayrıl</button>
          <div class="st"></div>
        </div>
        <div class="toast"></div>`;

      const $ = (s) => root.querySelector(s);
      $('.room').value = store.get('room', '');
      $('.name').value = store.get('name', defaultName);

      $('.main').addEventListener('click', () => { open = !open; render(); });
      $('.emo').addEventListener('click', () => { setBar(!barOpen); });
      $('.bar').addEventListener('click', (e) => {
        const b = e.target.closest('button[data-e]');
        if (!b) return;
        react(b.dataset.e);
        setBar(true); // açık tut, süreyi uzat
      });
      $('.join').addEventListener('click', () => {
        const room = $('.room').value.trim().toUpperCase();
        const name = $('.name').value.trim() || defaultName;
        if (!room) { toast('Bir oda kodu yaz'); return; }
        $('.room').value = room;
        store.set('name', name);
        join(room);
      });
      $('.sync').addEventListener('click', () => {
        if (!connected) { toast('Önce odaya katıl'); return; }
        leader = true;
        sendState('state', 'sync');
        toast('Diğerleri sana eşitlendi');
      });
      $('.leave').addEventListener('click', () => leave('Odadan ayrıldın'));
      // panel içindeki tuşlar sayfanın kısayollarını (boşluk = oynat vb.) tetiklemesin
      ['keydown', 'keyup', 'keypress'].forEach((t) => root.addEventListener(t, (e) => e.stopPropagation()));

      document.addEventListener('fullscreenchange', place);
      document.addEventListener('webkitfullscreenchange', place);
      place();
    }

    function setBar(v) {
      barOpen = v;
      clearTimeout(barTimer);
      if (v) barTimer = setTimeout(() => setBar(false), 5000);
      render();
    }

    // Tam ekranda panel ve emojiler görünür kalsın diye tam ekran olan kapsayıcıya taşı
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
      $('.emo').classList.toggle('show', connected);
      $('.bar').classList.toggle('open', connected && barOpen);
      $('.leave').classList.toggle('hide', !wsRoom);
      $('.sync').classList.toggle('hide', !connected);
      $('.join').textContent = wsRoom ? 'Yeniden katıl' : 'Bu sekmede katıl';
      $('.dot').className = 'dot' + (connected ? ' on' : wsRoom ? ' wait' : '');
      const st = $('.st');
      if (connected) {
        st.textContent = `Oda ${wsRoom} · ${peers.length} kişi: ${peers.join(', ')}`;
      } else if (wsRoom) {
        st.textContent = 'Bağlanıyor… (sunucu uykudaysa ~30 sn sürebilir)';
      } else {
        st.textContent = 'Bu sekme odada değil';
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

    function float(emoji, from) {
      if (!root || !REACTIONS.includes(emoji)) return;
      const layer = root.querySelector('.layer');
      const el = document.createElement('div');
      el.className = 'fly';
      // videonun üstünde, alt kısmından yukarı doğru uçsun (video görünmüyorsa tüm ekran)
      let box = { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      if (video) {
        const r = video.getBoundingClientRect();
        if (r.width > 50 && r.height > 50) box = r;
      }
      el.style.left = Math.round(box.left + box.width * (0.1 + Math.random() * 0.75) - 28) + 'px';
      el.style.top = Math.round(box.top + box.height * 0.88 - 80) + 'px';
      el.style.setProperty('--rise', -Math.round(box.height * 0.6) + 'px');
      const e = document.createElement('div');
      e.className = 'e';
      e.textContent = emoji;
      const n = document.createElement('div');
      n.className = 'n';
      n.textContent = from || '';
      el.append(e, n);
      layer.appendChild(el);
      el.addEventListener('animationend', () => el.remove());
      setTimeout(() => el.remove(), 4000); // animasyon olmasa bile temizle
    }

    function show() {
      if (!host) build();
      place();
      render();
    }

    return { show, render, toast, float };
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
      // bu sekme daha önce odaya katıldıysa (sayfa yenilendi / sonraki bölüm) ve hâlâ aktif sekmeyse geri dön
      const saved = tabStore.get('room');
      if (saved && !wsRoom && store.get('active', '') === tabId) {
        wsRoom = saved;
        connect();
      } else if (connected) {
        send({ type: 'join', room: wsRoom, name: String(store.get('name', defaultName)) });
      }
    }

    // başka bir sekmede "katıl" denildiyse bu sekme odadan çekilir
    if (wsRoom && store.get('active', '') !== tabId) {
      leave('Oda başka bir sekmeye geçti');
    }
  }, 1500);

  setInterval(() => {
    if (leader && connected && video && !video.paused) sendState('tick', 'tick');
  }, TICK_MS);

  setInterval(() => { if (connected) ping(); }, 10000);
})();
