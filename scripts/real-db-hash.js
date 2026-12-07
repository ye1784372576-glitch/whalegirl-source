'use strict';
/* 用**共享读**算真库 SHA256 + mtime —— Get-FileHash 会因为线上实例持锁而报"正由另一进程使用"。
   这不是"库变了"，只是独占打开失败。 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const P = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';
const fd = fs.openSync(P, 'r');
const h = crypto.createHash('sha256');
const buf = Buffer.alloc(1024 * 1024);
let n;
while ((n = fs.readSync(fd, buf, 0, buf.length)) > 0) h.update(buf.subarray(0, n));
fs.closeSync(fd);
const st = fs.statSync(P);
console.log(JSON.stringify({
  sha256: h.digest('hex').toUpperCase(),
  mtime: st.mtime.toISOString().replace('T', ' ').slice(0, 19),
  size: st.size,
}, null, 2));
