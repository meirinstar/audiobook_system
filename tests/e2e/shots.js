// 用 CDP 截图：首页 / 阅读页 / 窄屏
const fs = require('fs');
const path = require('path');
const PORT = process.env.CDP_PORT || '9335';
const OUT = path.join(__dirname, 'shots');

async function getJSON(p) { const r = await fetch('http://127.0.0.1:' + PORT + p); return r.json(); }
async function waitTarget() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await getJSON('/json/list');
      const t = list.find(x => x.type === 'page' && x.webSocketDebuggerUrl && /%E6%9C%89%E5%A3%B0|有声书自由/.test(x.url));
      if (t) return t;
    } catch (e) {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('no target');
}
function makeClient(url) {
  const ws = new WebSocket(url);
  let seq = 0;
  const pending = new Map();
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const ready = new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
  return {
    ready,
    send(method, params) {
      const id = ++seq;
      return new Promise((res, rej) => {
        pending.set(id, m => m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result));
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() { try { ws.close(); } catch (e) {} },
  };
}
async function ev(c, expression) {
  const r = await c.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return r && r.result ? r.result.value : undefined;
}
async function shot(c, name) {
  const r = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'));
  console.log('shot', name);
}
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const t = await waitTarget();
  const c = makeClient(t.webSocketDebuggerUrl);
  await c.ready;
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  // 等应用初始化
  for (let i = 0; i < 40; i++) {
    const ok = await ev(c, 'window.__abf ? (__abf.state.books.length > 0 && !!__abf.state.currentBook) : false');
    if (ok) break;
    await new Promise(r => setTimeout(r, 300));
  }
  await new Promise(r => setTimeout(r, 600));
  await ev(c, "showStorageTip('本地存储已满，之后导入的书可能保存不下来。建议先打开「⚙ 设置 → 📦 进度包」导出一份。')");
  await new Promise(r => setTimeout(r, 300));
  await shot(c, '1-home.png');
  await ev(c, "document.getElementById('storageTip').classList.add('hidden')");
  await ev(c, "switchView('reader')");
  await new Promise(r => setTimeout(r, 700));
  await shot(c, '2-reader.png');
  await ev(c, "switchView('stats')");
  await new Promise(r => setTimeout(r, 500));
  await shot(c, '3-stats.png');
  await ev(c, "switchView('home')");
  // 窄屏
  await c.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await new Promise(r => setTimeout(r, 700));
  await shot(c, '4-mobile.png');
  await c.send('Emulation.clearDeviceMetricsOverride');
  try { await c.send('Browser.close'); } catch (e) {}
  c.close();
})().catch(e => { console.error('SHOT ERROR:', e.message); process.exit(2); });
