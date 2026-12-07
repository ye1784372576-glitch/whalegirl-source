'use strict';

/* ---------------------------------------------------------------------------
   启动器
   ---------------------------------------------------------------------------
   为什么要多这一层：

   本机当前这个进程树里被注入了 ELECTRON_RUN_AS_NODE=1。只要这个变量在，
   electron.exe 就会被当成**普通 Node** 来跑 —— 后果是：
     · require('electron') 只返回一个 exe 路径字符串（不是 API 对象）
     · app / BrowserWindow / ipcMain 全是 undefined
     · main.js 会在 ipcMain.handle(...) 那一行直接崩掉

   它**不是**用户级/机器级的持久环境变量（已查过），只是被当前 shell 继承下来的，
   所以用户自己开一个终端跑 npm start 通常不会遇到。但为了让「一键启动」在任何
   继承环境里都成立，这里显式把这个变量摘掉再拉起 electron。
   --------------------------------------------------------------------------- */

const { spawn } = require('node:child_process');
const path = require('node:path');

// 在普通 Node 里 require('electron') 返回的是 electron.exe 的绝对路径
const electronPath = require('electron');

const projectRoot = path.join(__dirname, '..');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_NO_ATTACH_CONSOLE;

const args = [projectRoot, ...process.argv.slice(2)];

const child = spawn(electronPath, args, {
  stdio: 'inherit',
  cwd: projectRoot,
  env,
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code == null ? 0 : code);
});

child.on('error', (err) => {
  console.error('[launcher] 拉起 electron 失败：', err.message);
  process.exit(1);
});
