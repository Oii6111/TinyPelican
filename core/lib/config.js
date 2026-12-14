// 小鹈鹕核心 — 配置加载
// 统一从 config.json 读取配置并合并默认值。
'use strict';

const fs = require('fs');
const { getPaths } = require('./paths');

const DEFAULTS = {
  selfNicknames: [],
  userPersona: '',
  profileAutoUpdate: { enabled: true, days: 7, scope: 'all' },
  webSearch: {
    enabled: false, provider: 'searxng', fallback: '', timeoutMs: 45000, maxResults: 6,
    searxng: { baseUrl: '' },
    moonshot: { baseUrl: 'https://api.moonshot.cn/v1', apiKey: '', model: 'kimi-k2.6' }
  },
  email: {
    enabled: false,
    accountId: 'default',
    address: '',
    initialDays: 30,
    importantPush: false,
    folder: 'INBOX',
    reconnectMinMs: 1000,
    reconnectMaxMs: 300000,
    imap: { host: '', port: 993, secure: true, rejectUnauthorized: true, username: '', password: '' },
    smtp: { host: '', port: 465, secure: true, rejectUnauthorized: true, username: '', password: '' }
  },
  // 剪贴板轮询间隔：调小能让建议回复更快感知到复制（300ms 只比 700ms 多约 1% 单核）
  pollMs: 400,
  // 判定为「一段聊天」的最少匹配行数（按参与匹配的原始行数算，不是消息条数）：
  // 一条块格式消息（昵称/时间/内容）= 3 行，所以默认 2 也能识别「只复制一条消息」。
  minMatchLines: 2,
  relationCheck: { enabled: true, days: 7 },
  intent: {
    agent: 'intent',
    provider: 'deepseek',
    model: '',
    chatTimeoutMs: 120000,
    highConfidence: 0.85,
    mediumConfidence: 0.5,
    maxMessagesPerBatch: 50,
    // 截止时间已经过去这么多天、且模型没说仍然未完成的，不再生成待确认事项
    staleDeadlineDays: 2,
    agentTimeoutMs: 120000,
    // 触发后先等这么久没有新触发才真正扫描：连续复制多条消息只会跑一轮
    debounceMs: 2500,
    // 两轮扫描之间的最小间隔（分钟）：冷却期内的触发排队到点再跑，避免一条消息一次全量扫描
    minIntervalMinutes: 1,
    scanIntervalMs: 0
  },
  reminder: {
    deadlineLeadDays: [1],
    deadlineLeadHours: [2],
    scheduleLeadMinutes: 30
  },
  doNotDisturb: {
    enabled: true,
    start: '23:00',
    end: '08:00'
  },
  weixinPush: {
    enabled: false,
    notifyComplete: true,
    accountId: '',
    to: ''
  },
  engine: {
    // 默认服务商 = DeepSeek：产品的默认模型、内置 DSH 的 llm-deepseek 路由、
    // 意图识别默认（intent.provider=deepseek）都是它，默认值不该是硅基流动的 Qwen。
    provider: 'deepseek',
    providers: {
      siliconflow: { baseUrl: 'https://api.siliconflow.cn/v1', apiKey: '', model: 'Qwen/Qwen3.5-9B' },
      openai: { baseUrl: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o-mini' },
      deepseek: { baseUrl: 'https://api.deepseek.com', apiKey: '', model: 'deepseek-flash' },
      ollama: { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: 'qwen3:8b' },
      custom: { baseUrl: '', apiKey: '', model: '' }
    },
    timeoutMs: 120000,
    retries: 2,
    smallModel: ''
  },
  memory: {
    // 画像分片并行度。分片只做「抽取证据 → 候选结论」，互不依赖，可以并发跑；
    // 官方并发额度很高，这里只是别把队列一次挤爆，实际分片数通常远小于它。
    profileConcurrency: 8
  },
  agent: {
    reply: {
      enabled: true,
      profile: 'tinypelican',
      maxHistory: 12,
      timeoutMs: 180000
    },
    queue: {
      enabled: true,
      intervalMs: 10000,
      maxConcurrent: 1,
      profile: 'tinypelican',
      timeoutMs: 300000
    },
    // DSH WebUI（dsh web）内置鉴权的登录令牌：留空也能用——
    // 由本程序拉起 dsh web 时会自动从启动日志抓取；用户自己启动时，把日志里的 ?token= 填到这里（认证一次即可，cookie 会落盘复用）
    dsh: {
      webToken: ''
    }
  },
  proactivity: {
    level: 'L2'
  },
  capture: {
    enabled: true,
    // 复制聊天时截一张窗口顶部标题条，用视觉模型读出「当前是哪个会话」。
    // 微信电脑版是单窗格、窗口标题恒为「微信」，剪贴板里也没有群名，
    // 所以只有这一条路能区分「和他私聊」和「群里只有他一个人在说话」。
    // 只截标题条、不截消息正文；读不出来就退回按发言人推断，不影响入库。
    readSessionTitle: true,
    replySuggestions: {
      enabled: true,
      optionCount: 3,
      // 快速模式（默认，关模型思考）：每组最多 4 条、每条不超过 40 字
      maxMessagesPerPlan: 4,
      maxMessageChars: 40,
      deepMaxMessagesPerPlan: 4,
      deepMaxMessageChars: 40,
      deepTimeoutMs: 120000,
      maxHistoryMessages: 24,
      expireSeconds: 300,
      maxOptionChars: 120,
      timeoutMs: 30000,
      // 深度思考是否走「每个联系人一个 DSH 会话」（首轮注入规则，之后只追加新聊天）。
      // 关掉就退回直连模型；会话不可用时本来就会自动回退。
      agentSession: true
    }
  },
  heartbeat: {
    intervalSec: 30
  },
  notify: {
    mode: 'weixin', // weixin | weixin-then-bark | bark | off
    channels: {
      weixin: { enabled: true, direction: 'bidirectional', label: '微信 iLink' },
      bark: { enabled: true, direction: 'outbound', label: 'Bark' }
    },
    events: {
      captureComplete: false,
      intent: true,
      reminder: true,
      relation: true,
      emailImportant: false
    },
    bark: {
      server: 'https://api.day.app',
      key: '',
      group: '小鹈鹕',
      subtitle: '',
      level: 'active', // active | timeSensitive | passive | critical
      sound: '',
      icon: 'https://cdn.jsdelivr.net/gh/Oii6111/TinyPelican@main/logo2.png',
      badge: 0,
      url: '',
      copy: '',
      autoCopy: false,
      call: false,
      isArchive: true
    }
  },
  auth: {
    enabled: false,
    username: 'admin',
    password: ''
  }
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// 深合并：对象递归合并，数组/标量以配置值为准
function deepMerge(base, patch) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const key of Object.keys(patch || {})) {
    const pv = patch[key];
    if (isPlainObject(pv) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], pv);
    } else {
      out[key] = pv;
    }
  }
  return out;
}

function loadConfig(configPath) {
  const p = configPath || getPaths().config;
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {}
  const merged = deepMerge(DEFAULTS, raw);
  if (isPlainObject(raw.weixinPush)) {
    const hasCanonicalEvents = isPlainObject(raw.notify) && isPlainObject(raw.notify.events)
      && Object.prototype.hasOwnProperty.call(raw.notify.events, 'captureComplete');
    if (!isPlainObject(raw.notify) || !hasCanonicalEvents) {
      if (raw.weixinPush.enabled === false) merged.notify.mode = 'off';
      else if (!isPlainObject(raw.notify)) merged.notify.mode = 'weixin';
      if (raw.weixinPush.notifyComplete !== undefined && !hasCanonicalEvents) {
        merged.notify.events.captureComplete = raw.weixinPush.notifyComplete === true;
      }
    }
  }
  return merged;
}

module.exports = { DEFAULTS, deepMerge, loadConfig };
