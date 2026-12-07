'use strict';

/* ===========================================================================
   智能体客户端（OpenAI 兼容 · 超时 3 秒 · 失败一次重试 · 一律可回退）
   ===========================================================================
   契约（重要）：
     · 本模块**永远不抛异常给调度器**。任何失败都返回 {ok:false, error}，
       由调用方退回固定时间表。断网时小督必须照常提醒 —— 这是赛题三的兜底卖点。
     · 只认结构化的四字段输出；模型胡说（少字段/超长/非布尔）一律判失败，
       绝不用「猜一个」的方式兜。
     · 不读环境变量以外的东西，密钥不进代码、不进日志。

   为什么是 OpenAI 兼容而不是绑死 Nexent：Nexent 的智能体对话接口是 OpenAI 兼容的，
   本地假智能体、DeepSeek 官方 API、Nexent 三者因此可以共用同一份客户端与同一份
   prompt —— 换后端不改代码，这也是「先用假智能体跑通管道」得以成立的前提。
   =========================================================================== */

const { validateDecision, OUTPUT_CONTRACT } = require('./decision-context');

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_RETRIES = 1;

function systemPrompt(profile = {}) {
  return [
    '你是一个学习陪伴智能体的决策核。你不负责聊天，只负责一件事：',
    '在给定的时刻，判断要不要现在打断这个人去提醒他汇报/开始学习。',
    '',
    '你知道的事实：',
    '- 这个人是大学生，白天有课，晚上 22:00 之后仍常在电脑前工作。',
    '- 他被催之后最常见的动作是「打开 DeepSeek 汇报学习进度」，而不是「开始番茄钟」。',
    '- 连续被催、催了没反应、在娱乐中被打断，都会让他更烦，反而更不想学。',
    '- 提醒发出去就收不回来，所以「不发」永远比「发错」安全一些；但连续几天完全没人管也不行。',
    '',
    '硬约束：',
    '1. 23:40 之后不要发「该学习了」，最多发一句睡觉提醒；',
    '2. 同一天已经发过 3 条以上、且他一次都没响应，就降低频率、换更小的要求；',
    '3. 他不在电脑前（atDesk=false）时，除非是睡觉提醒，否则不要发；',
    '4. 正文不超过 60 字，说人话，不训人、不鸡汤、不上价值；',
    '5. 要求要小到不可能失败（「先做 15 分钟」优于「该学习了」）。',
    profile.extra ? '\n额外背景：' + profile.extra : '',
    '',
    '只输出一个 JSON 对象，不要解释、不要代码块，字段：',
    JSON.stringify(OUTPUT_CONTRACT, null, 1),
  ].join('\n');
}

class AgentClient {
  /**
   * @param {object} opts { baseUrl, apiKey, model, timeoutMs, retries, profile }
   *   baseUrl 形如 https://api.deepseek.com/v1（不要带 /chat/completions）
   */
  constructor(opts = {}) {
    this.baseUrl = String(opts.baseUrl || '').replace(/\/+$/, '');
    this.apiKey = opts.apiKey || '';
    this.model = opts.model || '';
    this.timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
    this.retries = Number.isFinite(opts.retries) ? opts.retries : DEFAULT_RETRIES;
    this.profile = opts.profile || {};
    this._fetch = opts.fetch || (typeof fetch === 'function' ? fetch : null);
  }

  get configured() {
    return !!(this.baseUrl && this.model && this._fetch);
  }

  /** 只暴露给自检用；生产不要读 */
  describe() {
    return { baseUrl: this.baseUrl, model: this.model, timeoutMs: this.timeoutMs, retries: this.retries, configured: this.configured };
  }

  async _once(messages) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    const started = Date.now();
    try {
      const res = await this._fetch(this.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.apiKey ? { authorization: 'Bearer ' + this.apiKey } : {}),
        },
        body: JSON.stringify({
          model: this.model,
          messages,
          temperature: 0.2,
          stream: false,
          response_format: { type: 'json_object' },
        }),
        signal: ctrl.signal,
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return { ok: false, error: 'http_' + res.status + (body ? ':' + body.slice(0, 120) : ''), latencyMs };
      }
      const data = await res.json();
      const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (typeof content !== 'string') return { ok: false, error: 'no_content', latencyMs };
      let parsed;
      try { parsed = JSON.parse(content); } catch { return { ok: false, error: 'bad_json', latencyMs }; }
      const v = validateDecision(parsed);
      if (!v.ok) return { ok: false, error: 'invalid:' + v.error, latencyMs };
      return { ok: true, value: v.value, latencyMs };
    } catch (e) {
      const latencyMs = Date.now() - started;
      const aborted = e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')));
      return { ok: false, error: aborted ? 'timeout' : 'network:' + String((e && e.message) || e).slice(0, 80), latencyMs };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * @param {object} ctx 决策上下文（decision-context.normalize 的产物）
   * @returns {Promise<{ok:boolean, value?:object, error?:string, latencyMs:number, attempts:number}>}
   */
  async decide(ctx) {
    if (!this.configured) return { ok: false, error: 'not_configured', latencyMs: 0, attempts: 0 };
    const messages = [
      { role: 'system', content: systemPrompt(this.profile) },
      { role: 'user', content: JSON.stringify(ctx) },
    ];
    let last = { ok: false, error: 'unknown', latencyMs: 0 };
    let total = 0;
    for (let i = 0; i <= this.retries; i += 1) {
      last = await this._once(messages);
      total += last.latencyMs || 0;
      if (last.ok) return { ...last, latencyMs: total, attempts: i + 1 };
    }
    return { ...last, latencyMs: total, attempts: this.retries + 1 };
  }
}

module.exports = { AgentClient, systemPrompt, DEFAULT_TIMEOUT_MS };
