'use strict';
/* 生成一张「提亮 + 对比增强 + 降采样」的预览图，并逐区统计亮度。
   用途：当人眼看到 A-dark 的深色截图觉得「几乎全黑」时，用区域亮度证明里面到底有没有内容。 */

const fs = require('node:fs');
const zlib = require('node:zlib');
const path = require('node:path');

function decodePng(buf) {
  let off = 8, w = 0, h = 0, bd = 0, ct = 0; const idat = []; let plte = null;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bd = data[8]; ct = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') plte = data;
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bd !== 8) throw new Error('bit depth ' + bd);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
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
      if (ft === 1) v += a; else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      cur[x] = v & 0xff;
    }
    cur.copy(out, y * stride); prev = cur;
  }
  return { w, h, channels, ct, plte, pixels: out, stride };
}

function rgbGetter(img) {
  const { channels, ct, plte, pixels, stride } = img;
  return (x, y) => {
    const o = y * stride + x * channels;
    if (ct === 3) { const i = pixels[o] * 3; return [plte[i], plte[i + 1], plte[i + 2]]; }
    if (ct === 0 || ct === 4) { const g = pixels[o]; return [g, g, g]; }
    return [pixels[o], pixels[o + 1], pixels[o + 2]];
  };
}

function regionStats(img, x0, y0, x1, y1, get) {
  let sum = 0, n = 0, maxL = 0;
  for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) {
    const [r, g, b] = get(x, y);
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sum += l; n += 1; if (l > maxL) maxL = l;
  }
  return { meanLum: +(sum / n).toFixed(1), maxLum: +maxL.toFixed(0) };
}

const src = process.argv[2];
const dst = process.argv[3];
const img = decodePng(fs.readFileSync(src));
const get = rgbGetter(img);
const { w, h } = img;

// 区域：标题栏 / 侧栏 / 内容区（内容区再切上中下三段）
const regions = {
  '标题栏': [0, 0, w, 130],
  '侧栏': [0, 145, 300, h],
  '内容区-上': [350, 100, w, 340],
  '内容区-中': [350, 340, w, 620],
  '内容区-下': [350, 620, w, h],
};
const stats = {};
for (const [k, r] of Object.entries(regions)) stats[k] = regionStats(img, r[0], r[1], r[2], r[3], get);

// 提亮 + 对比增强 + 2x 降采样（取平均），输出 PNG
const gain = 2.4, lift = 18, scale = 2;
const ow = Math.floor(w / scale), oh = Math.floor(h / scale);
const rows = [];
for (let y = 0; y < oh; y += 1) {
  const row = Buffer.alloc(1 + ow * 3);
  row[0] = 0;
  for (let x = 0; x < ow; x += 1) {
    let r = 0, g = 0, b = 0, c = 0;
    for (let dy = 0; dy < scale; dy += 1) for (let dx = 0; dx < scale; dx += 1) {
      const [pr, pg, pb] = get(Math.min(w - 1, x * scale + dx), Math.min(h - 1, y * scale + dy));
      r += pr; g += pg; b += pb; c += 1;
    }
    const f = (v) => Math.max(0, Math.min(255, Math.round((v / c - 0) * gain + lift)));
    row[1 + x * 3] = f(r); row[2 + x * 3] = f(g); row[3 + x * 3] = f(b);
  }
  rows.push(row);
}
const rawAll = Buffer.concat(rows);
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0, 0);
  return Buffer.concat([len, td, crc]);
}
let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c ^ -1;
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(ow, 0); ihdr.writeUInt32BE(oh, 4);
ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(rawAll, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
fs.writeFileSync(dst, png);

console.log(JSON.stringify({
  source: path.basename(src),
  size: `${w}x${h}`,
  regionMeanLuminance: stats,
  preview: dst,
  previewNote: `提亮 gain=${gain} lift=${lift}，降采样 ${scale}x → ${ow}x${oh}`,
}, null, 2));
