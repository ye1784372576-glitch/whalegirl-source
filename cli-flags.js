'use strict';

/* ===========================================================================
   命令行开关解析（**独立模块，便于单测**）
   ===========================================================================
   支持两种写法：
     --flag=value      等号形式
     --flag value      空格形式（值取下一个 argv 元素）
   纯开关（不带值）：--hidden / --allow-real-write / --no-popup / --fresh …

   ⚠️ 事故复盘（必须记住，这是本项目代价最大的一次静默失败）：
     上一版**只认 `--flag=value`**。照 `--db "D:\...\whalegirl.sqlite"`（**空格形式**）
     启动时，`out['db']` 变成布尔 `true` → `setCliDbPath("true")` → 库指向字面量 "true"
     → **0 条提醒、不弹窗、无心跳、零报错**；界面只是那个「还没有提醒」空态，
     长得像"用户自己没加提醒"。目录里还真生成了一个名为 `true` 的文件（心跳写进去的）。
   铁律：**"必须带值"的开关绝不允许静默退化成 `true`** —— 缺值就响亮失败。
   =========================================================================== */

const REQUIRES_VALUE = new Set([
  'db', 'heartbeat', 'tick-seconds', 'exit-after', 'auto-exit-ms',
  'lock-suffix', 'respawn-hidden', 'respawn-heartbeat',
  'shot', 'shot-all', 'report', 'probe', 'out', 'boot-report',
  'tab', 'period', 'delay', 'window-size', 'user-data-dir', 'boot-select-task', 'probe-total-ms', 'quit-delay-ms', 'popup-selftest', 'popup-render-test',
  'theme',
  'quiet',
  'probe-gui-fail',
  'drill',
  // 赛题三：决策模式与智能体端点。--decide 必须带值（off|rule|agent），
  // 写成裸 --decide 会被拒——理由同 --db：绝不静默退化成 true。
  'decide', 'agent-base-url', 'agent-model', 'agent-timeout-ms', 'aw-url',
  'popup-demo-texts',
]);

/** 纯开关（不带值）：显式列出来，免得将来有人把它们误加进 REQUIRES_VALUE。 */
const PURE_FLAGS = new Set([
  'hidden', 'allow-real-write', 'no-popup', 'no-takeover', 'fresh', 'respawn-selftest',
  // 全屏是**纯开关**：写成 `--fullscreen=<值>` 没意义，所以它属于这里、不属于上面。
  // （第一版我加错到 REQUIRES_VALUE 了 → 裸 `--fullscreen` 被拒："需要一个值"。）
  'fullscreen',
  // `--visible`：自检专用，把窗口显出来（隐藏窗口进不了全屏，也截不到新帧）
  'visible',
  // `--no-tray`：自检/截图实例不建托盘（别往用户托盘里闪图标）
  'no-tray',
  // `--no-tracker`：禁用后台用机窗口采样（自检/轻量模式用）
  'no-tracker',
  // 自检：模拟托盘「退出小督」，验证退出后不重拉后台实例
  'tray-quit-selftest',
]);

/**
 * @param {string[]} argv
 * @returns {object} 解析结果；`__problems` 为缺值等问题的说明数组（空数组=没问题）
 */
function parseFlags(argv) {
  const out = {};
  const problems = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i]);
    if (!a.startsWith('--')) continue;
    const eq = /^--([^=]+)=(.*)$/.exec(a);
    if (eq) { out[eq[1]] = eq[2]; continue; }
    const name = a.slice(2);
    if (REQUIRES_VALUE.has(name)) {
      const next = argv[i + 1];
      if (next !== undefined && !String(next).startsWith('--')) {
        out[name] = String(next);
        i += 1;                       // 消费掉这个值
        continue;
      }
      problems.push(`--${name} 需要一个值，但没给（写成 --${name}=<值> 或 --${name} <值>）`);
      out[name] = undefined;
      continue;
    }
    out[name] = true;                 // 真正的纯开关
  }
  out.__problems = problems;
  return out;
}

function formatProblems(problems) {
  return ['[启动参数错误] 拒绝以这种参数启动：', ...(problems || []).map((p) => '  · ' + p)].join('\n');
}

module.exports = { parseFlags, formatProblems, REQUIRES_VALUE, PURE_FLAGS };
