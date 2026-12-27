#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createWeixinIlinkRuntime } from './adapters/weixin-ilink.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHAT_WORKER_PATH = path.join(__dirname, 'muse-chat.cjs');

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseArgs(argv) {
  const out = { config: path.join(__dirname, 'wx-config.json'), selfTest: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1]) out.config = argv[++i];
    else if (a === '--self-test') out.selfTest = true;
  }
  return out;
}

export function normalizeCmdText(raw) {
  return String(raw || '').trim().replace(/^\/+/, '').replace(/[。！？.!?]+$/g, '').trim();
}

export function resolveSingleAccount(all, token) {
  const key = String(token || '').trim().toLowerCase();
  if (!key) return null;
  for (const a of all) {
    if (String(a.id).toLowerCase() === key) return a;
    if (Array.isArray(a.aliases) && a.aliases.some((al) => String(al).toLowerCase() === key)) return a;
  }
  return null;
}

export function resolveMultiAccounts(all, target) {
  const raw = String(target || '').trim();
  if (!raw || raw === '全部' || raw.toLowerCase() === 'all') return [...all];
  const picked = [];
  const add = (a) => { if (a && !picked.some((x) => x.id === a.id)) picked.push(a); };
  for (const tok of raw.split(/[,，、\s]+/).filter(Boolean)) {
    const m = tok.match(/^(\d+)[-~～](\d+)$/);
    if (m) {
      const s = Number(m[1]);
      const e = Number(m[2]);
      for (let i = Math.min(s, e); i <= Math.max(s, e); i++) add(resolveSingleAccount(all, `${i}号`) || all[i - 1]);
      continue;
    }
    add(resolveSingleAccount(all, tok));
  }
  return picked;
}

export function detectMediaIntent(prompt) {
  const s = String(prompt || '').toLowerCase();
  if (/(视频|动画|short|video|mp4|动图|秒.*片|片子)/.test(s)) {
    return { expect: 'video', label: '视频', waitMs: 240000, graceMs: 90000 };
  }
  if (/(图片|海报|插画|画一|画张|生图|生成.*图|image|png|jpg|photo|poster)/.test(s)) {
    return { expect: 'image', label: '图片', waitMs: 120000, graceMs: 25000 };
  }
  return { expect: null, label: '对话', waitMs: 90000, graceMs: 4000 };
}

export function parseBroadcastCommand(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(?:群发|广播|broadcast)(?:([^\s\n]+))?[\s\n]+([\s\S]+)$/i);
  if (!m) return null;
  const first = (m[1] || '').trim();
  const rest = (m[2] || '').trim();
  if (!first) return { target: '全部', prompt: rest };
  if (/^(?:全部|all|\d+(?:号)?(?:[-~,，、]\d+(?:号)?)*|[a-z0-9_-]+)$/i.test(first) && rest) {
    return { target: first, prompt: rest };
  }
  return { target: '全部', prompt: `${first} ${rest}`.trim() };
}

export function parseDirectAccountCommand(raw, all) {
  const s = String(raw || '').trim();
  const m = s.match(/^(?:发(?:给)?\s*)?([a-zA-Z0-9_\u4e00-\u9fa5]+)[:：\s]+([\s\S]+)$/);
  if (!m) return null;
  const acc = resolveSingleAccount(all, m[1]);
  if (!acc) return null;
  const prompt = m[2].trim();
  if (!prompt) return null;
  return { acc, prompt };
}

export function buildWhoamiReply(botLabel, senderId, boundAcc) {
  return [
    `通道：微信`,
    `编号/名称：${botLabel}`,
    `你的微信 ID：${senderId || '未知'}`,
    `当前绑定：${boundAcc ? `${boundAcc.aliases?.[0] || boundAcc.id}(${boundAcc.id})` : '未绑定（发送「绑定 1号/2号/3号/4号」即可绑定）'}`,
  ].join('\n');
}

export function formatBotLabel(botCfg) {
  return botCfg.slot ? `${botCfg.slot}（${botCfg.name}）` : String(botCfg.name || 'wx');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain && process.argv.includes('--self-test')) {
  const accs = [
    { id: 'account1', aliases: ['1号', '1'] },
    { id: 'account2', aliases: ['2号', '2'] },
    { id: 'account3', aliases: ['3号', '3'] },
    { id: 'account4', aliases: ['4号', '4'] },
  ];
  const tests = [
    normalizeCmdText('/我是谁。') === '我是谁',
    resolveSingleAccount(accs, '4号')?.id === 'account4',
    resolveMultiAccounts(accs, '1,3').map((a) => a.id).join(',') === 'account1,account3',
    detectMediaIntent('给我做个3秒视频').expect === 'video',
    detectMediaIntent('画一张图').expect === 'image',
    detectMediaIntent('你好').expect === null,
    parseBroadcastCommand('群发 帮我查版本')?.target === '全部',
    parseDirectAccountCommand('4号 你好', accs)?.acc.id === 'account4',
    buildWhoamiReply('1号（bot1）', 'u@im.wechat', null).includes('编号/名称：1号（bot1）') && !buildWhoamiReply('1号（bot1）', 'u@im.wechat', null).includes('飞书'),
    formatBotLabel({ slot: '1号', name: 'bot1' }) === '1号（bot1）',
  ];
  const bad = tests.filter((x) => !x).length;
  console.log(bad === 0 ? `[wx-doorman self-test] ALL PASSED (${tests.length}/${tests.length})` : `[wx-doorman self-test] FAILED (${bad})`);
  process.exit(bad === 0 ? 0 : 1);
}

if (isMain) {
  const cliArgs = parseArgs(process.argv);
  const configPath = expandHome(cliArgs.config);
  if (!fs.existsSync(configPath)) {
    console.error(`[wx-doorman] Config not found: ${configPath}`);
    process.exit(1);
  }
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const guardianDir = expandHome(config.museGuardianDir || '~/muse-guardian');
  const repoDir = path.join(guardianDir, 'repo', 'MuseAutoApprove');
  const nodeBin = config.nodeBin || process.execPath;
  const museProxy = config.museProxy || '';
  const logDir = expandHome(config.logDir || path.join(__dirname, 'logs'));
  const mediaDir = path.join(logDir, 'wx-media');
  const ndjsonPath = path.join(logDir, 'wx-doorman.ndjson');
  const bindingsPath = expandHome(config.bindingsFile || path.join(logDir, 'wx-bindings.json'));
  const accounts = Array.isArray(config.accounts) ? config.accounts : [];
  const bots = (Array.isArray(config.bots) ? config.bots : []).filter((b) => b && b.tokenFile);

  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(mediaDir, { recursive: true });

  if (bots.length === 0) {
    console.error('[wx-doorman] No valid WeChat bots configured in wx-config.json');
    process.exit(1);
  }

  function logEvent(event, extra = {}) {
    const line = JSON.stringify({ ts: new Date().toISOString(), event, ...extra });
    console.log(line);
    try { fs.appendFileSync(ndjsonPath, line + '\n', 'utf8'); } catch {}
  }

  const bindings = new Map();
  function loadBindings() {
    try {
      if (!fs.existsSync(bindingsPath)) return;
      const obj = JSON.parse(fs.readFileSync(bindingsPath, 'utf8'));
      if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === 'string' && v) bindings.set(k, v);
        }
      }
    } catch {}
  }
  function saveBindings() {
    const obj = Object.fromEntries(bindings.entries());
    const tmp = `${bindingsPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, bindingsPath);
  }
  loadBindings();

  const seenMessages = new Set();
  function markSeen(botName, msgId) {
    const k = `${botName}:${msgId}`;
    if (seenMessages.has(k)) return true;
    seenMessages.add(k);
    if (seenMessages.size > 1000) seenMessages.delete(seenMessages.values().next().value);
    return false;
  }

  function sendMuseChat(accountId, prompt, intent) {
    const dataDir = path.join(guardianDir, 'accounts', accountId, 'data');
    const accLogDir = path.join(guardianDir, 'accounts', accountId, 'log');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(accLogDir, { recursive: true });
    const env = {
      ...process.env,
      PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`,
      MUSE_PROXY: museProxy,
      MUSE_DATA_DIR: dataDir,
      MUSE_LOG_DIR: accLogDir,
      MUSE_GUARD_DATA: dataDir,
    };
    const payload = JSON.stringify({
      prompt,
      expect: intent.expect,
      waitMs: intent.waitMs,
      graceMs: intent.graceMs,
      mediaDir,
      maxMedia: 3,
      accountId,
    });
    return new Promise((resolve, reject) => {
      const child = spawn(nodeBin, [CHAT_WORKER_PATH], { cwd: repoDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`muse-chat timeout (${Math.round((intent.waitMs + 120000) / 1000)}s)`));
      }, intent.waitMs + 120000);
      child.stdout.on('data', (d) => { stdout += d.toString(); });
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error((stderr || stdout || `exit ${code}`).trim().slice(0, 260)));
          return;
        }
        const line = stdout.trim().split('\n').filter(Boolean).pop() || '';
        try { resolve(JSON.parse(line)); }
        catch { resolve({ ok: true, reply: null, media: [], mediaErrors: [], timedOut: true }); }
      });
      child.stdin.end(payload);
    });
  }

  function wakeAccountOnce(accountId) {
    return new Promise((resolve) => {
      const doormanPath = path.join(__dirname, 'doorman.mjs');
      const child = spawn(nodeBin, [doormanPath, '--wake-once', accountId], {
        cwd: __dirname,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve({ ok: false, output: 'wake timeout' });
      }, 30000);
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { out += d.toString(); });
      child.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, output: err.message }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, output: out.trim().slice(0, 200) }); });
    });
  }

  async function dispatchToAccount(acc, prompt, trigger) {
    const start = Date.now();
    const label = `${acc.aliases?.[0] || acc.id}(${acc.id})`;
    const intent = detectMediaIntent(prompt);
    let retriedAfterWake = false;
    try {
      let res;
      try {
        res = await sendMuseChat(acc.id, prompt, intent);
      } catch (firstErr) {
        if (/ws error|websocket|econnreset|econnrefused|closed|rpc timeout/i.test(String(firstErr?.message || ''))) {
          retriedAfterWake = true;
          logEvent('wx_chat_auto_wake_retry', { account: acc.id, trigger, firstError: firstErr.message });
          const wakeRes = await wakeAccountOnce(acc.id);
          logEvent('wx_chat_auto_wake_done', { account: acc.id, ok: wakeRes.ok, output: wakeRes.output });
          await new Promise((r) => setTimeout(r, 15000));
          res = await sendMuseChat(acc.id, prompt, intent);
        } else {
          throw firstErr;
        }
      }
      const sec = ((Date.now() - start) / 1000).toFixed(1);
      const media = Array.isArray(res.media) ? res.media : [];
      const mediaErrors = Array.isArray(res.mediaErrors) ? res.mediaErrors : [];
      logEvent('wx_chat_dispatched', {
        account: acc.id,
        trigger,
        expect: intent.expect,
        elapsedSec: sec,
        retriedAfterWake,
        hasReply: !!res.reply,
        replyPreview: res.reply ? String(res.reply).replace(/\s+/g, ' ').slice(0, 120) : null,
        mediaCount: media.length,
        mediaErrCount: mediaErrors.length,
        timedOut: !!res.timedOut,
        diag: res.diag || null,
      });
      return {
        acc,
        label,
        ok: true,
        reply: res.reply || null,
        media,
        mediaErrors,
        statusLine: (res.reply || media.length > 0)
          ? `- [OK] ${label}：已回复 (${sec}s${media.length ? `，附 ${media.length} 个媒体` : ''})`
          : `- [WAIT] ${label}：已下发，暂未拉到完整回复 (${sec}s)`,
      };
    } catch (err) {
      logEvent('wx_chat_error', { account: acc.id, trigger, retriedAfterWake, error: err.message });
      return { acc, label, ok: false, reply: null, media: [], mediaErrors: [], statusLine: `- [FAIL] ${label}：${err.message}` };
    }
  }

  function buildHelp(botName) {
    const accList = accounts.map((a) => `${a.aliases?.[0] || a.id}(${a.id})`).join('、');
    return [
      `微信独立门童「${botName}」（与飞书完全隔离）`,
      `可用 Muse 账号：${accList}`,
      '',
      '常用指令：',
      '- 我是谁：查看微信 ID 与当前微信绑定',
      '- 绑定 1号 / 绑定 account1：绑定默认对话账号',
      '- 解绑：取消默认绑定',
      '- 绑定列表：只显示微信通道绑定',
      '- 状态：只显示微信机器人状态',
      '- 2号 你好 / 1号 xxx：直达指定账号',
      '- 群发 xxx / 群发 1,3 xxx：并行群发',
    ].join('\n');
  }

  function buildStatus() {
    const lines = [`微信独立门童状态（共 ${bots.length} 个微信机器人，与飞书隔离）`];
    for (const b of bots) lines.push(`- ${formatBotLabel(b)} (${b.mode}${b.bindAccount ? ` -> ${b.bindAccount}` : ''})`);
    lines.push(`微信绑定人数：${bindings.size}`);
    lines.push(`可用 Muse 账号：${accounts.map((a) => `${a.aliases?.[0] || a.id}(${a.id})`).join('、')}`);
    return lines.join('\n');
  }

  function buildBindings() {
    if (bindings.size === 0) return '当前微信通道暂无绑定。\n发送「绑定 1号/2号/3号/4号」即可绑定。';
    const lines = ['微信通道绑定表：'];
    for (const [uid, accId] of bindings.entries()) {
      const acc = accounts.find((a) => a.id === accId);
      lines.push(`- ${uid} -> ${acc?.aliases?.[0] || accId}(${accId})`);
    }
    return lines.join('\n');
  }

  logEvent('wx_doorman_starting', {
    botCount: bots.length,
    botNames: bots.map((b) => b.name),
    accounts: accounts.map((a) => a.id),
    bindingsCount: bindings.size,
    bindingsPath,
  });

  for (const botCfg of bots) {
    const allowList = Array.isArray(botCfg.allowedUserIds) ? botCfg.allowedUserIds.filter(Boolean) : [];
    const mode = botCfg.mode === 'user' ? 'user' : 'admin';
    const botLabel = formatBotLabel(botCfg);

    let replyTextRef = null;
    let replyMediaRef = null;

    async function sendResult(messageId, result, showPrefix) {
      if (result.reply) {
        await replyTextRef(messageId, showPrefix ? `【${result.label}】回复：\n${result.reply}` : result.reply);
      }
      for (let i = 0; i < (result.media || []).length; i++) {
        const item = result.media[i];
        try {
          const info = await replyMediaRef(messageId, item, i);
          logEvent('wx_media_sent', { bot: botCfg.name, account: result.acc.id, type: item.type, ...info });
        } catch (err) {
          logEvent('wx_media_error', { bot: botCfg.name, account: result.acc.id, type: item.type, error: err.message });
          await replyTextRef(messageId, `${item.type === 'video' ? '视频' : '媒体'}已拉回宿主机（${item.filename}），但上传微信失败：${err.message}`);
        }
      }
      for (const e of (result.mediaErrors || [])) {
        await replyTextRef(messageId, `媒体拉取失败（${e.sandboxUri}）：${e.error}`);
      }
      if (!result.reply && (result.media || []).length === 0 && (result.mediaErrors || []).length === 0) {
        await replyTextRef(messageId, result.statusLine);
      }
    }

    async function handleDirect(messageId, acc, prompt, trigger) {
      const res = await dispatchToAccount(acc, prompt, trigger);
      await sendResult(messageId, res, mode !== 'user');
    }

    const runtime = createWeixinIlinkRuntime(
      { ...botCfg, mode, allowedOpenIds: allowList },
      {
        logDir,
        logEvent,
        expandHome,
        onMessage: async ({ senderId, messageId, rawText }) => {
          if (markSeen(botCfg.name, messageId)) return;
          if (allowList.length > 0 && !allowList.includes(senderId)) {
            logEvent('wx_sender_denied', { bot: botCfg.name, senderId });
            return;
          }
          const text = normalizeCmdText(rawText);
          logEvent('wx_cmd_received', { bot: botCfg.name, mode, senderId, messageId, text: rawText });

          if (mode === 'user') {
            const boundAcc = resolveSingleAccount(accounts, botCfg.bindAccount);
            if (!boundAcc) {
              await replyTextRef(messageId, `微信机器人「${botCfg.name}」尚未绑定 Muse 账号。`);
              return;
            }
            if (/^(?:我是谁|whoami)$/i.test(text)) {
              await replyTextRef(messageId, buildWhoamiReply(botLabel, senderId, boundAcc));
              return;
            }
            await handleDirect(messageId, boundAcc, rawText, 'wx_user_direct');
            return;
          }

          if (/^(?:我是谁|whoami)$/i.test(text)) {
            const curId = bindings.get(senderId) || null;
            const curAcc = curId ? accounts.find((a) => a.id === curId) : null;
            await replyTextRef(messageId, buildWhoamiReply(botLabel, senderId, curAcc));
            return;
          }
          if (/^(?:绑定列表|绑定查询|bindings)$/i.test(text)) {
            await replyTextRef(messageId, buildBindings());
            return;
          }
          const bindMatch = text.match(/^(?:绑定|bind)\s*([^\s]+)$/i);
          if (bindMatch) {
            const acc = resolveSingleAccount(accounts, bindMatch[1]);
            if (!acc) {
              await replyTextRef(messageId, `未找到账号「${bindMatch[1]}」。发送「帮助」查看可用账号。`);
              return;
            }
            bindings.set(senderId, acc.id);
            saveBindings();
            await replyTextRef(messageId, `微信通道已绑定：${botLabel} -> ${acc.aliases?.[0] || acc.id}(${acc.id})。\n现在直接发消息即可转给该账号。`);
            return;
          }
          if (/^(?:解绑|unbind)$/i.test(text)) {
            if (bindings.delete(senderId)) {
              saveBindings();
              await replyTextRef(messageId, '已解除微信通道绑定。');
            } else {
              await replyTextRef(messageId, '当前微信通道未绑定任何账号。');
            }
            return;
          }
          if (/^(?:状态|status)$/i.test(text)) {
            await replyTextRef(messageId, buildStatus());
            return;
          }
          if (/^(?:列表|帮助|help|list|\?|？)$/i.test(text)) {
            await replyTextRef(messageId, buildHelp(botLabel));
            return;
          }
          const bc = parseBroadcastCommand(rawText);
          if (bc) {
            const targets = resolveMultiAccounts(accounts, bc.target);
            if (!bc.prompt || targets.length === 0) {
              await replyTextRef(messageId, '用法：群发 <内容> 或 群发 1,3 <内容>');
              return;
            }
            await replyTextRef(messageId, `微信通道正在并行群发给 ${targets.length} 个 Muse（${targets.map((a) => a.aliases?.[0] || a.id).join('、')}）...`);
            const results = await Promise.all(targets.map((a) => dispatchToAccount(a, bc.prompt, 'wx_broadcast')));
            await replyTextRef(messageId, `微信群发汇总：\n${results.map((r) => r.statusLine).join('\n')}`);
            for (const r of results) await sendResult(messageId, r, true);
            return;
          }
          const direct = parseDirectAccountCommand(rawText, accounts);
          if (direct) {
            await handleDirect(messageId, direct.acc, direct.prompt, 'wx_direct');
            return;
          }
          if (bindings.has(senderId)) {
            const boundAcc = resolveSingleAccount(accounts, bindings.get(senderId));
            if (boundAcc) {
              await handleDirect(messageId, boundAcc, rawText, 'wx_bound');
              return;
            }
          }
          await replyTextRef(messageId, `收到「${text}」，请先发送「绑定 1号/2号」或加前缀（如「1号 你好」）。\n\n${buildHelp(botLabel)}`);
        },
      }
    );
    replyTextRef = runtime.replyText;
    replyMediaRef = runtime.replyMedia;
  }
}
