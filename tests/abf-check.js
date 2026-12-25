#!/usr/bin/env node
// 静态自检：改完 有声书自由.html 后跑一遍，确认没有低级错误再提交。
// 用法：node tests/abf-check.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const APP = path.join(ROOT, '有声书自由.html');
const src = fs.readFileSync(APP, 'utf8');
const lines = [];
let failed = 0;

function check(ok, msg, extra) {
  if (!ok) failed++;
  lines.push((ok ? 'PASS  ' : 'FAIL  ') + msg + (extra !== undefined ? '   [' + extra + ']' : ''));
}

// --- 1. 结构完整性 ---
check(src.includes('<!DOCTYPE html>'), '有 DOCTYPE');
check((src.match(/<script/g) || []).length === 1 && (src.match(/<\/script>/g) || []).length === 1,
  '<script> 标签只有一对', (src.match(/<script/g) || []).length);
check(src.trim().endsWith('</html>'), '文件以 </html> 结尾');

// --- 2. JS 语法 ---
const js = (src.match(/<script>([\s\S]*)<\/script>/) || [])[1] || '';
const tmp = path.join(os.tmpdir(), 'abf-check-' + process.pid + '.js');
fs.writeFileSync(tmp, js, 'utf8');
let syntaxOk = true, syntaxMsg = '';
try { execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' }); }
catch (e) { syntaxOk = false; syntaxMsg = String(e.stderr || e.message).split('\n').slice(0, 3).join(' / '); }
fs.unlinkSync(tmp);
check(syntaxOk, 'JS 语法可解析', syntaxMsg || (js.length + ' 字符'));

// --- 3. 括号配平（忽略字符串/注释/正则的粗检，够发现手滑） ---
// 正则字面量里的 "\{" 不是代码括号，先剥离再数，否则会出现假阳性
function stripLiterals(code) {
  let out = '', i = 0, lastSig = '';
  const n = code.length;
  while (i < n) {
    const c = code[i], d = code[i + 1];
    if (c === '/' && d === '/') { while (i < n && code[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { i += 2; while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++; i += 2; continue; }
    if (c === '"' || c === "'" || c === '`') {
      const q = c; i++;
      while (i < n) { if (code[i] === '\\') { i += 2; continue; } if (code[i] === q) { i++; break; } i++; }
      out += ' '; lastSig = 'x'; continue;
    }
    if (c === '/' && !/[A-Za-z0-9_$)\]}]/.test(lastSig)) {
      i++; let inClass = false;
      while (i < n) {
        const ch = code[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) { i++; break; }
        i++;
      }
      while (i < n && /[a-z]/i.test(code[i])) i++;
      out += ' '; lastSig = 'x'; continue;
    }
    if (!/\s/.test(c)) lastSig = c;
    out += c; i++;
  }
  return out;
}
function balance(text, open, close) {
  let n = 0;
  for (const ch of text) { if (ch === open) n++; else if (ch === close) n--; }
  return n;
}
const bare = stripLiterals(js);
check(balance(bare, '{', '}') === 0, 'JS 大括号配平', balance(bare, '{', '}'));
check(balance(bare, '(', ')') === 0, 'JS 小括号配平', balance(bare, '(', ')'));
check(balance(bare, '[', ']') === 0, 'JS 方括号配平', balance(bare, '[', ']'));
const css = (src.match(/<style>([\s\S]*)<\/style>/) || [])[1] || '';
check(balance(css, '{', '}') === 0, 'CSS 大括号配平', balance(css, '{', '}'));

// --- 4. DOM 引用一致性：JS 里 getElementById 的 id 必须存在于 HTML（含模板字符串里生成的） ---
const htmlIds = new Set([...src.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
const usedIds = new Set([...js.matchAll(/getElementById\('([^']+)'\)/g)].map(m => m[1]));
// kindFilter 是早期顶栏遗留引用，代码里有 if(sel) 保护，页面已无该元素，属已知白名单
const KNOWN_GONE = new Set(['kindFilter']);
const missing = [...usedIds].filter(id => !htmlIds.has(id) && !KNOWN_GONE.has(id) && !js.includes("id=\"'" + id));
check(missing.length === 0, 'DOM 引用全部有对应元素', missing.length ? missing.join(',') : usedIds.size + ' 个 id');

// --- 5. 关键函数仍在（防止误删） ---
const required = [
  'saveShelf', 'loadShelfFromStorage', 'persistLite', 'idbOpen', 'idbPutTexts', 'idbDelTexts',
  'normalizeBookRecord', 'shelfLite', 'ensureCounts', 'parsedBook', 'bookProgress',
              'parseBook', 'detectChapters', 'speakCurrent', 'togglePlay', 'applyCorrections',
  'buildBackup', 'applyBackup', 'renderShelf', 'renderHomeGrid', 'renderRecent',
  'main', 'wireEvents', 'showStorageTip',
  // 阶段 5：多格式导入
  'zipOpenBytes', 'htmlToLines', 'extractOdtText', 'extractRtfText', 'extractFb2Text',
  'readEpubBytes', 'sniffDocKind', 'readDocFile',
  // 阶段 6：阅读区排版
  'normalizeAlign', 'normalizeLeading', 'applyDisplay', 'setAlign', 'setLeading',
];
const notDeclared = required.filter(name => !new RegExp('function\\s+' + name + '\\s*\\(').test(js));
check(notDeclared.length === 0, '关键函数都在', notDeclared.length ? notDeclared.join(',') : required.length + ' 个');

// --- 5b. 可导入格式覆盖：电子书格式必须真的在文件选择器里 ---
const acceptAttr = (src.match(/id="fileInput"\s+accept="([^"]+)"/) || [])[1] || '';
const wantExt = ['.txt', '.docx', '.epub', '.odt', '.html', '.xhtml', '.rtf', '.fb2'];
const lackExt = wantExt.filter(e => acceptAttr.indexOf(e) < 0);
check(lackExt.length === 0, '文件选择器覆盖电子书格式', lackExt.length ? lackExt.join(',') : wantExt.length + ' 种');
check(/dc:title|dc:creator/.test(js), 'EPUB 元数据字段有解析');
check(/Application\/epub|application\/epub\+zip|mimetype|META-INF\/container\.xml/.test(js), 'EPUB 容器结构有处理');

// --- 5c. 阅读区排版：CSS 默认对齐与设置初始态一致、当前句高亮、放大带过渡、对齐三态 ---
// 回退到「居中 + 当前句放大」后，仍要守住两件事：默认对齐不能两处不一致，放大不能没有过渡
const alignDefault = (css.match(/--read-align\s*:\s*([a-z]+)\s*;/) || [])[1] || '';
const alignInitial = (js.match(/textAlign\s*:\s*'([a-z]+)'/) || [])[1] || '';
check(alignDefault !== '' && alignDefault === alignInitial,
  '默认对齐与设置初始态一致', alignDefault + ' / ' + alignInitial);
const activeRule = (css.match(/\.sentence\.active\s*\{([^}]*)\}/) || [])[1] || '';
check(activeRule.length > 0, '有当前句高亮规则');
check(/color\s*:\s*var\(--brand\)/.test(activeRule), '当前句用强调色区分');
check(/font-size\s*:\s*1\.4em/.test(activeRule), '当前句放大 1.4 倍',
  (activeRule.match(/font-size\s*:[^;]+/) || [''])[0]);
// 深色模式也有一条 body.dark .sentence{opacity}，取带 transition 的那条才是基础规则
const sentenceRules = [...css.matchAll(/(?:^|[^-\w.])\.sentence\s*\{([^}]*)\}/g)].map(m => m[1]);
const sentenceRule = sentenceRules.find(r => /transition/.test(r)) || sentenceRules[0] || '';
check(sentenceRule.length > 0, '找到 .sentence 基础规则');
check(/transition\s*:[^;]*font-size/.test(sentenceRule), '字号变化有过渡动画（否则切句会跳动）');
check(/\.sentence\s*\{\s*padding:\d+px\s+\d+px\s*;\s*margin:\d+px\s+0\s*\}/.test(css),
  '窄屏有单独的句子间距覆盖');
check(/data-align="left"/.test(src) && /data-align="center"/.test(src) && /data-align="justify"/.test(src),
  '对齐提供左 / 居中 / 两端三态');
check(/data-leading="1\.8"/.test(src) && /data-leading="1\.9"/.test(src) && /data-leading="2"/.test(src),
  '行距提供三档');

// --- 5d. 图标体系：符号表齐全、引用不落空、不留字符/emoji 图标 ---
// 字符图标在 Windows / macOS / Android 上是三套字形，换台机器就换个样。
// 统一走 <symbol> + <use>，这组断言防止以后又手滑写回 emoji。
const sprites = new Set([...src.matchAll(/<symbol id="(i-[a-z-]+)"/g)].map(m => m[1]));
check(sprites.size >= 20, 'SVG 符号表有足够图标', sprites.size + ' 个');
const usedIcons = new Set([...src.matchAll(/href="#(i-[a-z-]+)"/g)].map(m => m[1]));
const missingIcons = [...usedIcons].filter(x => !sprites.has(x));
check(missingIcons.length === 0, '所有 <use> 引用都有对应 symbol',
  missingIcons.length ? missingIcons.join(',') : usedIcons.size + ' 处引用');
check(/function ico\(/.test(js), 'JS 有统一的图标生成函数');
// u 标志必须带：字符类里的 emoji 是代理对，不带 u 会被拆成两个 code unit，误判命中
const CHAR_ICONS = /[▦▤⏮⏭⏸⏹↻⚙📚🔖🌧🔊📦🔍📊✎☰⋯✕＋🗣🙈🔈🔇]/gu;
const hitChar = (src.match(CHAR_ICONS) || [''])[0];
check(!hitChar, '没有遗留字符 / emoji 图标', hitChar ? '还有 ' + hitChar : '全部走 SVG');

// --- 5e. 深色模式：基础色变量成组覆盖，组件不再残留硬编码浅底 ---
const darkBlock = (css.match(/body\.dark\{([^}]*)\}/) || [])[1] || '';
check(/--bg\s*:/.test(darkBlock) && /--panel\s*:/.test(darkBlock) && /--ink\s*:/.test(darkBlock) && /--line\s*:/.test(darkBlock),
  '深色模式覆盖了基础色变量');
check(/color-scheme\s*:\s*dark/.test(darkBlock), '深色下原生下拉与输入框也走深色');
check(/--brand-soft/.test(js) === false || /color\s*\+\s*.1A.|'1A'/.test(js) || /#F4581C1A/.test(js),
  '强调色浅底是带 alpha 的（深色下自动变暗）');
// 允许一处：原生 <select> 的 option 需要白底黑字
const whiteTicks = (src.match(/background:#fff(?![0-9a-fA-F])/g) || []).length;
check(whiteTicks <= 1, '组件不再硬编码纯白底（原生下拉选项除外）', whiteTicks + ' 处');
check(/abf_dark/.test(js) && /applyDark/.test(js), '明暗选择有独立存档键与切换函数');

// --- 5f. 第三档：统计空状态 / 阅读宽度 / 切页过渡 ---
check(/--read-width\s*:\s*\d+px/.test(css), '正文栏宽走 CSS 变量');
check(/\.text-view\{[^}]*max-width:var\(--read-width\)/.test(css) && /body\.reading \.text-view\{[^}]*max-width:var\(--read-width\)/.test(css),
  '正文 max-width 两处都接到了变量上');
check(/READ_WIDTHS\s*=\s*\[620,\s*720,\s*880\]/.test(js) && /function normalizeReadWidth/.test(js),
  '栏宽三档与收敛函数存在');
check(/#widthSeg/.test(src) && /data-width="620"/.test(src), '设置里有栏宽段控');
check(/readWidth:\s*state\.readWidth/.test(js), '栏宽写进设置存档与进度包');
check(/\.stats-empty\{/.test(css) && /还没有收听记录/.test(src), '统计页有真正的空状态');
check(/statsGoShelf/.test(js) && /\.stats-hint\{/.test(css), '空状态有入口、近 7 天无记录有提示');
check(/@keyframes viewIn\{/.test(css) && /\.view\.active\{[^}]*animation:viewIn/.test(css),
  '切页有淡入动画');
check(/prefers-reduced-motion:reduce\)\{\.view\.active\{animation:none\}\}/.test(css),
  '切页动画尊重系统「减少动态效果」');

// --- 5g. 音色选择器：自绘面板取代原生 select ---
check(/id="voiceBtn"/.test(src) && /id="voicePop"/.test(src), '音色按钮与面板结构存在');
check(/\.voice-native\{[^}]*position:absolute/.test(css) && /\.voice-native\{[^}]*opacity:0/.test(css),
  '原生 select 被移出视觉但仍在 DOM（兼容取值）');
check(!/\[在线·自然\]/.test(js) && !/\[本地\] '/.test(js), '不再把长前缀塞进下拉文案');
check(/function voiceMeta/.test(js) && /function langLabel/.test(js), '有短名解析与语言中文化');
check(/function renderVoiceList/.test(js) && /在线 · 自然音色/.test(js) && /本地音色（断网也能用）/.test(js) && /其他语言/.test(js),
  '列表按在线 / 本地 / 其他语言分组');
check(/\.voice-pop\{[^}]*position:fixed/.test(css), '面板用 fixed 定位，避免被底栏或 app-main 裁切');
const popZ = (css.match(/\.voice-pop\{[^}]*z-index:(\d+)/) || [])[1];
check(popZ && Number(popZ) < 50, '面板层级低于弹窗（弹窗打开时不压住它）', 'z-index:' + popZ);
check(/prefers-reduced-motion:reduce\)\{\.voice-pop\{animation:none\}\}/.test(css),
  '面板弹出动画尊重系统「减少动态效果」');
check(/function positionVoicePop/.test(js) && /correct/.test(js), '面板位置带显示后校正');
check(/voiceBtnText/.test(js) && /vp-chip/.test(css), '按钮上显示在线/本地标记');

// --- 5h. 连续朗读：章末自动续读 / 纯标点跳过 / 看门狗 ---
check(/function speakable/.test(js) && /SPEAKABLE_RE/.test(js), '有「这句能不能读」的判断');
check(/if \(!speakable\(spoken\)\)/.test(js) && /advance\(\)/.test(js.slice(js.indexOf('if (!speakable(spoken))'), js.indexOf('if (!speakable(spoken))') + 400)),
  '纯标点的句子不交给 TTS，直接跳过');
check(/utterBudgetMs/.test(js) && /let utterGuard = null/.test(js), '每个 utterance 都挂看门狗');
check(/UTTER_GUARD_FLOOR = 8000/.test(js) && /UTTER_GUARD_CEIL = 300000/.test(js),
  '看门狗预算有下限与上限，既不会误掐也不会无限等');
check(/clearUtterGuard\(\);/.test(js) && /function clearUtterGuard/.test(js), '切换/停止时会清掉看门狗');
check(/while \(ci < book\.chapters\.length && !book\.chapters\[ci\]\.sentences\.length\) ci\+\+/.test(js),
  '跨章时跳过没有句子的空章');
check(/已进入 /.test(js), '跨章时状态栏给出提示');
check(/全书已读完/.test(js), '读完全书有明确结束提示');
check(/setTimeout\(\(\) => \{ if \(gen === playGen && state\.playing && !state\.paused\) advance\(\); \}, 0\)/.test(js),
  '推进下一句走 setTimeout，避免在 onend 事件栈里 cancel + speak');
check(/try \{ u\.voice = v; u\.lang = v\.lang; \}/.test(js), '音色失效时赋值有兜底，不会让朗读停摆');

// --- 6. 存储约定：正文不应再整架写进 localStorage ---
check(!/abf_shelf'\s*,\s*state\.books/.test(js) || /shelfMode !== 'idb'/.test(js),
  '正文只在退路模式下才落 localStorage');
check(/abf_shelf_lite/.test(js), '轻书架 key 存在');
check(/QuotaExceededError/.test(js), '配额错误有处理');

// --- 7. 内置演示文本块：要么完整成对，要么已完全撤下（展示结束删块即恢复原样） ---
const begin = src.indexOf('【内置演示文本 BEGIN');
const end = src.indexOf('【内置演示文本 END】');
const hasDef = /var EMBEDDED_TEXT\s*=/.test(js);
if (begin > 0 || end > 0 || hasDef) {
  check(begin > 0 && end > begin && hasDef, '内置文本块起止标记与定义齐全');
} else {
  check(!/EMBEDDED_TEXT\s*=\s*["'`]/.test(js), '内置演示文本已完全撤下');
}
check(/EMBEDDED_BOOK\s*=/.test(js), '内置书接线存在');
check(/typeof EMBEDDED_TEXT\s*!==\s*'undefined'/.test(js), '接线有 typeof 守卫，撤下后不抛错');

console.log(lines.join('\n'));
console.log('\n' + (failed ? 'FAILED ' + failed + ' 项' : 'ALL PASS') + ' / ' + lines.length + ' 项');
process.exit(failed ? 1 : 0);
