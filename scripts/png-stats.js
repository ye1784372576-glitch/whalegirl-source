'use strict';
/* PNG 像素体检：不解码库，自己解 PNG（zlib.inflateSync + unfilter）。
   目的：判断一张截图到底是「正常画面」还是「几乎全黑」——用数字说话，不靠肉眼。 */

const fs = require('node:fs');
const zlib = require('node:zlib');

function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8, w = 0, h = 0, bd = 0, ct = 0;
  const idat = [];
  let plte = null, trns = null;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bd = data[8]; ct = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bd !== 8) throw new Error('only bit depth 8 supported, got ' + bd);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  if (!channels) throw new Error('unsupported color type ' + ct);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const out = Buffer.alloc(h * stride);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y += 1) {
    const ft = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const cur = Buffer.alloc(stride);
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      cur[x] = v & 0xff;
    }
    cur.copy(out, y * stride);
    prev = cur;
  }
  return { w, h, channels, ct, plte, pixels: out, stride };
}

function analyze(file) {
  const img = decodePng(fs.readFileSync(file));
  const { w, h, channels, ct, plte, pixels, stride } = img;
  // 调色板/灰度按 ct 分支取 RGB
  const rgbAt = (x, y) => {
    const o = y * stride + x * channels;
    if (ct === 3) { const i = pixels[o] * 3; return [plte[i], plte[i + 1], plte[i + 2]]; }
    if (ct === 0 || ct === 4) { const g = pixels[o]; return [g, g, g]; }
    return [pixels[o], pixels[o + 1], pixels[o + 2]];
  };
  const colors = new Map();
  let sum = 0, sumSq = 0, n = 0, dark = 0, light = 0;
  const step = 1;
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const [r, g, b] = rgbAt(x, y);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sum += lum; sumSq += lum * lum; n += 1;
      if (lum < 16) dark += 1;
      if (lum > 150) light += 1;
      const k = (r << 16) | (g << 8) | b;
      colors.set(k, (colors.get(k) || 0) + 1);
    }
  }
  const mean = sum / n;
  const std = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
  const top = [...colors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([k, c]) => `#${k.toString(16).padStart(6, '0')}:${(c / n * 100).toFixed(1)}%`);
  return {
    file, w, h, colorType: ct, channels,
    distinctColors: colors.size,
    meanLuminance: +mean.toFixed(2),
    stdLuminance: +std.toFixed(2),
    pctPixelsDarkerThan16: +(dark / n * 100).toFixed(2),
    pctPixelsBrighterThan150: +(light / n * 100).toFixed(2),
    topColors: top,
    verdict: (colors.size < 50 || std < 4)
      ? '★ 近乎单色/全黑 —— 很可能是空渲染或没画完'
      : '有真实画面内容（颜色与亮度分布都够丰富）',
  };
}

for (const f of process.argv.slice(2)) {
  try { console.log(JSON.stringify(analyze(f), null, 2)); }
  catch (e) { console.log(JSON.stringify({ file: f, error: e.message }, null, 2)); }
}
