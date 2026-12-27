#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as lark from '@larksuiteoapi/node-sdk';
import { fetch as undiciFetch, ProxyAgent } from 'undici';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHAT_WORKER_PATH = path.join(__dirname, 'muse-chat.cjs');
const FEISHU_OPEN_API = 'https://open.feishu.cn';

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseArgs(argv) {
  const args = { config: path.join(__dirname, 'config.json'), wakeOnce: null, status: false, sendVideoMsgId: null, sendVideoPath: null };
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
    } else if (a === '--send-video' && argv[i + 1] && argv[i + 2]) {
      args.sendVideoMsgId = argv[++i];
      args.sendVideoPath = argv[++i];
    } else if (a === '--status') {
      args.status = true;
    }
  }
  return args;
}

function resolveBin(name) {
  const candidates = [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, `/usr/bin/${name}`];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return name;
}

function makeUuidFromSeed(seed) {
  const hash = crypto.createHash('sha256').update(String(seed)).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// 飞书 Go 服务端 multipart 解析器对 undici 全局 FormData 偶发返回 234001，统一构造带明确 Content-Length 的原始 multipart
function buildMultipartBody(fields, fileField) {
  const boundary = `----DoormanBoundary${crypto.randomBytes(12).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === undefined || v === null) continue;
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v)}\r\n`,
      'utf8'
    ));
  }
  const safeName = String(fileField.filename || 'file.bin').replace(/[\r\n"]/g, '_');
  chunks.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name}"; filename="${safeName}"\r\nContent-Type: ${fileField.contentType || 'application/octet-stream'}\r\n\r\n`,
    'utf8'
  ));
  chunks.push(fileField.buffer);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  const body = Buffer.concat(chunks);
  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
    contentLength: String(body.length),
  };
}

async function probeVideoDurationMs(videoPath) {
  const ffprobe = resolveBin('ffprobe');
  try {
    const { stdout } = await execFileAsync(
      ffprobe,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', videoPath],
      { timeout: 15000 }
    );
    const sec = Number.parseFloat(String(stdout || '').trim());
    if (Number.isFinite(sec) && sec > 0) return Math.max(100, Math.round(sec * 1000));
  } catch (err) {
    logEvent('ffprobe_error', { videoPath, error: err.message });
  }
  return null;
}

async function extractVideoCover(videoPath, durationMs) {
  const ffmpeg = resolveBin('ffmpeg');
  const coverPath = path.join(path.dirname(videoPath), `.cover_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.jpg`);
  const seekSec = durationMs && durationMs < 600 ? '0' : '0.5';
  const attempts = seekSec === '0' ? ['0'] : ['0.5', '0'];
  for (const ss of attempts) {
    try {
      await execFileAsync(
        ffmpeg,
        ['-y', '-ss', ss, '-i', videoPath, '-frames:v', '1', '-q:v', '4', coverPath],
        { timeout: 20000 }
      );
      if (fs.existsSync(coverPath) && fs.statSync(coverPath).size > 0) {
        return coverPath;
      }
    } catch {
      // try next seek position
    }
  }
  try { if (fs.existsSync(coverPath)) fs.unlinkSync(coverPath); } catch {}
  return null;
}

// ── 指令清洗与多账号路由解析 ──
function normalizeCmdText(raw) {
  let s = String(raw || '').replace(/@_user_\d+/g, '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u3000/g, ' ').trim();
  s = s.replace(/^[/／!！]+/, '').trim();
  s = s.replace(/[。！!？?，,、；;：:]+$/, '').trim();
  return s;
}

function stripRawMentions(raw) {
  let s = String(raw || '').replace(/@_user_\d+/g, '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u3000/g, ' ').trim();
  return s.replace(/^[/／!！]+/, '').trim();
}

function detectMediaIntent(prompt) {
  const s = String(prompt || '');
  if (/视频|动画|短视频|短片|动起来|video|mp4|veo|镜头|分镜/i.test(s)) {
    return { expect: 'video', waitMs: 240000, graceMs: 90000, label: '视频' };
  }
  if (/生图|画一|画个|画张|生成图|配图|海报|插画|封面|照片|image|photo|picture|\.png|\.jpg/i.test(s)) {
    return { expect: 'image', waitMs: 120000, graceMs: 25000, label: '图片' };
  }
  return { expect: null, waitMs: 90000, graceMs: 4000, label: '对话' };
}

function parseBroadcastCommand(rawText) {
  const s = stripRawMentions(rawText);
  const head = s.match(/^(?:群发|广播|派发|全体|broadcast)(?:[:：\s]+|(?=(?:全部|all|所有|\d+号?)))([\s\S]+)$/i);
  if (!head) return null;
  const rest = head[1].trim();
  if (!rest) return { target: '全部', prompt: '' };
  const targetRe = /^(全部|all|所有|(?:\d+\s*号?\s*(?:[-~～到]\s*\d+\s*号?)?)(?:\s*[,，、]\s*\d+\s*号?\s*(?:[-~～到]\s*\d+\s*号?)?)*)(?:[:：\s]+|\r?\n)([\s\S]+)$/i;
  const tm = rest.match(targetRe);
  if (tm) return { target: tm[1].trim(), prompt: tm[2].trim() };
  return { target: '全部', prompt: rest };
}

function resolveSingleAccount(allAccounts, token) {
  const all = Array.isArray(allAccounts) ? allAccounts : [];
  const q = String(token || '').trim().toLowerCase();
  if (!q) return null;
  return all.find((acc) => {
    if (String(acc.id || '').toLowerCase() === q) return true;
    return (acc.aliases || []).some((al) => {
      const s = String(al).toLowerCase();
      return s === q || s === `${q}号`;
    });
  }) || null;
}

function parseDirectAccountCommand(rawText, allAccounts) {
  const s = stripRawMentions(rawText);
  if (!s) return null;
  // 形式 1：发 1号 xxx / 发1号 xxx / 给 1号 xxx / 问 1号 xxx
  const pref = s.match(/^(?:发|给|问|找|send|ask)\s*([^\s:：，,]+)(?:[:：\s]+|\r?\n)([\s\S]+)$/i);
  if (pref) {
    const acc = resolveSingleAccount(allAccounts, pref[1]);
    if (acc && pref[2].trim()) return { acc, prompt: pref[2].trim() };
  }
  // 形式 2：1号 xxx / account1 xxx / 1号：xxx（直接开头点名账号）
  const direct = s.match(/^([A-Za-z0-9_\u4e00-\u9fa5]+?)(?:[:：\s]+|\r?\n)([\s\S]+)$/);
  if (direct) {
    const token = direct[1].trim();
    // 排除纯数字单独发消息（避免和日常数字冲突），允许 1号 / 2号 / account1 / account2
    if (!/^\d+$/.test(token)) {
      const acc = resolveSingleAccount(allAccounts, token);
      if (acc && direct[2].trim()) return { acc, prompt: direct[2].trim() };
    }
  }
  return null;
}

function resolveMultiAccounts(allAccounts, targetSpec) {
  const all = Array.isArray(allAccounts) ? allAccounts : [];
  const spec = String(targetSpec || '').trim();
  if (!spec || /^(全部|all|所有)$/i.test(spec)) return all;
  const picked = [];
  const seen = new Set();
  const addAcc = (a) => {
    if (a && !seen.has(a.id)) {
      seen.add(a.id);
      picked.push(a);
    }
  };
  for (const token of spec.split(/[,，、\s]+/).map((x) => x.trim()).filter(Boolean)) {
    const rangeM = token.match(/^(\d+)\s*号?\s*[-~～到]\s*(\d+)\s*号?$/);
    if (rangeM) {
      let a = Number(rangeM[1]);
      let b = Number(rangeM[2]);
      if (a > b) [a, b] = [b, a];
      for (let i = a; i <= b; i++) {
        const hit = all.find((acc) => (acc.aliases || []).some((al) => String(al).toLowerCase() === `${i}号` || String(al) === String(i))) || all[i - 1];
        if (hit) addAcc(hit);
      }
      continue;
    }
    const hit = resolveSingleAccount(all, token);
    if (hit) addAcc(hit);
  }
  return picked;
}

function buildBotConfigs(cfg) {
  const list = [];
  if (Array.isArray(cfg.bots) && cfg.bots.length > 0) {
    for (let i = 0; i < cfg.bots.length; i++) {
      const b = cfg.bots[i];
      if (!b || !b.appId || !b.appSecret) continue;
      list.push({
        name: b.name || `bot_${i + 1}`,
        appId: b.appId,
        appSecret: b.appSecret,
        mode: b.mode === 'user' ? 'user' : 'admin',
        bindAccount: b.bindAccount || null,
        allowedOpenIds: Array.isArray(b.allowedOpenIds) ? b.allowedOpenIds.filter(Boolean) : [],
      });
    }
  }
  if (list.length === 0 && cfg.feishu && cfg.feishu.appId && cfg.feishu.appSecret) {
    list.push({
      name: cfg.feishu.name || 'main',
      appId: cfg.feishu.appId,
      appSecret: cfg.feishu.appSecret,
      mode: cfg.feishu.mode === 'user' ? 'user' : 'admin',
      bindAccount: cfg.feishu.bindAccount || null,
      allowedOpenIds: Array.isArray(cfg.feishu.allowedOpenIds) ? cfg.feishu.allowedOpenIds.filter(Boolean) : [],
    });
  }
  return list;
}

if (process.argv.includes('--self-test')) {
  const accs = [
    { id: 'account1', aliases: ['1号', '1'] },
    { id: 'account2', aliases: ['2号', '2'] },
    { id: 'account3', aliases: ['3号', '3'] },
    { id: 'account4', aliases: ['4号', '4'] },
  ];
  const tests = [
    parseBroadcastCommand('群发 帮我查版本')?.target === '全部' && parseBroadcastCommand('群发 帮我查版本')?.prompt === '帮我查版本',
    parseBroadcastCommand('群发全部 帮我查版本')?.target === '全部',
    parseBroadcastCommand('群发 1,3 帮我查版本')?.target === '1,3',
    parseBroadcastCommand('群发 1-3\n第一行\n第二行')?.prompt === '第一行\n第二行',
    resolveMultiAccounts(accs, '1,3').map((a) => a.id).join(',') === 'account1,account3',
    resolveMultiAccounts(accs, '2-4').map((a) => a.id).join(',') === 'account2,account3,account4',
    normalizeCmdText('/唤醒1号。') === '唤醒1号',
    parseDirectAccountCommand('1号 给我做个3秒视频', accs)?.acc.id === 'account1',
    parseDirectAccountCommand('发 2号 你好', accs)?.acc.id === 'account2',
    parseDirectAccountCommand('account3: 查状态', accs)?.acc.id === 'account3',
    parseDirectAccountCommand('123 你好', accs) === null,
    detectMediaIntent('给我制作个3秒视频小猫跑步').expect === 'video',
    detectMediaIntent('帮我画一张海报').expect === 'image',
    detectMediaIntent('今天天气怎么样').expect === null,
    buildBotConfigs({ bots: [{ name: 'b2', appId: 'cli_2', appSecret: 's2', bindAccount: 'account2', mode: 'user' }] }).length === 1,
    buildBotConfigs({ feishu: { appId: 'cli_1', appSecret: 's1' } })[0].mode === 'admin',
    makeUuidFromSeed('doorman:txt:om_1:0') !== makeUuidFromSeed('doorman:att:om_1:0'),
    makeUuidFromSeed('doorman:att:om_1:0') === makeUuidFromSeed('doorman:att:om_1:0'),
  ];
  const bad = tests.filter((x) => !x).length;
  console.log(bad === 0 ? `[doorman self-test] ALL PASSED (${tests.length}/${tests.length})` : `[doorman self-test] FAILED (${bad})`);
  process.exit(bad === 0 ? 0 : 1);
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
const museProxy = config.museProxy || '';
const periodicWakeMinutes = Number(config.periodicWakeMinutes ?? 30);
const logDir = expandHome(config.logDir || path.join(__dirname, 'logs'));
const mediaDir = path.join(logDir, 'media');
const ndjsonLogPath = path.join(logDir, 'doorman.ndjson');
const stateFilePath = path.join(logDir, 'doorman-state.json');
const bindingsFilePath = path.join(logDir, 'doorman-bindings.json');
fs.mkdirSync(logDir, { recursive: true });
fs.mkdirSync(mediaDir, { recursive: true });

const proxyAgent = museProxy ? new ProxyAgent(museProxy) : undefined;
const lastWakeState = new Map();
const accountWakeInflight = new Map();
const failStreaks = new Map();
const lastAlertAt = new Map();
const senderBindings = new Map();
const ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const HEARTBEAT_STALE_MS = 90 * 1000;
const MEDIA_TTL_MS = 24 * 60 * 60 * 1000;
let nextPeriodicAt = null;

function loadState() {
  try {
    if (!fs.existsSync(stateFilePath)) return;
    const raw = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
    if (raw && raw.lastWake) {
      for (const [k, v] of Object.entries(raw.lastWake)) lastWakeState.set(k, v);
    }
    if (raw && raw.failStreaks) {
      for (const [k, v] of Object.entries(raw.failStreaks)) failStreaks.set(k, Number(v) || 0);
    }
    if (raw && raw.lastAlertAt) {
      for (const [k, v] of Object.entries(raw.lastAlertAt)) lastAlertAt.set(k, Number(v) || 0);
    }
  } catch {
    // ignore corrupt state
  }
}

function saveState() {
  try {
    const payload = {
      updatedAt: new Date().toISOString(),
      lastWake: Object.fromEntries(lastWakeState.entries()),
      failStreaks: Object.fromEntries(failStreaks.entries()),
      lastAlertAt: Object.fromEntries(lastAlertAt.entries()),
    };
    const tmp = `${stateFilePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, stateFilePath);
  } catch (err) {
    console.error('[doorman] state write failed:', err.message);
  }
}

function loadBindings() {
  // 先加载 config.json 静态绑定，再用动态 bindings 文件覆盖
  if (config.senderBindings && typeof config.senderBindings === 'object') {
    for (const [openId, accId] of Object.entries(config.senderBindings)) {
      if (openId && accId) senderBindings.set(String(openId), String(accId));
    }
  }
  try {
    if (!fs.existsSync(bindingsFilePath)) return;
    const raw = JSON.parse(fs.readFileSync(bindingsFilePath, 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const [openId, accId] of Object.entries(raw)) {
        if (openId && accId) senderBindings.set(String(openId), String(accId));
      }
    }
  } catch {
    // ignore corrupt bindings
  }
}

function saveBindings() {
  try {
    const obj = Object.fromEntries(senderBindings.entries());
    const tmp = `${bindingsFilePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, bindingsFilePath);
  } catch (err) {
    console.error('[doorman] bindings write failed:', err.message);
  }
}

function pruneOldMedia() {
  try {
    if (!fs.existsSync(mediaDir)) return;
    const cutoff = Date.now() - MEDIA_TTL_MS;
    for (const name of fs.readdirSync(mediaDir)) {
      const fp = path.join(mediaDir, name);
      try {
        const st = fs.statSync(fp);
        if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(fp);
      } catch {
        // ignore single file failure
      }
    }
  } catch {
    // ignore prune error
  }
}

function recordWakeResult(accountId, result) {
  lastWakeState.set(accountId, result);
  if (result.ok) {
    failStreaks.set(accountId, 0);
  } else {
    const streak = (failStreaks.get(accountId) || 0) + 1;
    failStreaks.set(accountId, streak);
    if (streak >= 3 || result.blocked) {
      const now = Date.now();
      const prev = lastAlertAt.get(accountId) || 0;
      if (now - prev >= ALERT_COOLDOWN_MS) {
        lastAlertAt.set(accountId, now);
        logEvent('health_alert', {
          account: accountId,
          label: result.label,
          streak,
          blocked: !!result.blocked,
          error: result.error || result.body || 'wake_failed',
        });
      }
    }
  }
  saveState();
}

loadState();
loadBindings();
pruneOldMedia();
setInterval(pruneOldMedia, 6 * 60 * 60 * 1000).unref();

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
    loginBlockedPath: path.join(base, 'data', 'LOGIN_BLOCKED'),
    daemonLogPath: path.join(base, 'log', 'daemon-log.ndjson'),
  };
}

function readLoginBlocked(loginBlockedPath) {
  if (!loginBlockedPath || !fs.existsSync(loginBlockedPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(loginBlockedPath, 'utf8'));
  } catch {
    return { reason: 'LOGIN_BLOCKED' };
  }
}

function readTailLines(filePath, maxBytes = 16384) {
  if (!fs.existsSync(filePath)) return [];
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (st.size <= 0) return [];
    const readSize = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(readSize);
    fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buf, 0, readSize, st.size - readSize);
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    return st.size > readSize ? lines.slice(1) : lines;
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readDaemonHealth(paths) {
  const blocked = readLoginBlocked(paths.loginBlockedPath);
  if (blocked) {
    return { state: 'blocked', reason: blocked.reason || 'LOGIN_BLOCKED', at: blocked.at || null };
  }
  const lines = readTailLines(paths.daemonLogPath, 16384);
  if (lines.length === 0) return { state: 'unknown', ageSec: null, lastEvent: null };
  let lastHeartbeatTs = 0;
  let lastEvent = null;
  let recentErrors = 0;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
    try {
      const obj = JSON.parse(lines[i]);
      if (!lastEvent && obj && obj.event) lastEvent = obj.event;
      if (!lastHeartbeatTs && (obj.event === 'heartbeat' || obj.event === 'reconnected' || obj.event === 'session_touch_ok')) {
        lastHeartbeatTs = Number(obj.ts) || 0;
      }
      if (obj.event && /error|timeout/i.test(obj.event)) recentErrors++;
    } catch {
      // ignore malformed line
    }
  }
  if (!lastHeartbeatTs) return { state: 'stale', ageSec: null, lastEvent };
  const ageMs = Date.now() - lastHeartbeatTs;
  const ageSec = Math.max(0, Math.round(ageMs / 1000));
  if (ageMs <= HEARTBEAT_STALE_MS && recentErrors < 3) {
    return { state: 'ok', ageSec, lastEvent };
  }
  return { state: 'stale', ageSec, lastEvent, recentErrors };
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
    PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`,
    MUSE_PROXY: museProxy,
    MUSE_DATA_DIR: paths.dataDir,
    MUSE_LOG_DIR: paths.logDir,
    MUSE_GUARD_DATA: paths.dataDir,
  };
  const { stdout, stderr } = await execFileAsync(
    nodeBin,
    ['muse-daemon.cjs', '--once', '--always'],
    { cwd: repoDir, env, timeout: 60000, maxBuffer: 2 * 1024 * 1024 }
  );
  return { stdout: (stdout || '').trim(), stderr: (stderr || '').trim() };
}

async function postWake(hatchSess, vmId) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await undiciFetch('https://muse.ai/api/hatch/vm/wake', {
        method: 'POST',
        dispatcher: proxyAgent,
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
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
        },
        body: JSON.stringify({ vm_id: vmId }),
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // non-JSON response
      }
      return { ok: res.ok, status: res.status, json, text: text.slice(0, 300) };
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      throw lastErr;
    } finally {
      clearTimeout(timer);
    }
  }
}

async function wakeAccount(acc, trigger = 'manual') {
  if (accountWakeInflight.has(acc.id)) {
    logEvent('wake_dedup_joined', { account: acc.id, trigger });
    return await accountWakeInflight.get(acc.id);
  }
  const job = (async () => {
    const start = Date.now();
    const paths = accountPaths(acc.id);
    const blocked = readLoginBlocked(paths.loginBlockedPath);
    if (blocked) {
      const result = {
        account: acc.id,
        label: acc.aliases?.[0] || acc.id,
        ok: false,
        blocked: true,
        status: 0,
        error: `已熔断 LOGIN_BLOCKED (${blocked.reason || 'unknown'})，请人工处理或清除熔断锁后重登`,
        relogged: false,
        elapsedMs: Date.now() - start,
        at: new Date().toISOString(),
        trigger,
      };
      recordWakeResult(acc.id, result);
      logEvent('wake_skipped_blocked', result);
      return result;
    }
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
        recordWakeResult(acc.id, result);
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
      recordWakeResult(acc.id, result);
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
      recordWakeResult(acc.id, result);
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
      recordWakeResult(acc.id, result);
      logEvent('wake_exception', result);
      return result;
    }
  })();
  accountWakeInflight.set(acc.id, job);
  try {
    return await job;
  } finally {
    accountWakeInflight.delete(acc.id);
  }
}

function findAccounts(target) {
  return resolveMultiAccounts(config.accounts || [], target);
}

function formatWakeSummary(results) {
  return results
    .map((r) => {
      const tag = `${r.label}(${r.account})`;
      if (r.ok) {
        const apiStatus = r.body?.status || 'ok';
        const reloginNote = r.relogged ? '，已自动续登' : '';
        return `[OK] ${tag}：敲门成功 (HTTP ${r.status} / ${apiStatus}，${r.elapsedMs}ms${reloginNote})，约 15~25 秒内恢复`;
      }
      return `[FAIL] ${tag}：敲门失败 (${r.status ? `HTTP ${r.status}` : '网络/本地错误'}，${r.error || JSON.stringify(r.body)})`;
    })
    .join('\n');
}

function buildStatusText() {
  const all = config.accounts || [];
  const nextText = nextPeriodicAt
    ? new Date(nextPeriodicAt).toLocaleString('zh-CN', { hour12: false })
    : '未启动';
  const lines = [`门童状态（保醒周期：每 ${periodicWakeMinutes} 分钟）`, `下次定时敲门：${nextText}`, ''];
  for (const acc of all) {
    const paths = accountPaths(acc.id);
    const hasSess = !!readHatchSess(paths.cookiesPath);
    const health = readDaemonHealth(paths);
    const lastWake = lastWakeState.get(acc.id);
    const streak = failStreaks.get(acc.id) || 0;
    const title = (acc.aliases && acc.aliases.length > 0) ? acc.aliases.join('/') : acc.id;
    let healthLabel = '未知';
    if (health.state === 'ok') healthLabel = `在线 (${health.ageSec}s前心跳)`;
    else if (health.state === 'blocked') healthLabel = `熔断 (${health.reason})`;
    else if (health.state === 'stale') {
      const age = health.ageSec !== null ? `${health.ageSec}s前` : '无心跳';
      healthLabel = `异常/失联 (${age}${health.lastEvent ? `, ${health.lastEvent}` : ''})`;
    }
    lines.push(`${title} | 守护：${healthLabel} | 会话：${hasSess ? '有效' : '缺失'} | 定时敲门：${acc.autoWake === false ? '关闭' : '开启'}`);
    if (lastWake) {
      const t = new Date(lastWake.at).toLocaleTimeString('zh-CN', { hour12: false });
      const failNote = !lastWake.ok && streak > 1 ? `，连败${streak}次` : '';
      lines.push(`最近敲门：${lastWake.ok ? '成功' : (lastWake.blocked ? '已熔断跳过' : '失败')} (${t}${failNote})`);
    } else {
      lines.push('最近敲门：未触发');
    }
  }
  lines.push('');
  lines.push(`已绑定飞书用户：${senderBindings.size} 人 | 已启用机器人：${buildBotConfigs(config).length} 个`);
  return lines.join('\n');
}

function buildBindingsText() {
  if (senderBindings.size === 0) {
    return '当前还没有飞书用户绑定。\n发「绑定 1号」即可把你的飞书号绑定到 1 号 Muse，之后直接发文字/视频指令无需前缀。';
  }
  const all = config.accounts || [];
  const lines = ['飞书用户 <-> Muse 绑定表：'];
  for (const [openId, accId] of senderBindings.entries()) {
    const acc = all.find((a) => a.id === accId);
    const label = acc?.aliases?.[0] || accId;
    lines.push(`- ${openId} -> ${label}(${accId})`);
  }
  return lines.join('\n');
}

async function sendMusePromptAndWaitReply(accountId, prompt, intent = null) {
  const picked = intent || detectMediaIntent(prompt);
  const paths = accountPaths(accountId);
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.logDir, { recursive: true });
  const env = {
    ...process.env,
    PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`,
    MUSE_PROXY: museProxy,
    MUSE_DATA_DIR: paths.dataDir,
    MUSE_LOG_DIR: paths.logDir,
    MUSE_GUARD_DATA: paths.dataDir,
  };
  const payload = JSON.stringify({
    prompt,
    expect: picked.expect,
    waitMs: picked.waitMs,
    graceMs: picked.graceMs,
    mediaDir,
    maxMedia: 3,
    accountId,
  });

  return await new Promise((resolve, reject) => {
    const child = spawn(nodeBin, [CHAT_WORKER_PATH], {
      cwd: repoDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const hardTimeoutMs = picked.waitMs + 120000;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`muse-chat timeout (${Math.round(hardTimeoutMs / 1000)}s)`));
    }, hardTimeoutMs);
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
      try {
        resolve(JSON.parse(line));
      } catch {
        resolve({ ok: true, reply: null, media: [], mediaErrors: [], timedOut: true });
      }
    });
    child.stdin.write(payload);
    child.stdin.end();
  });
}

async function dispatchPromptToAccount(acc, prompt, trigger = 'direct') {
  const start = Date.now();
  const label = `${acc.aliases?.[0] || acc.id}(${acc.id})`;
  const intent = detectMediaIntent(prompt);
  try {
    const w = await wakeAccount(acc, `${trigger}_prewake`);
    if (!w.ok) {
      return {
        acc,
        label,
        ok: false,
        reply: null,
        media: [],
        mediaErrors: [],
        statusLine: `- [FAIL] ${label}：唤醒失败 (${w.error || `HTTP ${w.status}`})`,
      };
    }
    const res = await sendMusePromptAndWaitReply(acc.id, prompt, intent);
    const sec = ((Date.now() - start) / 1000).toFixed(1);
    const mediaList = Array.isArray(res.media) ? res.media : [];
    const mediaErrors = Array.isArray(res.mediaErrors) ? res.mediaErrors : [];
    logEvent('chat_dispatched', {
      account: acc.id,
      trigger,
      expect: intent.expect,
      elapsedSec: sec,
      hasReply: !!res.reply,
      replyPreview: res.reply ? String(res.reply).replace(/\s+/g, ' ').slice(0, 120) : null,
      mediaCount: mediaList.length,
      mediaErrCount: mediaErrors.length,
      timedOut: !!res.timedOut,
      via: res.via || 'hatch-web',
      diag: res.diag || null,
    });
    if (res.reply || mediaList.length > 0) {
      const mNote = mediaList.length > 0 ? `，附 ${mediaList.length} 个媒体` : '';
      return {
        acc,
        label,
        ok: true,
        reply: res.reply || null,
        media: mediaList,
        mediaErrors,
        timedOut: false,
        statusLine: `- [OK] ${label}：已回复 (${sec}s${mNote})`,
      };
    }
    return {
      acc,
      label,
      ok: true,
      reply: null,
      media: [],
      mediaErrors,
      timedOut: true,
      statusLine: `- [WAIT] ${label}：已下发，暂未拉到完整回复 (${sec}s，可能仍在生成)`,
    };
  } catch (err) {
    logEvent('chat_dispatch_error', { account: acc.id, trigger, error: err.message });
    return {
      acc,
      label,
      ok: false,
      reply: null,
      media: [],
      mediaErrors: [],
      statusLine: `- [FAIL] ${label}：下发失败 (${err.message})`,
    };
  }
}

async function broadcastPromptToAccounts(accounts, prompt) {
  const tasks = accounts.map(async (acc, idx) => {
    if (idx > 0) await new Promise((r) => setTimeout(r, idx * 400));
    return await dispatchPromptToAccount(acc, prompt, 'broadcast');
  });
  return await Promise.all(tasks);
}

function buildHelpText() {
  const accList = (config.accounts || [])
    .map((a) => `- ${a.aliases?.[0] || a.id}（id: ${a.id}，别名: ${(a.aliases || []).join(' / ')}）`)
    .join('\n');
  return [
    'Muse 飞书门童指令说明（全部走 hatch-web 前台通道，支持直出视频/图片）：',
    '- 1号 <内容> / 发 1号 <内容> — 直接跟指定 Muse 对话或生成视频（例：1号 给我做个3秒小猫视频）',
    '- 绑定 1号 — 把你的飞书号绑定到对应 Muse，之后直接发话不用带前缀（解绑 / 绑定列表 / 我是谁）',
    '- 群发 <目标> <指令> — 并行下发给多个/全部 Muse（例：群发 1,3 查版本 / 群发 1-4 生成视频）',
    '- 唤醒 / 敲门 / 唤醒1号 — 立即纯 HTTP 唤醒 Muse 沙箱',
    '- 状态 — 查看所有账号守护、会话、绑定与定时敲门状态',
    '- 放行1号 — 手动触发一次外联审批放行',
    '- 列表 / 帮助 — 查看账号列表与指令',
    '',
    `定时保醒：每 ${periodicWakeMinutes} 分钟自动纯 HTTP 敲门一次`,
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

// CLI modes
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

const botConfigs = buildBotConfigs(config);
if (botConfigs.length === 0 || botConfigs.some((b) => b.appId.includes('YOUR_APP_ID'))) {
  console.error('[doorman] Missing valid feishu/bots credentials in config.json');
  process.exit(1);
}

const seenMessages = new Set();
function markSeen(botName, msgId) {
  if (!msgId) return false;
  const k = `${botName}:${msgId}`;
  if (seenMessages.has(k)) return true;
  seenMessages.add(k);
  if (seenMessages.size > 1000) {
    const first = seenMessages.values().next().value;
    seenMessages.delete(first);
  }
  return false;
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

function createBotRuntime(botCfg) {
  const larkClient = new lark.Client({
    appId: botCfg.appId,
    appSecret: botCfg.appSecret,
    appType: lark.AppType.SelfBuild,
    domain: lark.Domain.Feishu,
  });

  let cachedToken = null;
  let tokenExpiresAt = 0;

  // 飞书附件上传直连 open.feishu.cn（不走 museProxy）
  async function getTenantToken() {
    if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;
    const res = await undiciFetch(`${FEISHU_OPEN_API}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: botCfg.appId, app_secret: botCfg.appSecret }),
    });
    const json = await res.json();
    if (json.code !== 0 || !json.tenant_access_token) {
      throw new Error(`tenant_access_token failed: code=${json.code} msg=${json.msg || ''}`);
    }
    cachedToken = json.tenant_access_token;
    tokenExpiresAt = Date.now() + Math.max(60, (Number(json.expire) || 7200) - 300) * 1000;
    return cachedToken;
  }

  const textReplySeq = new Map();
  function nextTextUuid(messageId) {
    const seq = textReplySeq.get(messageId) || 0;
    textReplySeq.set(messageId, seq + 1);
    if (textReplySeq.size > 500) {
      const first = textReplySeq.keys().next().value;
      textReplySeq.delete(first);
    }
    // 文字用 doorman:txt: 命名空间，与附件 doorman:att: 永不相撞
    return makeUuidFromSeed(`doorman:txt:${botCfg.name}:${messageId}:${seq}`);
  }

  async function replyText(messageId, text) {
    try {
      const rep = await larkClient.im.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: 'text',
          content: JSON.stringify({ text }),
          uuid: nextTextUuid(messageId),
        },
      });
      logEvent('feishu_reply_sent', {
        bot: botCfg.name,
        messageId,
        sentMessageId: rep?.data?.message_id || null,
        textLen: String(text || '').length,
        textPreview: String(text || '').replace(/\s+/g, ' ').slice(0, 120),
      });
    } catch (err) {
      logEvent('feishu_reply_error', { bot: botCfg.name, messageId, error: err.message });
    }
  }

  async function uploadImageKey(filePath, mime = 'image/jpeg') {
    const token = await getTenantToken();
    const buf = fs.readFileSync(filePath);
    const fname = path.basename(filePath);
    const mp = buildMultipartBody(
      { image_type: 'message' },
      { name: 'image', filename: fname, contentType: mime || 'application/octet-stream', buffer: buf }
    );
    const upRes = await undiciFetch(`${FEISHU_OPEN_API}/open-apis/im/v1/images`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': mp.contentType,
        'Content-Length': mp.contentLength,
      },
      body: mp.body,
    });
    const upJson = await upRes.json();
    const imageKey = upJson?.data?.image_key;
    if (upJson.code !== 0 || !imageKey) {
      throw new Error(`image upload failed: code=${upJson.code} msg=${upJson.msg || ''} detail=${JSON.stringify(upJson.error || {}).slice(0, 200)}`);
    }
    return imageKey;
  }

  async function verifySentMessage(sentMessageId) {
    if (!sentMessageId) return null;
    try {
      const token = await getTenantToken();
      const res = await undiciFetch(`${FEISHU_OPEN_API}/open-apis/im/v1/messages/${encodeURIComponent(sentMessageId)}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json();
      const item = json?.data?.items?.[0] || null;
      return item ? { exists: true, msgType: item.msg_type, messageId: item.message_id } : { exists: false, code: json.code, msg: json.msg };
    } catch (err) {
      return { exists: false, error: err.message };
    }
  }

  async function replyMedia(messageId, item, attIdx = 0) {
    if (!item || !item.path || !fs.existsSync(item.path)) {
      throw new Error(`media missing: ${item?.path || ''}`);
    }
    const token = await getTenantToken();
    const fname = path.basename(item.path);
    // 附件用 doorman:att: 命名空间 + 序号，严禁与文字 uuid 相撞（防止飞书静默丢弃）
    const attUuid = makeUuidFromSeed(`doorman:att:${botCfg.name}:${messageId}:${attIdx}:${fname}`);

    if (item.type === 'image') {
      const imageKey = await uploadImageKey(item.path, item.mime || 'image/png');
      const rep = await larkClient.im.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: 'image',
          content: JSON.stringify({ image_key: imageKey }),
          uuid: attUuid,
        },
      });
      const sentId = rep?.data?.message_id || null;
      return { sentMessageId: sentId, msgType: 'image', imageKey };
    }

    // 视频 mp4：坑1 必须 msg_type=media；坑2 上传必须带 duration(ms)；坑3 media 消息必须带封面 image_key
    const ext = path.extname(fname).toLowerCase();
    const isMp4Video = item.type === 'video' && ext === '.mp4';
    const fileType = isMp4Video ? 'mp4' : 'stream';
    const durationMs = isMp4Video ? await probeVideoDurationMs(item.path) : null;
    const buf = fs.readFileSync(item.path);

    const fields = { file_type: fileType, file_name: fname };
    if (isMp4Video && durationMs !== null) {
      fields.duration = String(durationMs);
    }
    const mp = buildMultipartBody(
      fields,
      { name: 'file', filename: fname, contentType: 'application/octet-stream', buffer: buf }
    );

    const upRes = await undiciFetch(`${FEISHU_OPEN_API}/open-apis/im/v1/files`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': mp.contentType,
        'Content-Length': mp.contentLength,
      },
      body: mp.body,
    });
    const upJson = await upRes.json();
    const fileKey = upJson?.data?.file_key;
    if (upJson.code !== 0 || !fileKey) {
      throw new Error(`file upload failed: code=${upJson.code} msg=${upJson.msg || ''} durationMs=${durationMs} detail=${JSON.stringify(upJson.error || {}).slice(0, 240)}`);
    }

    let coverImageKey = null;
    if (isMp4Video) {
      const coverPath = await extractVideoCover(item.path, durationMs);
      if (coverPath) {
        try {
          coverImageKey = await uploadImageKey(coverPath, 'image/jpeg');
        } catch (err) {
          logEvent('feishu_cover_upload_error', { bot: botCfg.name, error: err.message });
        } finally {
          try { if (fs.existsSync(coverPath)) fs.unlinkSync(coverPath); } catch {}
        }
      }
    }

    const msgType = item.type === 'video' ? 'media' : 'file';
    const contentObj = (msgType === 'media' && coverImageKey)
      ? { file_key: fileKey, image_key: coverImageKey }
      : { file_key: fileKey };

    const rep = await larkClient.im.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: msgType,
        content: JSON.stringify(contentObj),
        uuid: attUuid,
      },
    });
    const sentId = rep?.data?.message_id || null;
    const serverCheck = await verifySentMessage(sentId);
    return {
      sentMessageId: sentId,
      msgType,
      fileKey,
      imageKey: coverImageKey,
      durationMs,
      uuid: attUuid,
      serverCheck,
    };
  }

  async function sendDispatchResult(messageId, result, showPrefix = true) {
    if (result.reply) {
      const body = result.reply.length > 1800
        ? `${result.reply.slice(0, 1800)}\n...(已截断，完整内容见 Muse 网页)`
        : result.reply;
      await replyText(messageId, showPrefix ? `【${result.label}】回复：\n${body}` : body);
    }
    const items = result.media || [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      try {
        const info = await replyMedia(messageId, item, i);
        logEvent('feishu_media_sent', {
          bot: botCfg.name,
          account: result.acc.id,
          type: item.type,
          sizeBytes: item.sizeBytes,
          ...info,
        });
      } catch (err) {
        logEvent('feishu_media_error', { bot: botCfg.name, account: result.acc.id, type: item.type, error: err.message });
        await replyText(messageId, `${item.type === 'video' ? '视频' : '媒体'}已拉回宿主机（${item.filename}），但上传飞书失败：${err.message}`);
      }
    }
    for (const errItem of (result.mediaErrors || [])) {
      await replyText(messageId, `媒体拉取失败（${errItem.sandboxUri}）：${errItem.error}`);
    }
    if (!result.reply && items.length === 0 && (!result.mediaErrors || result.mediaErrors.length === 0)) {
      await replyText(messageId, result.statusLine);
    }
  }

  async function handleDirectChat(messageId, acc, prompt, trigger) {
    const intent = detectMediaIntent(prompt);
    const label = acc.aliases?.[0] || acc.id;
    const waitHint = intent.expect === 'video'
      ? '（检测到视频需求，最长等待约 4 分钟，生成完毕直接发回这里）'
      : intent.expect === 'image'
        ? '（检测到图片需求，最长等待约 2 分钟）'
        : '（走 hatch-web 前台通道）';
    await replyText(messageId, `已转发给 ${label}，正在处理${waitHint}`);
    const result = await dispatchPromptToAccount(acc, prompt, trigger);
    await sendDispatchResult(messageId, result, botCfg.mode !== 'user');
  }

  async function handleMessage(data) {
    const msg = data?.message;
    if (!msg) return;
    const messageId = msg.message_id;
    if (markSeen(botCfg.name, messageId)) return;
    if (msg.message_type !== 'text') return;

    const senderOpenId = data?.sender?.sender_id?.open_id || '';
    if (botCfg.allowedOpenIds.length > 0 && !botCfg.allowedOpenIds.includes(senderOpenId)) {
      logEvent('feishu_sender_denied', { bot: botCfg.name, senderOpenId });
      return;
    }

    const rawText = cleanUserText(msg.content);
    if (!rawText) return;
    const text = normalizeCmdText(rawText);

    logEvent('feishu_cmd_received', {
      bot: botCfg.name,
      mode: botCfg.mode,
      senderOpenId,
      messageId,
      chatType: msg.chat_type,
      text: rawText,
    });

    // 专属用户机器人（mode: "user"）：只与绑定的 Muse 账号对话/生视频，禁止管理指令
    if (botCfg.mode === 'user') {
      const boundAcc = resolveSingleAccount(config.accounts || [], botCfg.bindAccount);
      if (!boundAcc) {
        await replyText(messageId, `此机器人尚未绑定有效的 Muse 账号（配置 bindAccount: ${botCfg.bindAccount || '空'}）。`);
        return;
      }
      if (/^(?:我是谁|whoami)$/i.test(text)) {
        await replyText(messageId, `你的 open_id：${senderOpenId || '未知'}\n绑定账号：${boundAcc.aliases?.[0] || boundAcc.id}(${boundAcc.id})`);
        return;
      }
      if (/^(?:唤醒|敲门|wake)$/i.test(text)) {
        const results = await wakeAccountsSequential([boundAcc], 'feishu_user_wake');
        await replyText(messageId, formatWakeSummary(results));
        return;
      }
      await handleDirectChat(messageId, boundAcc, rawText, 'user_bot_direct');
      return;
    }

    // ── 管理员机器人（mode: "admin"）──
    // 0. 身份查询 / 自助绑定 / 解绑
    if (/^(?:我是谁|whoami)$/i.test(text)) {
      const curId = senderOpenId ? senderBindings.get(senderOpenId) : null;
      const curAcc = curId ? (config.accounts || []).find((a) => a.id === curId) : null;
      await replyText(
        messageId,
        `你的 open_id：${senderOpenId || '未知'}\n当前绑定：${curAcc ? `${curAcc.aliases?.[0] || curAcc.id}(${curAcc.id})` : '未绑定（发送「绑定 1号」即可绑定）'}`
      );
      return;
    }

    if (/^(?:绑定列表|绑定查询|bindings)$/i.test(text)) {
      await replyText(messageId, buildBindingsText());
      return;
    }

    const bindMatch = text.match(/^(?:绑定|bind)\s*([^\s]+)$/i);
    if (bindMatch) {
      if (!senderOpenId) {
        await replyText(messageId, '未获取到你的 open_id，无法绑定。');
        return;
      }
      const acc = resolveSingleAccount(config.accounts || [], bindMatch[1]);
      if (!acc) {
        await replyText(messageId, `未找到账号「${bindMatch[1]}」。发送「列表」查看可用账号。`);
        return;
      }
      senderBindings.set(senderOpenId, acc.id);
      saveBindings();
      await replyText(messageId, `绑定成功：你的飞书号已绑定到 ${acc.aliases?.[0] || acc.id}(${acc.id})。\n现在直接发消息或视频需求就会自动转发到这个号并原路发回。`);
      return;
    }

    if (/^(?:解绑|unbind)$/i.test(text)) {
      if (senderOpenId && senderBindings.has(senderOpenId)) {
        senderBindings.delete(senderOpenId);
        saveBindings();
        await replyText(messageId, '已解除绑定。');
      } else {
        await replyText(messageId, '你当前没有绑定任何账号。');
      }
      return;
    }

    // 1. 群发 / 广播派单（支持直接回传视频和图片）
    const bc = parseBroadcastCommand(rawText);
    if (bc) {
      if (!bc.prompt) {
        await replyText(messageId, '请提供要群发的指令内容，例如：\n- 群发 帮我查一下版本\n- 群发 1号 给我做个3秒小猫视频\n- 群发 1-4 帮我执行 xxx');
        return;
      }
      const targets = resolveMultiAccounts(config.accounts || [], bc.target);
      if (targets.length === 0) {
        await replyText(messageId, `未找到目标账号「${bc.target}」。发送「列表」查看可用账号。`);
        return;
      }
      const intent = detectMediaIntent(bc.prompt);
      const names = targets.map((a) => a.aliases?.[0] || a.id).join('、');
      const waitSec = Math.round(intent.waitMs / 1000);
      await replyText(
        messageId,
        `正在并行向 ${targets.length} 个 Muse（${names}）走 hatch-web 前台通道下发${intent.label}任务（最长约 ${waitSec}s）：\n「${bc.prompt.slice(0, 120)}${bc.prompt.length > 120 ? '...' : ''}」`
      );
      const results = await broadcastPromptToAccounts(targets, bc.prompt);
      await replyText(messageId, `Muse 群发汇总（共 ${targets.length} 个）：\n${results.map((r) => r.statusLine).join('\n')}`);
      for (const r of results) {
        if (r.reply || (r.media && r.media.length > 0) || (r.mediaErrors && r.mediaErrors.length > 0)) {
          await sendDispatchResult(messageId, r, true);
        }
      }
      return;
    }

    // 2. 唤醒 / 敲门
    const wakeMatch = text.match(/^(?:唤醒|敲门|wake)(?:\s*(.*))?$/i);
    if (wakeMatch) {
      const targetArg = (wakeMatch[1] || '全部').trim();
      const targets = resolveMultiAccounts(config.accounts || [], targetArg);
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

    // 3. 放行 / 审批
    const approveMatch = text.match(/^(?:放行|审批|approve)(?:\s*(.*))?$/i);
    if (approveMatch) {
      const targetArg = (approveMatch[1] || '全部').trim();
      const targets = resolveMultiAccounts(config.accounts || [], targetArg);
      if (targets.length === 0) {
        await replyText(messageId, `未找到账号「${targetArg}」。发送「列表」查看可用账号。`);
        return;
      }
      const lines = [];
      for (const acc of targets) {
        try {
          await runDaemonOnce(acc.id);
          lines.push(`[OK] ${acc.aliases?.[0] || acc.id}(${acc.id})：已触发一次外联自动放行`);
        } catch (err) {
          lines.push(`[FAIL] ${acc.aliases?.[0] || acc.id}(${acc.id})：放行失败 (${err.message})`);
        }
      }
      await replyText(messageId, lines.join('\n'));
      return;
    }

    if (/^(?:列表|帮助|help|list|\?|？)$/i.test(text)) {
      await replyText(messageId, buildHelpText());
      return;
    }

    // 4. 点名直达单号：1号 <内容> / 发 2号 <内容> / account2: <内容>
    const direct = parseDirectAccountCommand(rawText, config.accounts || []);
    if (direct) {
      await handleDirectChat(messageId, direct.acc, direct.prompt, 'feishu_direct');
      return;
    }

    // 5. 若发信人已绑定某账号，直接把普通消息路由过去（无需任何前缀）
    if (senderOpenId && senderBindings.has(senderOpenId)) {
      const boundAcc = resolveSingleAccount(config.accounts || [], senderBindings.get(senderOpenId));
      if (boundAcc) {
        await handleDirectChat(messageId, boundAcc, rawText, 'feishu_sender_bound');
        return;
      }
    }

    await replyText(messageId, `收到「${text}」，但未匹配门童指令或绑定账号。\n\n${buildHelpText()}`);
  }

  const eventDispatcher = new lark.EventDispatcher({}).register({
    'im.message.receive_v1': async (data) => {
      handleMessage(data).catch((err) => logEvent('handle_message_error', { bot: botCfg.name, error: err.message }));
    },
  });

  const wsClient = new lark.WSClient({
    appId: botCfg.appId,
    appSecret: botCfg.appSecret,
    domain: lark.Domain.Feishu,
    loggerLevel: lark.LoggerLevel.info,
  });

  logEvent('bot_starting', {
    bot: botCfg.name,
    mode: botCfg.mode,
    bindAccount: botCfg.bindAccount,
    appIdPrefix: `${botCfg.appId.slice(0, 7)}***`,
  });

  wsClient.start({ eventDispatcher });
  return { botCfg, larkClient, wsClient, replyMedia, replyText };
}

function createBotRestHelpers(botCfg) {
  const larkClient = new lark.Client({
    appId: botCfg.appId,
    appSecret: botCfg.appSecret,
    appType: lark.AppType.SelfBuild,
    domain: lark.Domain.Feishu,
  });
  let cachedToken = null;
  let tokenExpiresAt = 0;
  async function getTenantToken() {
    if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;
    const res = await undiciFetch(`${FEISHU_OPEN_API}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: botCfg.appId, app_secret: botCfg.appSecret }),
    });
    const json = await res.json();
    if (json.code !== 0 || !json.tenant_access_token) {
      throw new Error(`tenant_access_token failed: code=${json.code} msg=${json.msg || ''}`);
    }
    cachedToken = json.tenant_access_token;
    tokenExpiresAt = Date.now() + Math.max(60, (Number(json.expire) || 7200) - 300) * 1000;
    return cachedToken;
  }
  async function uploadImageKey(filePath, mime = 'image/jpeg') {
    const token = await getTenantToken();
    const buf = fs.readFileSync(filePath);
    const mp = buildMultipartBody(
      { image_type: 'message' },
      { name: 'image', filename: path.basename(filePath), contentType: mime || 'application/octet-stream', buffer: buf }
    );
    const upRes = await undiciFetch(`${FEISHU_OPEN_API}/open-apis/im/v1/images`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': mp.contentType,
        'Content-Length': mp.contentLength,
      },
      body: mp.body,
    });
    const upJson = await upRes.json();
    const imageKey = upJson?.data?.image_key;
    if (upJson.code !== 0 || !imageKey) throw new Error(`image upload failed: code=${upJson.code} msg=${upJson.msg || ''}`);
    return imageKey;
  }
  async function sendVideoReply(messageId, videoPath) {
    const token = await getTenantToken();
    const fname = path.basename(videoPath);
    const durationMs = await probeVideoDurationMs(videoPath);
    const buf = fs.readFileSync(videoPath);
    const fields = { file_type: 'mp4', file_name: fname };
    if (durationMs !== null) fields.duration = String(durationMs);
    const mp = buildMultipartBody(
      fields,
      { name: 'file', filename: fname, contentType: 'application/octet-stream', buffer: buf }
    );
    const upRes = await undiciFetch(`${FEISHU_OPEN_API}/open-apis/im/v1/files`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': mp.contentType,
        'Content-Length': mp.contentLength,
      },
      body: mp.body,
    });
    const upJson = await upRes.json();
    const fileKey = upJson?.data?.file_key;
    if (upJson.code !== 0 || !fileKey) {
      throw new Error(`file upload failed: code=${upJson.code} msg=${upJson.msg || ''} durationMs=${durationMs}`);
    }
    let coverImageKey = null;
    const coverPath = await extractVideoCover(videoPath, durationMs);
    if (coverPath) {
      try { coverImageKey = await uploadImageKey(coverPath, 'image/jpeg'); }
      finally { try { if (fs.existsSync(coverPath)) fs.unlinkSync(coverPath); } catch {} }
    }
    const attUuid = makeUuidFromSeed(`doorman:att:${botCfg.name}:${messageId}:retry:${fname}`);
    const rep = await larkClient.im.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: 'media',
        content: JSON.stringify(coverImageKey ? { file_key: fileKey, image_key: coverImageKey } : { file_key: fileKey }),
        uuid: attUuid,
      },
    });
    const sentId = rep?.data?.message_id || null;
    const verifyRes = sentId ? await undiciFetch(`${FEISHU_OPEN_API}/open-apis/im/v1/messages/${encodeURIComponent(sentId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((r) => r.json()).catch((e) => ({ error: e.message })) : null;
    const serverItem = verifyRes?.data?.items?.[0] || null;
    return {
      ok: !!sentId,
      sentMessageId: sentId,
      msgType: serverItem?.msg_type || null,
      durationMs,
      fileKey,
      imageKey: coverImageKey,
      uuid: attUuid,
      serverExists: !!serverItem,
    };
  }
  return { sendVideoReply };
}

if (cliArgs.sendVideoMsgId && cliArgs.sendVideoPath) {
  const { sendVideoReply } = createBotRestHelpers(botConfigs[0]);
  const res = await sendVideoReply(cliArgs.sendVideoMsgId, cliArgs.sendVideoPath);
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 1);
}

// Periodic wake scheduler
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

startPeriodicWake();
logEvent('doorman_starting', {
  accounts: (config.accounts || []).map((a) => a.id),
  botCount: botConfigs.length,
  bindingsCount: senderBindings.size,
  periodicWakeMinutes,
  museProxy,
});

for (const bc of botConfigs) {
  createBotRuntime(bc);
}
