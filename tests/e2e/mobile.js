// 窄屏回归：真实 Edge + CDP，逐宽度检查横向溢出、底栏高度、目录抽屉
// 用法：先启动带 --remote-debugging-port=9336 的 Edge 打开 有声书自由.html，再 node tests/e2e/mobile.js
const PORT = process.env.CDP_PORT || '9336';
const OUTDIR = process.env.SHOT_DIR || '.workbuddy/m-shots';
const fs = require('fs');
const path = require('path');

async function getJSON(p) {
  const r = await fetch('http://127.0.0.1:' + PORT + p);
  return r.json();
}
async function waitTarget() {
  for (let i = 0; i < 80; i++) {
    try {
      const list = await getJSON('/json/list');
      const t = list.find(x => x.type === 'page' && x.webSocketDebuggerUrl && /%E6%9C%89%E5%A3%B0|有声书自由/.test(x.url));
      if (t) return t;
    } catch (e) {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('没找到可调试页面');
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
  if (r && r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.text || r.exceptionDetails));
  return r && r.result ? r.result.value : undefined;
}
const wait = ms => new Promise(r => setTimeout(r, ms));

const PROBE = `(() => {
  const vw = window.innerWidth;
  const bad = [];
  document.querySelectorAll('body *').forEach(el => {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) return;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    // 只把「向右溢出」算越界；左侧划出屏外的抽屉（fixed + translateX）不会产生横向滚动
    if (r.right > vw + 1) {
      bad.push((el.tagName.toLowerCase()) + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.split(' ').join('.') : '') + ' [' + Math.round(r.left) + ',' + Math.round(r.right) + ']');
    }
  });
  const bar = document.getElementById('playerBar');
  const more = document.getElementById('playerMore');
  const sb = document.querySelector('.sidebar');
  return {
    vw, docW: document.documentElement.scrollWidth, bodyW: document.body.scrollWidth,
    barH: Math.round(bar.getBoundingClientRect().height),
    moreShown: more ? getComputedStyle(more).display !== 'none' : null,
    moreBtn: getComputedStyle(document.getElementById('btnPlayerMore')).display,
    drawerBtn: getComputedStyle(document.getElementById('btnTocDrawer')).display,
    sidebarFixed: sb ? getComputedStyle(sb).position : null,
    sidebarRight: sb ? Math.round(sb.getBoundingClientRect().right) : null,
    tocOpen: document.body.classList.contains('toc-open'),
    overflow: bad.slice(0, 10),
    overflowCount: bad.length,
  };
})()`;

async function shot(c, name) {
  const r = await c.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.mkdirSync(OUTDIR, { recursive: true });
  fs.writeFileSync(path.join(OUTDIR, name), Buffer.from(r.data, 'base64'));
}

let pass = 0, fail = 0;
function rec(ok, label, extra) {
  if (ok) { pass++; console.log('PASS  ' + label + (extra ? '  (' + extra + ')' : '')); }
  else { fail++; console.log('FAIL  ' + label + (extra ? '  (' + extra + ')' : '')); }
}

(async () => {
  const t = await waitTarget();
  const c = makeClient(t.webSocketDebuggerUrl);
  await c.ready;
  await c.send('Runtime.enable');
  await c.send('Page.enable');
  // 被测页面必须在前台：后台窗口会节流 rAF，CSS transition（抽屉滑入 .22s）不推进，
  // 量到的就是 translateX(-102%) 的起始位置，看起来像「抽屉打不开」。
  try { await c.send('Page.bringToFront'); } catch (e) {}
  // 强制重新加载，避免量到上一版 CSS（浏览器复用实例时最容易踩这个坑）
  await c.send('Page.reload', { ignoreCache: true });
  await wait(2600);

  // 确保有书、停在首页（内置演示书已撤下：空书架时先用程序自带的原创示例书造一本）
  await ev(c, `(function(){ try { if (!state.books.length) { importText(DEMO_TEXT, '示例 · 旧书铺'); } } catch(e){} })()`);
  await wait(1200);
  await ev(c, `(function(){ try { renderShelf(); switchView('home'); } catch(e){} })()`);
  await wait(400);

  const widths = [320, 360, 390, 414];
  for (const w of widths) {
    await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: 780, deviceScaleFactor: 1, mobile: true });
    await wait(450);
    const p = await ev(c, PROBE);
    rec(p.docW <= p.vw + 1 && p.bodyW <= p.vw + 1, w + 'px 首页无横向滚动', 'doc=' + p.docW + ' vw=' + p.vw);
    rec(p.overflowCount === 0, w + 'px 首页无元素越界', p.overflowCount ? p.overflow.slice(0, 3).join(' | ') : '0 个');
    rec(p.barH < 64, w + 'px 底栏收起高度 < 64', p.barH + 'px');
    rec(p.moreBtn !== 'none', w + 'px 显示「更多」按钮');
    rec(p.moreShown === false, w + 'px 更多面板默认收起');
    await shot(c, 'home-' + w + '.png');

    // 展开更多
    await ev(c, `document.getElementById('btnPlayerMore').click()`);
    await wait(300);
    const p2 = await ev(c, PROBE);
    rec(p2.moreShown === true, w + 'px 点「更多」后第二行展开', 'barH=' + p2.barH + 'px');
    rec(p2.overflowCount === 0, w + 'px 展开后仍无越界', p2.overflowCount ? p2.overflow.slice(0, 3).join(' | ') : '0 个');
    await shot(c, 'more-' + w + '.png');
    await ev(c, `document.getElementById('btnPlayerMore').click()`);
    await wait(200);

    // 进入阅读页：正文应占满宽度，目录抽屉默认关闭
    await ev(c, `(function(){ var b = state.books && state.books[0]; if (b) { loadBook(b.id); switchView('reader'); } })()`);
    await wait(700);
    const r1 = await ev(c, PROBE);
    rec(r1.sidebarFixed === 'fixed', w + 'px 阅读页目录为抽屉（fixed）');
    rec(r1.tocOpen === false, w + 'px 目录抽屉默认关闭');
    rec(r1.docW <= r1.vw + 1 && r1.bodyW <= r1.vw + 1, w + 'px 阅读页无横向滚动', 'doc=' + r1.docW + ' vw=' + r1.vw);
    rec(r1.overflowCount === 0, w + 'px 阅读页无越界', r1.overflowCount ? r1.overflow.slice(0, 3).join(' | ') : '0 个');
    rec(r1.barH < 64, w + 'px 阅读页底栏高度 < 64', r1.barH + 'px');
    await shot(c, 'reader-' + w + '.png');

    // 打开目录抽屉：过渡 .22s，用轮询等它滑入，别用固定 sleep 撞上渲染节流
    await ev(c, `document.getElementById('btnTocDrawer').click()`);
    let r2 = await ev(c, PROBE);
    for (let i = 0; i < 20 && !(r2.tocOpen && r2.sidebarRight > 0); i++) {
      await wait(100);
      r2 = await ev(c, PROBE);
    }
    rec(r2.tocOpen === true, w + 'px 目录抽屉可打开');
    rec(r2.sidebarRight > 0, w + 'px 抽屉已滑入视口', 'right=' + r2.sidebarRight);
    await shot(c, 'drawer-' + w + '.png');
    await ev(c, `document.getElementById('tocScrim').click()`);
    await wait(300);
    rec((await ev(c, `document.body.classList.contains('toc-open')`)) === false, w + 'px 点遮罩可关闭抽屉');

    // 统计页
    await ev(c, `switchView('stats')`);
    await wait(400);
    const s = await ev(c, PROBE);
    rec(s.overflowCount === 0, w + 'px 统计页无越界', s.overflowCount ? s.overflow.slice(0, 3).join(' | ') : '0 个');
    await shot(c, 'stats-' + w + '.png');
    await ev(c, `switchView('home')`);
    await wait(300);
  }

  // 回到宽屏，确认底栏恢复单行全显、目录不再抽屉化
  await c.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
  await wait(600);
  const d = await ev(c, PROBE);
  const box = await ev(c, `(() => {
    const m = document.querySelector('.player-main'), o = document.getElementById('playerMore');
    const pw = document.getElementById('progressWrap').getBoundingClientRect();
    const sp = document.querySelector('.speed-ctl').getBoundingClientRect();
    return { mainOver: m.scrollWidth - m.clientWidth, moreOver: o.scrollWidth - o.clientWidth,
             progW: Math.round(pw.width), sameRowOverlap: Math.round(pw.right - sp.left) };
  })()`);
  rec(d.barH <= 130, '1280px 底栏高度可控', d.barH + 'px');
  rec(box.mainOver <= 0 && box.moreOver <= 0, '1280px 底栏无内部溢出', 'main=' + box.mainOver + ' more=' + box.moreOver);
  rec(box.progW >= 200, '1280px 进度条够长', box.progW + 'px');
  rec(d.moreShown === true && d.moreBtn === 'none', '1280px 无「更多」按钮、设置常显');
  rec(d.sidebarFixed === 'static', '1280px 目录仍是静态侧栏', d.sidebarFixed);
  rec(d.overflowCount === 0, '1280px 无越界', d.overflowCount ? d.overflow.slice(0, 3).join(' | ') : '0 个');
  await shot(c, 'wide-1280.png');

  console.log('\n' + (fail ? 'FAILED' : 'ALL PASS') + ' / ' + (pass + fail) + ' 项，失败 ' + fail);
  c.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('CDP ERROR: ' + e.message); process.exit(2); });
