#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as lark from '@larksuiteoapi/node-sdk';
import { fetch as undiciFetch, ProxyAgent } from 'undici';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseArgs(argv) {
  const args = { config: path.join(__dirname, 'config.json'), wakeOnce: null, status: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1]) {
      args.config = argv[++i];
    } else if (a === '--wake-once') {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args.wakeOnce = next;
        i++;
      } else {
        args.wakeOnce = 'all';
      }
    } else if (a === '--status') {
      args.status = true;
    }
  }
  return args;
}

const cliArgs = parseArgs(process.argv);
const configPath = expandHome(cliArgs.config);
if (!fs.existsSync(configPath)) {
  console.error(`[doorman] Config file not found: ${configPath}`);
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const guardianDir = expandHome(config.museGuardianDir || '~/muse-guardian');
const repoDir = path.join(guardianDir, 'repo', 'MuseAutoApprove');
const nodeBin = config.nodeBin || process.execPath;
const museProxy = (config.museProxy || '').trim();
const periodicWakeMinutes = Number(config.periodicWakeMinutes ?? 30);
const logDir = path.join(__dirname, 'logs');
const ndjsonLogPath = path.join(logDir, 'doorman.ndjson');
fs.mkdirSync(logDir, { recursive: true });

const proxyAgent = museProxy ? new ProxyAgent(museProxy) : undefined;
const lastWakeState = new Map();
let nextPeriodicAt = null;

function logEvent(event, extra = {}) {
  const entry = { ts: new Date().toISOString(), event, ...extra };
  const line = JSON.stringify(entry);
  console.log(line);
  try {
    fs.appendFileSync(ndjsonLogPath, line + '\n', 'utf8');
  } catch (err) {
    console.error('[doorman] log write failed:', err.message);
  }
}

function accountPaths(accountId) {
  const base = path.join(guardianDir, 'accounts', accountId);
  return {
    dataDir: path.join(base, 'data'),
    logDir: path.join(base, 'log'),
    cookiesPath: path.join(base, 'data', 'cookies.json'),
    configPath: path.join(base, 'data', 'muse-config.json'),
  };
}

function readHatchSess(cookiesPath) {
  if (!fs.existsSync(cookiesPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cookiesPath, 'utf8'));
    if (Array.isArray(raw)) {
      const hit = raw.find((c) => c && c.name === 'hatch_sess' && c.value);
      return hit ? hit.value : null;
    }
    if (raw && typeof raw === 'object') {
      return raw.hatch_sess || null;
    }
  } catch {
    return null;
  }
  return null;
}

function readVmId(museConfigPath) {
  if (!fs.existsSync(museConfigPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(museConfigPath, 'utf8'));
    return raw.vmId || raw.vm_id || null;
  } catch {
    return null;
  }
}

async function runDaemonOnce(accountId) {
  const paths = accountPaths(accountId);
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.logDir, { recursive: true });
  const env = {
    ...process.env,
    MUSE_DATA_DIR: paths.dataDir,
    MUSE_LOG_DIR: paths.logDir,
    MUSE_GUARD_DATA: paths.dataDir,
  };
  if (museProxy) {
    env.MUSE_PROXY = museProxy;
  }
  const { stdout, stderr } = await execFileAsync(
    nodeBin,
    ['muse-daemon.cjs', '--once', '--always'],
    { cwd: repoDir, env, timeout: 60000, maxBuffer: 2 * 1024 * 1024 }
  );
  return { stdout: (stdout || '').trim(), stderr: (stderr || '').trim() };
}

async function postWake(hatchSess, vmId) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const fetchOpts = {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Cookie: `hatch_sess=${hatchSess}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
        Origin: 'https://muse.ai',
        Referer: 'https://muse.ai/',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
      },
      body: JSON.stringify({ vm_id: vmId }),
    };
    if (proxyAgent) {
      fetchOpts.dispatcher = proxyAgent;
    }
    const res = await undiciFetch('https://muse.ai/api/hatch/vm/wake', fetchOpts);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON response
    }
    return { ok: res.ok, status: res.status, json, text: text.slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}

async function wakeAccount(acc, trigger = 'manual') {
  const start = Date.now();
  const paths = accountPaths(acc.id);
  let relogged = false;
  let hatchSess = readHatchSess(paths.cookiesPath);
  let vmId = readVmId(paths.configPath);

  if (!hatchSess || !vmId) {
    logEvent('wake_session_missing_refresh', { account: acc.id, trigger, hasSess: !!hatchSess, hasVmId: !!vmId });
    try {
      await runDaemonOnce(acc.id);
      relogged = true;
      hatchSess = readHatchSess(paths.cookiesPath);
      vmId = readVmId(paths.configPath);
    } catch (err) {
      const result = {
        account: acc.id,
        label: acc.aliases?.[0] || acc.id,
        ok: false,
        status: 0,
        error: `刷新会话失败: ${err.message}`,
        relogged,
        elapsedMs: Date.now() - start,
        at: new Date().toISOString(),
        trigger,
      };
      lastWakeState.set(acc.id, result);
      logEvent('wake_failed', result);
      return result;
    }
  }

  if (!hatchSess || !vmId) {
    const result = {
      account: acc.id,
      label: acc.aliases?.[0] || acc.id,
      ok: false,
      status: 0,
      error: '缺少 hatch_sess 或 vmId，请检查账号凭据',
      relogged,
      elapsedMs: Date.now() - start,
      at: new Date().toISOString(),
      trigger,
    };
    lastWakeState.set(acc.id, result);
    logEvent('wake_failed', result);
    return result;
  }

  try {
    let resp = await postWake(hatchSess, vmId);
    if ((resp.status === 401 || resp.status === 403) && !relogged) {
      logEvent('wake_401_relogin', { account: acc.id, trigger, status: resp.status });
      await runDaemonOnce(acc.id);
      relogged = true;
      hatchSess = readHatchSess(paths.cookiesPath);
      vmId = readVmId(paths.configPath) || vmId;
      if (hatchSess && vmId) {
        resp = await postWake(hatchSess, vmId);
      }
    }

    const result = {
      account: acc.id,
      label: acc.aliases?.[0] || acc.id,
      vmId,
      ok: resp.ok,
      status: resp.status,
      body: resp.json || resp.text,
      relogged,
      elapsedMs: Date.now() - start,
      at: new Date().toISOString(),
      trigger,
    };
    lastWakeState.set(acc.id, result);
    logEvent(resp.ok ? 'wake_ok' : 'wake_error', result);
    return result;
  } catch (err) {
    const result = {
      account: acc.id,
      label: acc.aliases?.[0] || acc.id,
      vmId,
      ok: false,
      status: 0,
      error: err.message,
      relogged,
      elapsedMs: Date.now() - start,
      at: new Date().toISOString(),
      trigger,
    };
    lastWakeState.set(acc.id, result);
    logEvent('wake_exception', result);
    return result;
  }
}

function findAccounts(target) {
  const all = config.accounts || [];
  if (!target || /^(全部|all|所有)$/i.test(target.trim())) {
    return all;
  }
  const q = target.trim().toLowerCase();
  return all.filter((acc) => {
    if (acc.id.toLowerCase() === q) return true;
    return (acc.aliases || []).some((a) => String(a).toLowerCase() === q);
  });
}

function formatWakeSummary(results) {
  return results
    .map((r) => {
      const tag = `${r.label}(${r.account})`;
      if (r.ok) {
        const apiStatus = r.body?.status || 'ok';
        const reloginNote = r.relogged ? '，已自动续登' : '';
        return `✅ ${tag}：敲门成功 (HTTP ${r.status} / ${apiStatus}，${r.elapsedMs}ms${reloginNote})，约 15~25 秒内恢复飞书对话`;
      }
      return `❌ ${tag}：敲门失败 (${r.status ? `HTTP ${r.status}` : '网络/本地错误'}，${r.error || JSON.stringify(r.body)})`;
    })
    .join('\n');
}

function buildStatusText() {
  const all = config.accounts || [];
  const nextText = nextPeriodicAt
    ? new Date(nextPeriodicAt).toLocaleString('zh-CN', { hour12: false })
    : '未启动';
  const lines = ['门童状态', `下次定时敲门：${nextText}`, ''];
  for (const acc of all) {
    const paths = accountPaths(acc.id);
    const hasSess = !!readHatchSess(paths.cookiesPath);
    const lastWake = lastWakeState.get(acc.id);
    const title = acc.aliases && acc.aliases.length > 0 ? acc.aliases.join('/') : acc.id;
    lines.push(`${title} | 会话：${hasSess ? '有效' : '缺失'} | 定时敲门：${acc.autoWake === false ? '关闭' : '开启'}`);
    if (lastWake) {
      const t = new Date(lastWake.at).toLocaleTimeString('zh-CN', { hour12: false });
      lines.push(`最近敲门：${lastWake.ok ? '成功' : '失败'} (${t})`);
    } else {
      lines.push('最近敲门：未触发');
    }
  }
  return lines.join('\n');
}

function buildHelpText() {
  const accList = (config.accounts || [])
    .map((a) => `• ${(a.aliases || [a.id]).join('/')}`)
    .join('\n');
  return [
    'Muse 飞书门童指令：',
    '• 唤醒 / 敲门 / 唤醒 全部 — 唤醒所有 Muse 沙箱',
    '• 唤醒 <别名或账号名> — 精准唤醒指定沙箱',
    '• 状态 — 查看账号会话与定时敲门状态',
    '• 放行 <别名或账号名> — 手动触发一次外联审批放行',
    '• 列表 / 帮助 — 查看托管账号与指令',
    '',
    `定时双保险：每 ${periodicWakeMinutes} 分钟自动纯 HTTP 敲门一次`,
    '',
    '已托管账号：',
    accList || '(暂无)',
  ].join('\n');
}

async function wakeAccountsSequential(accounts, trigger) {
  const results = [];
  for (let i = 0; i < accounts.length; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 2000));
    results.push(await wakeAccount(accounts[i], trigger));
  }
  return results;
}

if (cliArgs.status) {
  console.log(buildStatusText());
  process.exit(0);
}

if (cliArgs.wakeOnce !== null) {
  const targets = findAccounts(cliArgs.wakeOnce);
  if (targets.length === 0) {
    console.error(`[doorman] No matching account for: ${cliArgs.wakeOnce}`);
    process.exit(1);
  }
  const results = await wakeAccountsSequential(targets, 'cli_once');
  console.log(formatWakeSummary(results));
  process.exit(results.every((r) => r.ok) ? 0 : 2);
}

const { appId, appSecret } = config.feishu || {};
if (!appId || !appSecret || appId.includes('YOUR_')) {
  console.error('[doorman] Missing valid feishu.appId / feishu.appSecret in config.json');
  process.exit(1);
}

const larkClient = new lark.Client({
  appId,
  appSecret,
  appType: lark.AppType.SelfBuild,
  domain: lark.Domain.Feishu,
});

const seenMessages = new Set();
function markSeen(msgId) {
  if (!msgId) return false;
  if (seenMessages.has(msgId)) return true;
  seenMessages.add(msgId);
  if (seenMessages.size > 500) {
    const first = seenMessages.values().next().value;
    seenMessages.delete(first);
  }
  return false;
}

async function replyText(messageId, text) {
  try {
    await larkClient.im.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: 'text',
        content: JSON.stringify({ text }),
      },
    });
  } catch (err) {
    logEvent('feishu_reply_error', { messageId, error: err.message });
  }
}

function cleanUserText(rawContent) {
  try {
    const parsed = JSON.parse(rawContent || '{}');
    const txt = String(parsed.text || '');
    return txt.replace(/@_user_\d+/g, '').trim();
  } catch {
    return '';
  }
}

async function handleMessage(data) {
  const msg = data?.message;
  if (!msg) return;
  const messageId = msg.message_id;
  if (markSeen(messageId)) return;
  if (msg.message_type !== 'text') return;

  const text = cleanUserText(msg.content);
  if (!text) return;

  logEvent('feishu_cmd_received', { messageId, chatType: msg.chat_type, text });

  const wakeMatch = text.match(/^(?:唤醒|敲门|wake)(?:\s+(.*))?$/i);
  if (wakeMatch) {
    const targetArg = (wakeMatch[1] || '全部').trim();
    const targets = findAccounts(targetArg);
    if (targets.length === 0) {
      await replyText(messageId, `未找到账号「${targetArg}」。发送「列表」查看可用账号。`);
      return;
    }
    const results = await wakeAccountsSequential(targets, 'feishu_cmd');
    await replyText(messageId, formatWakeSummary(results));
    return;
  }

  if (/^(?:状态|status)$/i.test(text)) {
    await replyText(messageId, buildStatusText());
    return;
  }

  const approveMatch = text.match(/^(?:放行|审批|approve)(?:\s+(.*))?$/i);
  if (approveMatch) {
    const targetArg = (approveMatch[1] || '全部').trim();
    const targets = findAccounts(targetArg);
    if (targets.length === 0) {
      await replyText(messageId, `未找到账号「${targetArg}」。发送「列表」查看可用账号。`);
      return;
    }
    const lines = [];
    for (const acc of targets) {
      try {
        await runDaemonOnce(acc.id);
        lines.push(`✅ ${acc.aliases?.[0] || acc.id}(${acc.id})：已触发一次外联自动放行`);
      } catch (err) {
        lines.push(`❌ ${acc.aliases?.[0] || acc.id}(${acc.id})：放行失败 (${err.message})`);
      }
    }
    await replyText(messageId, lines.join('\n'));
    return;
  }

  if (/^(?:列表|帮助|help|list|\?|？)$/i.test(text)) {
    await replyText(messageId, buildHelpText());
    return;
  }

  await replyText(messageId, `收到「${text}」，未匹配指令。\n\n${buildHelpText()}`);
}

function startPeriodicWake() {
  if (!periodicWakeMinutes || periodicWakeMinutes <= 0) {
    logEvent('periodic_wake_disabled');
    return;
  }
  const intervalMs = periodicWakeMinutes * 60 * 1000;
  const runBatch = async (trigger) => {
    const targets = (config.accounts || []).filter((a) => a.autoWake !== false);
    if (targets.length === 0) return;
    logEvent('periodic_wake_start', { trigger, count: targets.length });
    await wakeAccountsSequential(targets, trigger);
    nextPeriodicAt = Date.now() + intervalMs;
  };

  nextPeriodicAt = Date.now() + intervalMs;
  if (config.wakeOnStart) {
    runBatch('startup_wake').catch((err) => logEvent('periodic_wake_error', { error: err.message }));
  }

  setInterval(() => {
    runBatch(`periodic_${periodicWakeMinutes}m`).catch((err) =>
      logEvent('periodic_wake_error', { error: err.message })
    );
  }, intervalMs);

  logEvent('periodic_wake_scheduled', {
    intervalMinutes: periodicWakeMinutes,
    nextAt: new Date(nextPeriodicAt).toISOString(),
  });
}

const eventDispatcher = new lark.EventDispatcher({}).register({
  'im.message.receive_v1': async (data) => {
    handleMessage(data).catch((err) => logEvent('handle_message_error', { error: err.message }));
  },
});

const wsClient = new lark.WSClient({
  appId,
  appSecret,
  domain: lark.Domain.Feishu,
  loggerLevel: lark.LoggerLevel.info,
});

startPeriodicWake();
logEvent('doorman_starting', {
  accounts: (config.accounts || []).map((a) => a.id),
  periodicWakeMinutes,
  hasProxy: !!museProxy,
});

wsClient.start({ eventDispatcher });
