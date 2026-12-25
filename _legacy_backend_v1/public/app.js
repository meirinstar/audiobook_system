'use strict';

// ===================== 状态 =====================
const state = {
  books: [],          // 书架：{id,title,text}
  currentBook: null,  // {id,title,chapters:[{title,content,sentences:[]}]}
  voice: 'zh-CN-XiaoxiaoNeural',
  ttsMode: 'edge',    // 'edge' = Edge TTS 后端；'local' = 浏览器本地嗓音（离线）
  fellBack: false,    // 是否已自动从 edge 兜底到 local
  speed: 1.0,
  playing: false,
  localPaused: false,
  curChapter: 0,
  curSentence: 0,
  audio: null,
  corrections: [],     // [{word, phoneme}]
  listening: false,
};
let playGen = 0; // 防止导航后旧回调误触发

// ===================== 存储 =====================
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} },
};
const shelfKey = 'abf_shelf';
const settingsKey = 'abf_settings';
const corrKey = 'abf_corrections';
const progressKey = id => 'abf_progress_' + id;

// ===================== 工具 =====================
function escapeXml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}
function bookId(title, text) {
  let h = 0; const s = title + ':' + text.length;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
  return 'b' + (h >>> 0).toString(36);
}
function setStatus(t) { document.getElementById('status').textContent = t || ''; }

// 分句：按句末标点 + 换行切分；过长按逗号再切
function splitSentences(text) {
  const norm = text.replace(/\r\n?/g, '\n');
  const out = [];
  let buf = '';
  const isEnd = ch => '。！？!?…；;'.includes(ch);
  for (const ch of norm) {
    buf += ch;
    if (ch === '\n') { if (buf.trim().length) out.push(buf); buf = ''; }
    else if (isEnd(ch)) { out.push(buf); buf = ''; }
  }
  if (buf.trim().length) out.push(buf);
  const res = [];
  for (const s of out) {
    const t = s.trim();
    if (!t) continue;
    if (t.length > 120) res.push(...splitByComma(t));
    else res.push(t);
  }
  return res;
}
function splitByComma(s) {
  const out = []; let buf = '';
  for (const ch of s) {
    buf += ch;
    if ('，,、'.includes(ch)) { if (buf.trim()) out.push(buf.trim()); buf = ''; }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

// 自动分章：识别「第X章/回/卷…」「Chapter N」「卷X」等
function detectChapters(text) {
  const headingRe = /(第\s*[0-9一二三四五六七八九十百千零]+\s*[章回卷节部篇集幕][^\n]*)|(Chapter\s+\d+[^\n]*)|(卷\s*[一二三四五六七八九十百千零0-9]+[^\n]*)/g;
  const matches = []; let m;
  while ((m = headingRe.exec(text))) matches.push({ index: m.index, title: m[0].trim() });
  if (matches.length === 0) return [{ title: '正文', content: text }];
  const chapters = [];
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index + matches[i].title.length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    chapters.push({ title: matches[i].title, content: text.slice(start, end) });
  }
  return chapters;
}

function parseBook(rawText, title) {
  const chapters = detectChapters(rawText).map(c => ({
    title: c.title,
    content: c.content,
    sentences: splitSentences(c.content),
  })).filter(c => c.sentences.length > 0 || c.content.trim().length > 0);
  return { id: bookId(title, rawText), title, chapters };
}

// 纠音：把词替换成 <phoneme> 标签（SAPI 音素），其余转义
function applyCorrections(text) {
  let s = escapeXml(text);
  const entries = [...state.corrections].filter(e => e.word && e.phoneme).sort((a, b) => b.word.length - a.word.length);
  for (const e of entries) {
    const tag = `<phoneme alphabet="sapi" ph="${escapeXml(e.phoneme)}">${e.word}</phoneme>`;
    s = s.split(e.word).join(tag);
  }
  return s;
}

// ===================== TTS =====================
async function fetchTts(text) {
  const resp = await fetch('/api/tts', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voice: state.voice }),
  });
  if (!resp.ok) {
    let msg = 'HTTP ' + resp.status;
    try { const j = await resp.json(); if (j.error) msg = j.error; } catch (_) {}
    throw new Error(msg);
  }
  return await resp.blob();
}

function pickLocalZhVoice() {
  if (!('speechSynthesis' in window)) return null;
  const vs = window.speechSynthesis.getVoices();
  return vs.find(v => /^zh|cmn/i.test(v.lang)) || vs.find(v => /zh/i.test(v.lang)) || null;
}

// ===================== 播放控制 =====================
function stopAudio() {
  if (state.audio) {
    try { state.audio.pause(); state.audio.onended = null; } catch (_) {}
    try { if (state.audio.src) URL.revokeObjectURL(state.audio.src); } catch (_) {}
    state.audio = null;
  }
  try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch (_) {}
}
function updatePlayBtn() { document.getElementById('btnPlay').textContent = state.playing ? '⏸' : '▶'; }
function stopPlayback() { state.playing = false; state.localPaused = false; stopAudio(); updatePlayBtn(); }

// 本地嗓音（Web Speech API）朗读一句
function speakLocal(ci, si, autoplay, gen) {
  const sent = state.currentBook.chapters[ci].sentences[si];
  stopAudio();
  if (!('speechSynthesis' in window)) { setStatus('当前浏览器不支持本地语音'); return; }
  const u = new SpeechSynthesisUtterance(sent);
  u.lang = 'zh-CN'; u.rate = state.speed; u.pitch = 1; u.volume = 1;
  const v = pickLocalZhVoice(); if (v) u.voice = v;
  u.onend = () => { state.localPaused = false; if (gen === playGen) advance(gen); };
  u.onerror = () => { if (gen === playGen) advance(gen); };
  state.audio = null;
  if (autoplay) {
    state.playing = true; state.localPaused = false; updatePlayBtn();
    try { window.speechSynthesis.cancel(); window.speechSynthesis.speak(u); } catch (e) { setStatus('本地语音播放失败'); }
  }
}

async function playSentence(ci, si, autoplay) {
  const gen = ++playGen;
  const book = state.currentBook;
  if (!book) return;
  const ch = book.chapters[ci];
  if (!ch || si < 0 || si >= ch.sentences.length) return;
  state.curChapter = ci; state.curSentence = si;
  renderText(ci); highlight(ci, si); updateProgress(); saveProgress();

  const sent = ch.sentences[si];

  // 本地模式：直接走 Web Speech
  if (state.ttsMode === 'local') { speakLocal(ci, si, autoplay, gen); return; }

  // Edge 模式
  setStatus('合成中…');
  let blob;
  try { blob = await fetchTts(applyCorrections(sent)); }
  catch (e) {
    if (!state.fellBack) {
      state.fellBack = true; state.ttsMode = 'local'; syncVoiceSelToLocal();
      setStatus('后端不可用，已切换本地嗓音（离线）');
      speakLocal(ci, si, autoplay, gen);
    } else {
      setStatus('合成失败：' + e.message);
    }
    return;
  }
  if (gen !== playGen) return;
  setStatus('');

  stopAudio();
  const audio = new Audio(URL.createObjectURL(blob));
  audio.playbackRate = state.speed;
  state.audio = audio;
  if (autoplay) {
    state.playing = true; updatePlayBtn();
    audio.onended = () => { if (gen === playGen) advance(gen); };
    try { await audio.play(); } catch (e) { setStatus('播放失败'); }
  }
}
function advance(gen) {
  if (gen !== playGen) return;
  const book = state.currentBook;
  let ci = state.curChapter, si = state.curSentence + 1;
  const ch = book.chapters[ci];
  if (si >= ch.sentences.length) {
    ci++; si = 0;
    if (ci >= book.chapters.length) { stopPlayback(); setStatus('已读完 🎉'); return; }
  }
  playSentence(ci, si, true);
}
function togglePlay() {
  if (state.playing) { pausePlayback(); }
  else { resumeOrStart(); }
}
function pausePlayback() {
  state.playing = false; updatePlayBtn();
  if (state.ttsMode === 'edge' && state.audio) state.audio.pause();
  else if (state.ttsMode === 'local') { try { window.speechSynthesis.pause(); state.localPaused = true; } catch (_) {} }
}
function resumeOrStart() {
  state.playing = true; updatePlayBtn();
  if (state.ttsMode === 'edge') {
    if (state.audio && !state.audio.ended && state.audio.currentTime > 0) state.audio.play();
    else playSentence(state.curChapter, state.curSentence, true);
  } else {
    if (state.localPaused) { try { window.speechSynthesis.resume(); } catch (_) {} state.localPaused = false; }
    else playSentence(state.curChapter, state.curSentence, true);
  }
}
function gotoSentence(ci, si, keepPlaying) {
  stopAudio();
  playSentence(ci, si, keepPlaying);
}
function prevSentence() {
  const keep = state.playing;
  let ci = state.curChapter, si = state.curSentence - 1;
  if (si < 0) { ci--; if (ci < 0) { ci = 0; si = 0; } else si = state.currentBook.chapters[ci].sentences.length - 1; }
  gotoSentence(ci, si, keep);
}
function nextSentence() {
  const keep = state.playing;
  let ci = state.curChapter, si = state.curSentence + 1;
  const ch = state.currentBook.chapters[ci];
  if (si >= ch.sentences.length) { ci++; si = 0; if (ci >= state.currentBook.chapters.length) { stopPlayback(); return; } }
  gotoSentence(ci, si, keep);
}

// ===================== 渲染 =====================
function renderShelf() {
  const el = document.getElementById('shelf');
  el.innerHTML = '';
  if (state.books.length === 0) { el.innerHTML = '<div class="shelf-empty">暂无书籍，先打开一本 TXT</div>'; return; }
  for (const b of state.books) {
    const div = document.createElement('div');
    div.className = 'shelf-item' + (state.currentBook && state.currentBook.id === b.id ? ' active' : '');
    div.innerHTML = `<span>${escapeXml(b.title)}</span>`;
    div.onclick = () => loadBook(b.id);
    el.appendChild(div);
  }
}
function renderToc() {
  const el = document.getElementById('toc');
  el.innerHTML = '';
  if (!state.currentBook) return;
  state.currentBook.chapters.forEach((c, i) => {
    const div = document.createElement('div');
    div.className = 'toc-item' + (i === state.curChapter ? ' active' : '');
    div.textContent = (i + 1) + '. ' + c.title;
    div.title = c.title;
    div.onclick = () => { gotoSentence(i, 0, state.playing); renderToc(); };
    el.appendChild(div);
  });
}
function renderText(ci) {
  const book = state.currentBook;
  if (!book) return;
  document.getElementById('bookTitle').textContent = book.title;
  document.getElementById('emptyHint').style.display = 'none';
  const tv = document.getElementById('textView');
  const ch = book.chapters[ci];
  let html = `<div style="color:var(--muted);font-size:14px;margin-bottom:10px;">— 第 ${ci + 1} 章 —</div>`;
  ch.sentences.forEach((s, i) => {
    html += `<span class="sentence" data-ch="${ci}" data-i="${i}">${escapeXml(s)}</span>`;
  });
  tv.innerHTML = html;
  tv.scrollTop = 0;
}
function highlight(ci, si) {
  document.querySelectorAll('.sentence.active').forEach(e => e.classList.remove('active'));
  const el = document.querySelector(`.sentence[data-ch="${ci}"][data-i="${si}"]`);
  if (el) { el.classList.add('active'); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
}
function totalSentences() {
  return state.currentBook ? state.currentBook.chapters.reduce((a, c) => a + c.sentences.length, 0) : 0;
}
function globalIndex() {
  let g = 0;
  for (let i = 0; i < state.curChapter; i++) g += state.currentBook.chapters[i].sentences.length;
  return g + state.curSentence;
}
function updateProgress() {
  const total = totalSentences();
  const cur = globalIndex() + 1;
  const pct = total ? (globalIndex() / total) * 100 : 0;
  document.getElementById('progressBar').style.width = pct + '%';
  document.getElementById('progressText').textContent = total ? `${cur}/${total}` : '—';
}
function saveProgress() {
  if (!state.currentBook) return;
  LS.set(progressKey(state.currentBook.id), { chapter: state.curChapter, sentence: state.curSentence });
}

// ===================== 书籍加载 =====================
function loadBook(id) {
  const b = state.books.find(x => x.id === id);
  if (!b) return;
  const book = parseBook(b.text, b.title);
  state.currentBook = book;
  const prog = LS.get(progressKey(id), { chapter: 0, sentence: 0 });
  state.curChapter = Math.min(prog.chapter || 0, book.chapters.length - 1);
  state.curSentence = 0;
  stopPlayback();
  state.fellBack = false;
  renderShelf(); renderToc(); renderText(state.curChapter); highlight(state.curChapter, state.curSentence); updateProgress();
}
function addBook(rawText, title) {
  const t = (title && title.trim()) || '未命名书籍';
  const id = bookId(t, rawText);
  const existing = state.books.find(b => b.id === id);
  if (!existing) state.books.push({ id, title: t, text: rawText });
  LS.set(shelfKey, state.books);
  renderShelf();
  loadBook(id);
}

// ===================== 文件/编码 =====================
async function readFileText(file, enc) {
  const buf = await file.arrayBuffer();
  if (enc === 'utf-8') return new TextDecoder('utf-8').decode(buf);
  if (enc === 'gbk') { try { return new TextDecoder('gbk').decode(buf); } catch (_) { return new TextDecoder('utf-8').decode(buf); } }
  let s = new TextDecoder('utf-8').decode(buf);
  if (s.includes('�')) { try { s = new TextDecoder('gbk').decode(buf); } catch (_) {} }
  return s;
}

// ===================== 纠音弹窗 =====================
function renderCorrList() {
  const el = document.getElementById('corrList');
  el.innerHTML = '';
  state.corrections.forEach((e, idx) => {
    const row = document.createElement('div');
    row.className = 'corr-row';
    row.innerHTML = `<input placeholder="词（如 银行）" value="${escapeXml(e.word)}" data-k="word" data-i="${idx}">
      <input placeholder="读音（SAPI，如 x ing2）" value="${escapeXml(e.phoneme)}" data-k="phoneme" data-i="${idx}">
      <button class="del" data-del="${idx}">删</button>`;
    el.appendChild(row);
  });
  el.querySelectorAll('input').forEach(inp => {
    inp.oninput = () => { state.corrections[+inp.dataset.i][inp.dataset.k] = inp.value; };
  });
  el.querySelectorAll('.del').forEach(b => { b.onclick = () => { state.corrections.splice(+b.dataset.del, 1); renderCorrList(); }; });
}

// ===================== 初始化 =====================
function syncVoiceSelToLocal() {
  const sel = document.getElementById('voiceSel');
  if (sel.value !== '__local__') sel.value = '__local__';
}
async function initVoices() {
  const sel = document.getElementById('voiceSel');
  const saved = LS.get(settingsKey, {});
  state.ttsMode = saved.ttsMode || 'edge';
  // 默认本地选项
  sel.innerHTML = '';
  const localOpt = document.createElement('option');
  localOpt.value = '__local__'; localOpt.textContent = '本地嗓音（离线·系统）';
  sel.appendChild(localOpt);
  try {
    const resp = await fetch('/api/voices');
    const voices = await resp.json();
    if (Array.isArray(voices)) {
      const zh = voices.filter(v => (v.Locale || '').toLowerCase().startsWith('zh'));
      const list = zh.length ? zh : voices;
      list.forEach(v => {
        const o = document.createElement('option');
        o.value = v.ShortName || v.Name;
        o.textContent = `${v.FriendlyName || v.ShortName} (${v.Locale || ''})`;
        sel.appendChild(o);
      });
      state.voice = saved.voice && list.some(v => (v.ShortName || v.Name) === saved.voice) ? saved.voice : 'zh-CN-XiaoxiaoNeural';
    } else {
      // 后端不可用，默认本地
      state.ttsMode = 'local';
    }
  } catch (e) {
    state.ttsMode = 'local';
  }
  sel.value = state.ttsMode === 'local' ? '__local__' : state.voice;
  sel.onchange = () => {
    if (sel.value === '__local__') { state.ttsMode = 'local'; }
    else { state.ttsMode = 'edge'; state.voice = sel.value; }
    persistSettings();
  };
}
function persistSettings() { LS.set(settingsKey, { voice: state.voice, speed: state.speed, ttsMode: state.ttsMode }); }

function wireEvents() {
  document.getElementById('btnOpen').onclick = () => document.getElementById('fileInput').click();
  document.getElementById('fileInput').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    const enc = document.getElementById('encodingSel').value;
    const text = await readFileText(f, enc);
    addBook(text, f.name.replace(/\.(txt|text)$/i, ''));
    e.target.value = '';
  };
  document.getElementById('btnPaste').onclick = () => {
    document.getElementById('pasteArea').value = '';
    document.getElementById('pasteTitle').value = '';
    document.getElementById('pasteModal').classList.remove('hidden');
  };
  document.getElementById('btnImportPaste').onclick = () => {
    const text = document.getElementById('pasteArea').value;
    const title = document.getElementById('pasteTitle').value;
    if (!text.trim()) return;
    addBook(text, title);
    document.getElementById('pasteModal').classList.add('hidden');
  };
  document.getElementById('btnCorrections').onclick = () => {
    renderCorrList();
    document.getElementById('corrModal').classList.remove('hidden');
  };
  document.getElementById('btnAddCorr').onclick = () => { state.corrections.push({ word: '', phoneme: '' }); renderCorrList(); };
  document.getElementById('btnSaveCorr').onclick = () => {
    state.corrections = state.corrections.filter(e => e.word && e.phoneme);
    LS.set(corrKey, state.corrections);
    document.getElementById('corrModal').classList.add('hidden');
    setStatus('纠音词表已保存');
  };
  document.querySelectorAll('[data-close]').forEach(b => {
    b.onclick = () => document.getElementById(b.dataset.close).classList.add('hidden');
  });
  document.getElementById('btnListen').onclick = () => {
    state.listening = !state.listening;
    document.body.classList.toggle('listening', state.listening);
    document.getElementById('btnListen').classList.toggle('primary', state.listening);
  };
  document.getElementById('btnPlay').onclick = togglePlay;
  document.getElementById('btnPrev').onclick = prevSentence;
  document.getElementById('btnNext').onclick = nextSentence;
  document.getElementById('btnBookmark').onclick = addBookmark;

  const speed = document.getElementById('speed');
  speed.oninput = () => {
    state.speed = parseFloat(speed.value);
    document.getElementById('speedVal').textContent = state.speed.toFixed(1) + 'x';
    if (state.audio) state.audio.playbackRate = state.speed;
    persistSettings();
  };
  document.getElementById('progressWrap').onclick = (e) => {
    if (!state.currentBook) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = (e.clientX - rect.left) / rect.width;
    const target = Math.floor(frac * totalSentences());
    let g = target, ci = 0;
    while (ci < state.currentBook.chapters.length && g >= state.currentBook.chapters[ci].sentences.length) {
      g -= state.currentBook.chapters[ci].sentences.length; ci++;
    }
    if (ci < state.currentBook.chapters.length) gotoSentence(ci, g, state.playing);
  };
  document.getElementById('textView').onclick = (e) => {
    const sp = e.target.closest('.sentence'); if (!sp) return;
    gotoSentence(+sp.dataset.ch, +sp.dataset.i, state.playing);
  };
  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    else if (e.code === 'ArrowRight') nextSentence();
    else if (e.code === 'ArrowLeft') prevSentence();
  });
}

function addBookmark() {
  if (!state.currentBook) return;
  const key = 'abf_bookmarks_' + state.currentBook.id;
  const list = LS.get(key, []);
  const sent = state.currentBook.chapters[state.curChapter].sentences[state.curSentence];
  list.push({ chapter: state.curChapter, sentence: state.curSentence, text: sent.slice(0, 20) });
  LS.set(key, list);
  setStatus('已添加书签 🔖');
  renderBookmarks();
}
function renderBookmarks() {
  const el = document.getElementById('bookmarks');
  if (!state.currentBook) { el.innerHTML = ''; return; }
  const list = LS.get('abf_bookmarks_' + state.currentBook.id, []);
  el.innerHTML = list.map((b, i) =>
    `<span class="shelf-item" style="display:inline-flex;margin:2px" data-bm="${i}">${escapeXml(b.text)}…</span>`
  ).join(' ');
  el.querySelectorAll('[data-bm]').forEach(s => {
    s.onclick = () => { const b = list[+s.dataset.bm]; gotoSentence(b.chapter, b.sentence, state.playing); };
  });
}

async function main() {
  state.books = LS.get(shelfKey, []);
  state.corrections = LS.get(corrKey, []);
  const saved = LS.get(settingsKey, {});
  state.speed = saved.speed || 1.0;
  document.getElementById('speed').value = state.speed;
  document.getElementById('speedVal').textContent = state.speed.toFixed(1) + 'x';
  wireEvents();
  renderShelf();
  await initVoices();
  if (state.books.length) loadBook(state.books[state.books.length - 1].id);
}
main();
