// Headless capture of the app in video mode (docs/index.html?video=1), frame by frame.
//
//   node capture.mjs [options]
//     --w 2160 --h 2700      output size in px (default 2160x2700, the 2x supersampled 4:5 frame)
//     --fps 30               frames per second (default 30)
//     --preview              540x675 at 15 fps, into video/frames/preview/ (unless --out is given)
//     --range a:b            only frames with a <= t < b (seconds)
//     --times 0,3,4.5        stills at these times only, named t_<time>.png (or .jpg)
//     --out dir              output folder (default video/frames)
//     --format png|jpeg      image format (default png)
//     --backend vulkan|swiftshader   WebGL backend (default vulkan on the local GPU)
//     --check                determinism check: renders a few times twice and compares the pixels
//     --skip-existing        keep frames already on disk
//     --query "&lite=1"      extra URL parameters
//
// Serves docs/ on a local port, opens Chrome (/usr/bin/google-chrome) through puppeteer-core,
// waits for window.__video.ready, then for every frame calls __video.seek(t) and takes a
// screenshot of the whole stage (canvas plus the DOM caption layer).
// ANGLE on OpenGL/EGL gives slightly different pixels from one run to the next: Vulkan (GPU)
// or SwiftShader (CPU) are deterministic, check with --check.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOCS = path.resolve(HERE, '..', 'docs');
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';

// ------------------------------------------------------------------ options
function parseArgs(argv) {
  const o = { w: 2160, h: 2700, fps: 30, out: null, format: 'png', backend: 'vulkan', query: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--w') o.w = parseInt(next(), 10);
    else if (a === '--h') o.h = parseInt(next(), 10);
    else if (a === '--fps') o.fps = parseFloat(next());
    else if (a === '--preview') o.preview = true;
    else if (a === '--range') o.range = next().split(':').map(Number);
    else if (a === '--times') o.times = next().split(',').map(Number);
    else if (a === '--out') o.out = next();
    else if (a === '--format') o.format = next();
    else if (a === '--backend') o.backend = next();
    else if (a === '--check') o.check = true;
    else if (a === '--skip-existing') o.skip = true;
    else if (a === '--query') o.query = next();
    else throw new Error(`unknown option ${a}`);
  }
  if (o.preview) {
    if (!argv.includes('--w')) o.w = 540;
    if (!argv.includes('--h')) o.h = 675;
    if (!argv.includes('--fps')) o.fps = 15;
  }
  o.out = path.resolve(o.out || path.join(HERE, 'frames', ...(o.preview ? ['preview'] : [])));
  return o;
}

const BACKENDS = {
  // GPU compositing must stay off: with it, the Vulkan context is lost after the first frame.
  vulkan: ['--use-angle=vulkan', '--enable-features=Vulkan', '--disable-vulkan-surface', '--ignore-gpu-blocklist', '--disable-gpu-compositing'],
  swiftshader: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
};

// ------------------------------------------------------------------ static server
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.bin': 'application/octet-stream',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.mp4': 'video/mp4', '.ico': 'image/x-icon',
};

function serve(root) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let p = path.normalize(decodeURIComponent(url.pathname));
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(root, p);
    if (!file.startsWith(root)) { res.writeHead(403); res.end(); return; }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(buf);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// ------------------------------------------------------------------ main
async function main() {
  const o = parseArgs(process.argv.slice(2));
  fs.mkdirSync(o.out, { recursive: true });
  const server = await serve(DOCS);
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/index.html?video=1&w=${o.w}&h=${o.h}${o.query}`;

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [...(BACKENDS[o.backend] || BACKENDS.vulkan), '--hide-scrollbars', '--mute-audio', '--force-color-profile=srgb',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
    defaultViewport: { width: o.w, height: o.h, deviceScaleFactor: 1 },
    protocolTimeout: 600000,
  });
  const errors = [];
  try {
    const page = await browser.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') {
        const line = `[console.${m.type()}] ${m.text()}`;
        if (m.type() === 'error') errors.push(line);
        console.log(line);
      }
    });
    page.on('pageerror', (e) => { errors.push(`[pageerror] ${e.message}`); console.log(`[pageerror] ${e.message}`); });
    page.on('requestfailed', (r) => console.log(`[requestfailed] ${r.url()} ${r.failure()?.errorText}`));
    await page.goto(url, { waitUntil: 'load', timeout: 120000 });
    await page.waitForFunction(() => window.__video && window.__video.ready, { timeout: 120000 });
    await page.evaluate(() => window.__video.ready);
    const info = await page.evaluate(() => {
      const gl = document.getElementById('view').getContext('webgl2');
      const e = gl && gl.getExtension('WEBGL_debug_renderer_info');
      return { duration: window.__video.duration, fps: window.__video.fps, renderer: e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : '?' };
    });
    console.log(`renderer: ${info.renderer}`);
    console.log(`duration ${info.duration} s, capture ${o.w}x${o.h} at ${o.fps} fps -> ${o.out}`);

    const ext = o.format === 'jpeg' ? 'jpg' : 'png';
    const shot = async (t, file) => {
      await page.evaluate((tt) => window.__video.seek(tt), t);
      const opts = { type: o.format === 'jpeg' ? 'jpeg' : 'png', clip: { x: 0, y: 0, width: o.w, height: o.h }, captureBeyondViewport: false };
      if (o.format === 'jpeg') opts.quality = 92;
      const buf = await page.screenshot(opts);
      if (file) fs.writeFileSync(file, buf);
      return buf;
    };

    if (o.check) {
      // Same frame twice, in a different order: identical bytes expected.
      const ts = [0.5, 6.0, 15.0, 30.0];
      const first = [];
      for (const t of ts) first.push(crypto.createHash('md5').update(await shot(t)).digest('hex'));
      let same = 0;
      for (let k = ts.length - 1; k >= 0; k--) {
        const h = crypto.createHash('md5').update(await shot(ts[k])).digest('hex');
        console.log(`t=${ts[k]}: ${h === first[k] ? 'identical' : 'DIFFERENT'}`);
        if (h === first[k]) same++;
      }
      console.log(`determinism: ${same}/${ts.length} identical`);
    } else if (o.times) {
      for (const t of o.times) {
        const file = path.join(o.out, `t_${t.toFixed(2).padStart(5, '0')}.${ext}`);
        await shot(t, file);
        console.log(file);
      }
    } else {
      const n = Math.round(info.duration * o.fps);
      const [a, b] = o.range || [0, Infinity];
      const t0 = Date.now();
      let done = 0;
      for (let i = 0; i < n; i++) {
        const t = i / o.fps;
        if (t < a || t >= b) continue;
        const file = path.join(o.out, `f${String(i).padStart(5, '0')}.${ext}`);
        if (o.skip && fs.existsSync(file)) continue;
        await shot(Math.min(t, info.duration), file);
        done++;
        if (done % 30 === 0) {
          const s = (Date.now() - t0) / 1000;
          console.log(`frame ${i}/${n} (t=${t.toFixed(2)} s), ${(s / done).toFixed(2)} s per frame`);
        }
      }
      console.log(`${done} frames in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    }
  } finally {
    await browser.close();
    server.close();
  }
  if (errors.length) {
    console.log(`${errors.length} console error(s)`);
    process.exitCode = 2;
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
