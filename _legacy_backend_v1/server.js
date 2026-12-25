// 有声书自由 - 本地后端
// 职责：托管前端静态文件 + 提供 Edge TTS 接口（浏览器无法直接调 Edge TTS，需经此代理）
// 注：edge-tts 包的 main 误指向 .ts 源，这里直接从编译产物 out/index.js 导入。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tts, getVoices } from 'edge-tts/out/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(urlPath));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found'); return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2e6) req.destroy(); });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  try {
    if (url === '/api/voices' && req.method === 'GET') {
      const voices = await getVoices();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(voices));
      return;
    }
    if (url === '/api/tts' && req.method === 'POST') {
      const body = await readBody(req);
      const { text, voice, rate } = JSON.parse(body || '{}');
      if (!text) { res.writeHead(400); res.end('missing text'); return; }
      const audio = await tts(text, {
        voice: voice || 'zh-CN-XiaoxiaoNeural',
        rate: rate || '+0%',
        pitch: '+0Hz',
        volume: '+0%',
      });
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': audio.length,
        'Cache-Control': 'no-store',
      });
      res.end(audio);
      return;
    }
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: String((e && e.message) || e) }));
    return;
  }
  serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`有声书自由 已启动 -> 浏览器打开 http://localhost:${PORT}`);
});
