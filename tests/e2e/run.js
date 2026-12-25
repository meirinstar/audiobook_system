// 用 CDP 驱动真实 Edge（非虚拟时间）跑自测页，读取结果
const PORT = process.env.CDP_PORT || '9333';

async function getJSON(path) {
  const r = await fetch('http://127.0.0.1:' + PORT + path);
  return r.json();
}

async function waitTarget() {
  for (let i = 0; i < 80; i++) {
    try {
      const list = await getJSON('/json/list');
      // 测试页优先，避免匹配到被 iframe 载入的主程序
      const t = list.find(x => x.type === 'page' && x.webSocketDebuggerUrl && /(?:features|formats)\.html/.test(x.url))
        || list.find(x => x.type === 'page' && x.webSocketDebuggerUrl && /%E6%9C%89%E5%A3%B0|有声书自由|harness|test-shelf/.test(x.url));
      if (t) return t;
    } catch (e) {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('没有找到可调试页面');
}

function makeClient(url) {
  const ws = new WebSocket(url);
  let seq = 0;
  const pending = new Map();
  ws.onmessage = ev => {
    let m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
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

async function evalJs(c, expression) {
  const r = await c.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return r && r.result ? r.result.value : undefined;
}

(async () => {
  const target = await waitTarget();
  const c = makeClient(target.webSocketDebuggerUrl);
  await c.ready;
  await c.send('Runtime.enable');
  let title = '';
  for (let i = 0; i < 160; i++) {
    title = String(await evalJs(c, 'document.title') || '');
    if (/^DONE/.test(title)) break;
    await new Promise(r => setTimeout(r, 400));
  }
  const out = await evalJs(c, 'document.getElementById("out").textContent');
  console.log(out);
  console.log('TITLE: ' + title);
  try { await c.send('Browser.close'); } catch (e) {}
  c.close();
  process.exit(/DONE OK/.test(title) ? 0 : 1);
})().catch(e => {
  console.error('CDP ERROR: ' + e.message);
  process.exit(2);
});
