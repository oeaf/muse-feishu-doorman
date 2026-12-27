#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

const GUARDIAN_DIR = expandHome(process.env.MUSE_GUARDIAN_DIR || '~/muse-guardian');
const DOORMAN_DIR = process.env.DOORMAN_DIR ? expandHome(process.env.DOORMAN_DIR) : path.join(GUARDIAN_DIR, 'doorman');
const CONFIG_PATH = path.join(DOORMAN_DIR, 'config.json');
const DOORMAN_LOG_DIR = path.join(DOORMAN_DIR, 'logs');
const DOORMAN_STATE_PATH = path.join(DOORMAN_LOG_DIR, 'doorman-state.json');
const DOORMAN_NDJSON_PATH = path.join(DOORMAN_LOG_DIR, 'doorman.ndjson');
const DOORMAN_STDERR_PATH = path.join(DOORMAN_LOG_DIR, 'stderr.log');
const REPO_DIR = path.join(GUARDIAN_DIR, 'repo', 'MuseAutoApprove');
const LAUNCH_AGENTS_DIR = path.join(os.homedir(), 'Library', 'LaunchAgents');
const LAUNCHD_LABEL_PREFIX = process.env.LAUNCHD_LABEL_PREFIX || 'com.muse.doorman.';
const DOORMAN_LABEL = `${LAUNCHD_LABEL_PREFIX}doorman`;
const PUBLIC_DIR = path.join(__dirname, 'public');

const HOST = process.env.PANEL_HOST || '127.0.0.1';
const PORT = Number(process.env.PANEL_PORT || 8336);
const HEARTBEAT_STALE_MS = 90 * 1000;
const OTP_SESSION_TTL_MS = 10 * 60 * 1000;

// Load undici from doorman's node_modules (zero extra npm install)
let undiciFetch;
let ProxyAgent;
try {
  const undici = require(path.join(DOORMAN_DIR, 'node_modules', 'undici'));
  undiciFetch = undici.fetch;
  ProxyAgent = undici.ProxyAgent;
} catch {
  const undici = require('undici');
  undiciFetch = undici.fetch;
  ProxyAgent = undici.ProxyAgent;
}

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
const MUSE_HOME = 'https://muse.ai/';
const CONSENT_URL = 'https://muse.ai/api/consent/status';
const SESSION_URL = 'https://muse.ai/api/session';
const RESTART_AUTH_URL = 'https://muse.ai/api/auth/native/restart';
const SEND_OTP_URL = 'https://muse.ai/api/auth/native/send-otp';
const CONFIRM_OTP_URL = 'https://muse.ai/api/auth/native/confirm-otp';
const BOOTSTRAP_URL = 'https://auth.meta.com/hatch/session/bootstrap/';

const otpSessions = new Map();

function cleanupOtpSessions() {
  const now = Date.now();
  for (const [id, sess] of otpSessions.entries()) {
    if (now - sess.createdAt > OTP_SESSION_TTL_MS) {
      otpSessions.delete(id);
    }
  }
}
setInterval(cleanupOtpSessions, 60 * 1000).unref();

// ── Minimal multi-domain CookieJar for undici manual redirects ──
class SimpleCookieJar {
  constructor() {
    this.cookies = new Map(); // key: domain|path|name -> { name, value, domain, path, secure, httpOnly }
  }

  ingestHeaders(headers, requestUrl) {
    let setCookies = [];
    if (typeof headers.getSetCookie === 'function') {
      setCookies = headers.getSetCookie();
    } else {
      const raw = headers.get('set-cookie');
      if (raw) setCookies = [raw];
    }
    const urlObj = new URL(requestUrl);
    for (const line of setCookies) {
      this.ingestOne(line, urlObj);
    }
  }

  ingestOne(setCookieLine, urlObj) {
    const parts = String(setCookieLine || '').split(';').map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) return;
    const eqIdx = parts[0].indexOf('=');
    if (eqIdx <= 0) return;
    const name = parts[0].slice(0, eqIdx).trim();
    const value = parts[0].slice(eqIdx + 1).trim();
    let domain = urlObj.hostname.toLowerCase();
    let cookiePath = '/';
    let secure = false;
    let httpOnly = false;
    let maxAge = null;

    for (let i = 1; i < parts.length; i++) {
      const seg = parts[i];
      const idx = seg.indexOf('=');
      const k = (idx >= 0 ? seg.slice(0, idx) : seg).trim().toLowerCase();
      const v = idx >= 0 ? seg.slice(idx + 1).trim() : '';
      if (k === 'domain' && v) domain = v.replace(/^\./, '').toLowerCase();
      else if (k === 'path' && v) cookiePath = v;
      else if (k === 'secure') secure = true;
      else if (k === 'httponly') httpOnly = true;
      else if (k === 'max-age') maxAge = Number(v);
    }

    const key = `${domain}|${cookiePath}|${name}`;
    if (maxAge !== null && Number.isFinite(maxAge) && maxAge <= 0) {
      this.cookies.delete(key);
      return;
    }
    this.cookies.set(key, { name, value, domain, path: cookiePath, secure, httpOnly });
  }

  cookieHeaderFor(requestUrl) {
    const urlObj = new URL(requestUrl);
    const host = urlObj.hostname.toLowerCase();
    const pathname = urlObj.pathname || '/';
    const matched = new Map();
    for (const c of this.cookies.values()) {
      const domainOk = host === c.domain || host.endsWith(`.${c.domain}`);
      const pathOk = pathname.startsWith(c.path);
      if (domainOk && pathOk && c.value) {
        matched.set(c.name, c.value);
      }
    }
    return Array.from(matched.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  getMuseCookie(name) {
    for (const c of this.cookies.values()) {
      if ((c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai')) && c.name === name && c.value) {
        return c.value;
      }
    }
    return '';
  }

  exportMuseCookies() {
    const out = [];
    const seen = new Set();
    for (const c of this.cookies.values()) {
      if (!(c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai')) || !c.value) continue;
      if (seen.has(c.name)) continue;
      seen.add(c.name);
      out.push({
        name: c.name,
        value: c.value,
        domain: c.domain.startsWith('.') ? c.domain : `.${c.domain}`,
        path: c.path || '/',
      });
    }
    return out;
  }
}

async function jarFetch(jar, url, options = {}, dispatcher = undefined, maxRedirects = 10) {
  let currentUrl = url;
  let method = (options.method || 'GET').toUpperCase();
  let body = options.body;
  let baseHeaders = { ...(options.headers || {}) };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const headers = { ...baseHeaders };
    const cookieStr = jar.cookieHeaderFor(currentUrl);
    if (cookieStr) headers.Cookie = cookieStr;

    const resp = await undiciFetch(currentUrl, {
      method,
      headers,
      body,
      redirect: 'manual',
      dispatcher,
      signal: AbortSignal.timeout(options.timeoutMs || 25000),
    });
    jar.ingestHeaders(resp.headers, currentUrl);

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) return resp;
      // consume body to release socket
      try { await resp.arrayBuffer(); } catch {}
      const nextUrl = new URL(loc, currentUrl).toString();
      if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        delete baseHeaders['Content-Type'];
        delete baseHeaders['content-type'];
      }
      currentUrl = nextUrl;
      continue;
    }
    return resp;
  }
  throw new Error('Too many redirects');
}

// ── Config & Data Helpers ──
function readConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`Config not found: ${CONFIG_PATH}`);
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function writeConfigAtomic(cfg) {
  const bakPath = `${CONFIG_PATH}.bak_panel`;
  if (fs.existsSync(CONFIG_PATH)) {
    fs.copyFileSync(CONFIG_PATH, bakPath);
    try { fs.chmodSync(bakPath, 0o600); } catch {}
  }
  const tmpPath = `${CONFIG_PATH}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, CONFIG_PATH);
  try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
}

function readDoormanState() {
  try {
    if (!fs.existsSync(DOORMAN_STATE_PATH)) return { lastWake: {}, failStreaks: {}, updatedAt: null };
    return JSON.parse(fs.readFileSync(DOORMAN_STATE_PATH, 'utf8'));
  } catch {
    return { lastWake: {}, failStreaks: {}, updatedAt: null };
  }
}

function accountPaths(accountId) {
  const base = path.join(GUARDIAN_DIR, 'accounts', accountId);
  return {
    base,
    dataDir: path.join(base, 'data'),
    logDir: path.join(base, 'log'),
    cookiesPath: path.join(base, 'data', 'cookies.json'),
    configPath: path.join(base, 'data', 'muse-config.json'),
    loginBlockedPath: path.join(base, 'data', 'LOGIN_BLOCKED'),
    daemonLogPath: path.join(base, 'log', 'daemon-log.ndjson'),
    plistPath: path.join(LAUNCH_AGENTS_DIR, `${LAUNCHD_LABEL_PREFIX}${accountId}.plist`),
    plistLabel: `${LAUNCHD_LABEL_PREFIX}${accountId}`,
  };
}

function readTailLines(filePath, maxBytes = 32768) {
  if (!filePath || !fs.existsSync(filePath)) return [];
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

function readLoginBlocked(p) {
  if (!p || !fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return { reason: 'LOGIN_BLOCKED' };
  }
}

function readHatchSessInfo(cookiesPath) {
  if (!fs.existsSync(cookiesPath)) return { hasSession: false, updatedAt: null };
  try {
    const st = fs.statSync(cookiesPath);
    const raw = JSON.parse(fs.readFileSync(cookiesPath, 'utf8'));
    let ok = false;
    if (Array.isArray(raw)) {
      ok = raw.some((c) => c && c.name === 'hatch_sess' && c.value);
    } else if (raw && typeof raw === 'object') {
      ok = Boolean(raw.hatch_sess);
    }
    return { hasSession: ok, updatedAt: st.mtime.toISOString() };
  } catch {
    return { hasSession: false, updatedAt: null };
  }
}

function readMuseConfig(museConfigPath) {
  if (!fs.existsSync(museConfigPath)) return { vmId: null, vmName: null };
  try {
    const raw = JSON.parse(fs.readFileSync(museConfigPath, 'utf8'));
    return {
      vmId: raw.vmId || raw.vm_id || null,
      vmName: raw.vmName || raw.vm_name || null,
    };
  } catch {
    return { vmId: null, vmName: null };
  }
}

function readDaemonHealth(paths) {
  const blocked = readLoginBlocked(paths.loginBlockedPath);
  if (blocked) {
    return {
      state: 'blocked',
      reason: blocked.reason || 'LOGIN_BLOCKED',
      at: blocked.at || null,
      ageSec: null,
      lastEvent: 'LOGIN_BLOCKED',
      recentErrors: 0,
      lastErrorMsg: blocked.reason || 'LOGIN_BLOCKED',
    };
  }
  const lines = readTailLines(paths.daemonLogPath, 24576);
  if (lines.length === 0) {
    return { state: 'unknown', ageSec: null, lastEvent: null, recentErrors: 0, lastErrorMsg: null };
  }
  let lastHeartbeatTs = 0;
  let lastEvent = null;
  let recentErrors = 0;
  let lastErrorMsg = null;

  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 20); i--) {
    try {
      const obj = JSON.parse(lines[i]);
      if (!lastEvent && obj && obj.event) lastEvent = obj.event;
      if (!lastHeartbeatTs && (obj.event === 'heartbeat' || obj.event === 'reconnected' || obj.event === 'session_touch_ok')) {
        lastHeartbeatTs = Number(obj.ts) || 0;
      }
      if (obj.event && /error|timeout|fail|blocked/i.test(obj.event)) {
        recentErrors++;
        if (!lastErrorMsg) {
          lastErrorMsg = obj.error || obj.message || obj.reason || obj.event;
        }
      }
    } catch {
      // ignore
    }
  }
  if (!lastHeartbeatTs) {
    return { state: 'stale', ageSec: null, lastEvent, recentErrors, lastErrorMsg };
  }
  const ageMs = Date.now() - lastHeartbeatTs;
  const ageSec = Math.max(0, Math.round(ageMs / 1000));
  if (ageMs <= HEARTBEAT_STALE_MS && recentErrors < 3) {
    return { state: 'ok', ageSec, lastEvent, recentErrors, lastErrorMsg };
  }
  return { state: 'stale', ageSec, lastEvent, recentErrors, lastErrorMsg };
}

async function getLaunchctlMap() {
  const map = new Map();
  try {
    const { stdout } = await execFileAsync('/bin/launchctl', ['list'], { timeout: 5000 });
    for (const line of stdout.split('\n')) {
      if (!line.includes(LAUNCHD_LABEL_PREFIX)) continue;
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 3) {
        const pid = parts[0] === '-' ? null : Number(parts[0]);
        const exitCode = Number(parts[1]);
        const label = parts[2];
        map.set(label, { loaded: true, pid: Number.isFinite(pid) ? pid : null, lastExit: Number.isFinite(exitCode) ? exitCode : null });
      }
    }
  } catch {
    // non-mac or launchctl failed
  }
  return map;
}

function checkTcpPort(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

function parseProxyHostPort(proxyUrl) {
  if (!proxyUrl) return { host: null, port: null };
  try {
    const u = new URL(proxyUrl);
    return { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) };
  } catch {
    return { host: null, port: null };
  }
}

function suggestNextAliasNumber(accounts) {
  let maxNum = 0;
  for (const acc of accounts || []) {
    for (const al of acc.aliases || []) {
      const m = String(al).match(/^(\d+)号$/);
      if (m) {
        const n = Number(m[1]);
        if (n > maxNum) maxNum = n;
      }
    }
  }
  return maxNum + 1;
}

function buildAccountPlist(accountId) {
  const home = os.homedir();
  const label = `${LAUNCHD_LABEL_PREFIX}${accountId}`;
  const runScript = path.join(DOORMAN_DIR, 'scripts', 'run-account.sh');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${runScript}</string>
    <string>${accountId}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>15</integer>
  <key>StandardOutPath</key>
  <string>${home}/muse-guardian/accounts/${accountId}/log/launchd-stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${home}/muse-guardian/accounts/${accountId}/log/launchd-stderr.log</string>
</dict>
</plist>
`;
}

async function reloadLaunchAgent(plistPath) {
  try {
    await execFileAsync('/bin/launchctl', ['unload', plistPath], { timeout: 8000 });
  } catch {
    // ignore if not loaded
  }
  await execFileAsync('/bin/launchctl', ['load', plistPath], { timeout: 8000 });
}

async function unloadLaunchAgent(plistPath) {
  try {
    await execFileAsync('/bin/launchctl', ['unload', plistPath], { timeout: 8000 });
  } catch {
    // ignore
  }
}

function redactText(str) {
  return String(str || '')
    .replace(/(hatch_sess=)[^\s;,"']+/gi, '$1***')
    .replace(/(cli_[a-zA-Z0-9]{4})[a-zA-Z0-9]+/g, '$1***')
    .replace(/("appSecret"\s*:\s*")[^"]+(")/gi, '$1***$2')
    .replace(/("password"\s*:\s*")[^"]+(")/gi, '$1***$2');
}

// ── Muse Pure-HTTP OTP Protocol ──
function otpHeaders(csrf, waterfallId) {
  return {
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    'Content-Type': 'application/json',
    Origin: 'https://muse.ai',
    Referer: MUSE_HOME,
    'X-Hatch-CSRF-Token': csrf,
    'X-Hatch-Caa-Reg-Entry-Point': 'login_home',
    'X-Hatch-Waterfall-Id': waterfallId,
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
  };
}

async function extractErrorText(resp, fallback) {
  try {
    const txt = await resp.text();
    try {
      const data = JSON.parse(txt);
      if (data && typeof data === 'object') {
        for (const k of ['error', 'message', 'detail']) {
          const v = data[k];
          if (typeof v === 'string' && v.trim()) return v.trim();
          if (v && typeof v === 'object' && typeof v.message === 'string') return v.message.trim();
        }
      }
    } catch {}
    return txt.trim().slice(0, 200) || fallback;
  } catch {
    return fallback;
  }
}

async function sendMuseOtp(email, proxyUrl) {
  const jar = new SimpleCookieJar();
  const dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
  const waterfallId = crypto.randomUUID();

  const rHome = await jarFetch(jar, MUSE_HOME, {
    method: 'GET',
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    },
    timeoutMs: 20000,
  }, dispatcher);
  if (rHome.status >= 400) {
    throw new Error(`打开 muse.ai 首页失败 HTTP ${rHome.status}`);
  }
  try { await rHome.arrayBuffer(); } catch {}

  let csrf = (jar.getMuseCookie('hatch_native_auth_csrf') || '').split('.')[0];
  if (!csrf) {
    try {
      const rc = await jarFetch(jar, CONSENT_URL, {
        method: 'GET',
        headers: { 'User-Agent': UA, Accept: '*/*', Referer: MUSE_HOME, Origin: 'https://muse.ai' },
        timeoutMs: 12000,
      }, dispatcher);
      try { await rc.arrayBuffer(); } catch {}
    } catch {}

    const rInit = await jarFetch(jar, RESTART_AUTH_URL, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        Accept: '*/*',
        'Content-Type': 'application/json',
        Origin: 'https://muse.ai',
        Referer: MUSE_HOME,
        'X-Hatch-Waterfall-Id': waterfallId,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({}),
      timeoutMs: 20000,
    }, dispatcher);
    if (rInit.status !== 200 && rInit.status !== 201) {
      throw new Error(`初始化登录失败: ${await extractErrorText(rInit, `HTTP ${rInit.status}`)}`);
    }
    try {
      const initData = await rInit.json();
      if (initData && typeof initData.csrf_token === 'string' && initData.csrf_token.trim()) {
        csrf = initData.csrf_token.trim();
      }
    } catch {}
    if (!csrf) {
      csrf = (jar.getMuseCookie('hatch_native_auth_csrf') || '').split('.')[0];
    }
  }

  if (!csrf) {
    throw new Error('未获取到 hatch_native_auth_csrf（请检查宿主机网络或代理配置）');
  }

  const rSend = await jarFetch(jar, SEND_OTP_URL, {
    method: 'POST',
    headers: otpHeaders(csrf, waterfallId),
    body: JSON.stringify({ contact_point: email }),
    timeoutMs: 20000,
  }, dispatcher);
  if (rSend.status !== 200 && rSend.status !== 201) {
    throw new Error(`发送验证码失败: ${await extractErrorText(rSend, `HTTP ${rSend.status}`)}`);
  }
  try { await rSend.arrayBuffer(); } catch {}

  const sessionId = crypto.randomBytes(12).toString('hex');
  otpSessions.set(sessionId, {
    email,
    jar,
    csrf,
    waterfallId,
    proxyUrl,
    createdAt: Date.now(),
  });
  return { sessionId, email };
}

async function confirmMuseOtp(sessionId, rawCode) {
  const sess = otpSessions.get(sessionId);
  if (!sess) throw new Error('验证码会话不存在或已过期，请重新点击发送验证码');
  const code = String(rawCode || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code)) throw new Error('请输入 6 位数字验证码');

  const dispatcher = sess.proxyUrl ? new ProxyAgent(sess.proxyUrl) : undefined;
  const rConfirm = await jarFetch(sess.jar, CONFIRM_OTP_URL, {
    method: 'POST',
    headers: otpHeaders(sess.csrf, sess.waterfallId),
    body: JSON.stringify({
      otp_code: code,
      remember_device: false,
      supports_muse_link_transparency: true,
      security_key_related_origins: true,
    }),
    timeoutMs: 20000,
  }, dispatcher);

  if (rConfirm.status !== 200) {
    throw new Error(`验证码校验失败: ${await extractErrorText(rConfirm, `HTTP ${rConfirm.status}`)}`);
  }

  let data = {};
  try { data = await rConfirm.json(); } catch {}
  const frlToken = data?.auth_meta_session?.frl_access_token || '';
  if (!frlToken) {
    throw new Error('验证码响应缺少 frl_access_token');
  }

  const rBoot = await jarFetch(sess.jar, BOOTSTRAP_URL, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      Origin: 'https://muse.ai',
      Referer: MUSE_HOME,
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'cross-site',
    },
    body: new URLSearchParams({ frl_access_token: frlToken }).toString(),
    timeoutMs: 25000,
  }, dispatcher, 12);
  try { await rBoot.arrayBuffer(); } catch {}

  let vmId = null;
  let vmName = null;
  let sessionStatus = null;
  try {
    const rSess = await jarFetch(sess.jar, SESSION_URL, {
      method: 'GET',
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, text/plain, */*',
        Origin: 'https://muse.ai',
        Referer: MUSE_HOME,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
      },
      timeoutMs: 15000,
    }, dispatcher);
    sessionStatus = rSess.status;
    if (rSess.status === 200) {
      const sData = await rSess.json();
      vmId = sData?.vm_id || sData?.vmId || sData?.vm?.id || sData?.hatch?.vm_id || null;
      vmName = sData?.vm_name || sData?.vmName || sData?.vm?.name || sData?.hatch?.vm_name || null;
    }
  } catch {
    // non-fatal, daemon/doorman can also discover vmId later
  }

  const hatchSess = sess.jar.getMuseCookie('hatch_sess');
  if (!hatchSess) {
    throw new Error(`OIDC bootstrap 完成但未获取到 hatch_sess（HTTP ${rBoot.status}）`);
  }

  const cookies = sess.jar.exportMuseCookies();
  otpSessions.delete(sessionId);

  return {
    email: sess.email,
    cookies,
    vmId,
    vmName,
    sessionStatus,
  };
}

// ── HTTP Helpers ──
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (rel.includes('..')) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  const full = path.join(PUBLIC_DIR, rel);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const ext = path.extname(full).toLowerCase();
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
  }[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
  fs.createReadStream(full).pipe(res);
}

// ── Route Handlers ──
async function handleOverview(res) {
  const cfg = readConfig();
  const state = readDoormanState();
  const launchMap = await getLaunchctlMap();
  const proxyUrl = cfg.museProxy || '';
  const { host: pxHost, port: pxPort } = parseProxyHostPort(proxyUrl);
  const proxyOk = pxHost && pxPort ? await checkTcpPort(pxHost, pxPort, 1200) : true;

  const doormanProc = launchMap.get(DOORMAN_LABEL) || { loaded: false, pid: null, lastExit: null };

  // Find latest periodic_wake or wake event from doorman.ndjson
  let lastDoormanEventAt = state.updatedAt || null;
  const doormanTail = readTailLines(DOORMAN_NDJSON_PATH, 16384);
  let lastPeriodicAt = null;
  for (let i = doormanTail.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(doormanTail[i]);
      if (!lastDoormanEventAt && obj.ts) lastDoormanEventAt = obj.ts;
      if (!lastPeriodicAt && (obj.event === 'periodic_wake_done' || obj.event === 'periodic_wake_start' || obj.event === 'wake_ok')) {
        lastPeriodicAt = obj.ts || null;
      }
      if (lastDoormanEventAt && lastPeriodicAt) break;
    } catch {}
  }

  let okCount = 0;
  let warnCount = 0;
  let blockedCount = 0;

  const accounts = (cfg.accounts || []).map((acc) => {
    const paths = accountPaths(acc.id);
    const sess = readHatchSessInfo(paths.cookiesPath);
    const mcfg = readMuseConfig(paths.configPath);
    const health = readDaemonHealth(paths);
    const proc = launchMap.get(paths.plistLabel) || { loaded: false, pid: null, lastExit: null };
    const lastWake = (state.lastWake && state.lastWake[acc.id]) || null;
    const failStreak = Number((state.failStreaks && state.failStreaks[acc.id]) || 0);

    if (health.state === 'blocked') blockedCount++;
    else if (health.state === 'ok' && sess.hasSession) okCount++;
    else warnCount++;

    return {
      id: acc.id,
      aliases: Array.isArray(acc.aliases) ? acc.aliases : [acc.id],
      autoWake: acc.autoWake !== false,
      hasSession: sess.hasSession,
      sessionUpdatedAt: sess.updatedAt,
      vmId: mcfg.vmId,
      vmName: mcfg.vmName,
      health,
      launchd: {
        ...proc,
        plistExists: fs.existsSync(paths.plistPath),
      },
      lastWake,
      failStreak,
    };
  });

  sendJson(res, 200, {
    ok: true,
    host: os.hostname(),
    now: new Date().toISOString(),
    doorman: {
      loaded: doormanProc.loaded,
      pid: doormanProc.pid,
      lastExit: doormanProc.lastExit,
      periodicWakeMinutes: Number(cfg.periodicWakeMinutes ?? 30),
      botsCount: Array.isArray(cfg.bots) && cfg.bots.length > 0 ? cfg.bots.length : (cfg.feishu?.appId ? 1 : 0),
      proxy: proxyUrl,
      proxyOk,
      lastEventAt: lastDoormanEventAt,
      lastPeriodicAt,
    },
    summary: {
      total: accounts.length,
      ok: okCount,
      warn: warnCount,
      blocked: blockedCount,
    },
    nextSuggestedNumber: suggestNextAliasNumber(cfg.accounts || []),
    accounts,
  });
}

function handleLogs(res, urlObj) {
  const target = urlObj.searchParams.get('target') || 'doorman';
  const limit = Math.min(200, Math.max(10, Number(urlObj.searchParams.get('lines') || 80)));

  let filePath = DOORMAN_NDJSON_PATH;
  if (target === 'doorman-stderr') {
    filePath = DOORMAN_STDERR_PATH;
  } else if (target !== 'doorman') {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(target)) {
      return sendJson(res, 400, { ok: false, error: '无效的账号 ID' });
    }
    filePath = accountPaths(target).daemonLogPath;
  }

  const rawLines = readTailLines(filePath, 65536).slice(-limit);
  const items = rawLines.map((line) => {
    const clean = redactText(line);
    try {
      const obj = JSON.parse(clean);
      const ts = typeof obj.ts === 'number' ? new Date(obj.ts).toISOString() : (obj.ts || null);
      const ev = obj.event || obj.type || 'log';
      let level = 'info';
      if (/error|fail|blocked|timeout|exception/i.test(ev) || obj.error) level = 'error';
      else if (/warn|stale|retry|reconnect/i.test(ev)) level = 'warn';
      else if (/ok|ready|heartbeat|approved|wake_ok/i.test(ev)) level = 'ok';
      return { ts, event: ev, level, data: obj, raw: clean };
    } catch {
      const level = /error|fail|exception/i.test(clean) ? 'error' : 'info';
      return { ts: null, event: 'text', level, data: null, raw: clean };
    }
  });

  sendJson(res, 200, { ok: true, target, filePath: path.basename(filePath), count: items.length, items: items.reverse() });
}

async function handleWake(res, targetId) {
  const cfg = readConfig();
  const nodeBin = cfg.nodeBin || process.execPath;
  const args = [path.join(DOORMAN_DIR, 'doorman.mjs'), '--wake-once'];
  if (targetId && targetId !== 'all') args.push(targetId);

  const { stdout, stderr } = await execFileAsync(nodeBin, args, {
    cwd: DOORMAN_DIR,
    timeout: 60000,
    maxBuffer: 2 * 1024 * 1024,
  });
  sendJson(res, 200, {
    ok: true,
    target: targetId || 'all',
    output: redactText((stdout || stderr || '已触发唤醒').trim()),
  });
}

async function handleApproveOnce(res, accountId) {
  const cfg = readConfig();
  const nodeBin = cfg.nodeBin || process.execPath;
  const paths = accountPaths(accountId);
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.logDir, { recursive: true });

  const env = {
    ...process.env,
    PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`,
    MUSE_PROXY: cfg.museProxy || '',
    MUSE_DATA_DIR: paths.dataDir,
    MUSE_LOG_DIR: paths.logDir,
    MUSE_GUARD_DATA: paths.dataDir,
  };
  const { stdout, stderr } = await execFileAsync(nodeBin, ['muse-daemon.cjs', '--once', '--always'], {
    cwd: REPO_DIR,
    env,
    timeout: 60000,
    maxBuffer: 2 * 1024 * 1024,
  });
  sendJson(res, 200, {
    ok: true,
    accountId,
    output: redactText((stdout || stderr || '已执行一次自动放行检查').trim()),
  });
}

async function handleToggleAutoWake(res, accountId) {
  const cfg = readConfig();
  const acc = (cfg.accounts || []).find((a) => a.id === accountId);
  if (!acc) return sendJson(res, 404, { ok: false, error: `账号不存在: ${accountId}` });
  acc.autoWake = acc.autoWake === false ? true : false;
  writeConfigAtomic(cfg);
  const doormanPlist = path.join(LAUNCH_AGENTS_DIR, `${DOORMAN_LABEL}.plist`);
  if (fs.existsSync(doormanPlist)) {
    await reloadLaunchAgent(doormanPlist);
  }
  sendJson(res, 200, { ok: true, accountId, autoWake: acc.autoWake });
}

async function handleRestartDaemon(res, accountId) {
  const paths = accountPaths(accountId);
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.logDir, { recursive: true });
  if (!fs.existsSync(paths.plistPath)) {
    fs.writeFileSync(paths.plistPath, buildAccountPlist(accountId), 'utf8');
  }
  await reloadLaunchAgent(paths.plistPath);
  sendJson(res, 200, { ok: true, accountId, label: paths.plistLabel });
}

async function handleRestartDoorman(res) {
  const plist = path.join(LAUNCH_AGENTS_DIR, `${DOORMAN_LABEL}.plist`);
  if (!fs.existsSync(plist)) {
    return sendJson(res, 404, { ok: false, error: `未找到 ${DOORMAN_LABEL}.plist` });
  }
  await reloadLaunchAgent(plist);
  sendJson(res, 200, { ok: true, label: DOORMAN_LABEL });
}

async function handleOtpSend(req, res) {
  const body = await readJsonBody(req);
  const email = String(body.email || '').trim();
  if (!email || !email.includes('@')) {
    return sendJson(res, 400, { ok: false, error: '请输入有效的邮箱地址' });
  }
  const cfg = readConfig();
  const proxyUrl = cfg.museProxy || '';
  const result = await sendMuseOtp(email, proxyUrl);
  sendJson(res, 200, { ok: true, ...result });
}

async function handleOtpConfirm(req, res) {
  const body = await readJsonBody(req);
  const sessionId = String(body.sessionId || '').trim();
  const code = String(body.code || '').trim();
  const mode = body.mode === 'relogin' ? 'relogin' : 'add';
  const rawId = String(body.accountId || '').trim();
  const enableDaemon = body.enableDaemon !== false;
  const autoWake = body.autoWake !== false;

  const cfg = readConfig();
  let accountId = rawId;
  if (mode === 'add') {
    if (!accountId) {
      const emailPrefix = String(otpSessions.get(sessionId)?.email || '').split('@')[0].replace(/[^a-zA-Z0-9_-]/g, '');
      accountId = emailPrefix || `muse_${Date.now().toString().slice(-6)}`;
    }
    if (!/^[a-zA-Z0-9_-]{2,32}$/.test(accountId)) {
      return sendJson(res, 400, { ok: false, error: '账号 ID 仅支持 2-32 位字母、数字、下划线或连字符' });
    }
    if ((cfg.accounts || []).some((a) => a.id === accountId)) {
      return sendJson(res, 409, { ok: false, error: `账号 ID "${accountId}" 已存在，请换一个 ID 或使用「重新登录」` });
    }
  } else {
    if (!accountId || !(cfg.accounts || []).some((a) => a.id === accountId)) {
      return sendJson(res, 404, { ok: false, error: `未找到要重新登录的账号: ${accountId}` });
    }
  }

  const steps = [];
  const loginRes = await confirmMuseOtp(sessionId, code);
  steps.push(`验证码登录成功（提取 ${loginRes.cookies.length} 条 muse.ai Cookie）`);

  const paths = accountPaths(accountId);
  fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.logDir, { recursive: true });

  fs.writeFileSync(paths.cookiesPath, JSON.stringify(loginRes.cookies, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(paths.cookiesPath, 0o600); } catch {}
  steps.push('已写入 cookies.json (600)');

  if (loginRes.vmId) {
    const existingCfg = fs.existsSync(paths.configPath) ? JSON.parse(fs.readFileSync(paths.configPath, 'utf8')) : {};
    const nextMuseCfg = { ...existingCfg, vmId: loginRes.vmId };
    if (loginRes.vmName) nextMuseCfg.vmName = loginRes.vmName;
    fs.writeFileSync(paths.configPath, JSON.stringify(nextMuseCfg, null, 2) + '\n', 'utf8');
    steps.push(`已获取并写入 vmId: ${loginRes.vmId}`);
  } else {
    steps.push('未从 /api/session 直接返回 vmId，守护首次连接时会自动补全');
  }

  if (fs.existsSync(paths.loginBlockedPath)) {
    try { fs.unlinkSync(paths.loginBlockedPath); } catch {}
    steps.push('已清除 LOGIN_BLOCKED 熔断标记');
  }

  let aliases = [];
  if (mode === 'add') {
    const aliasInput = Array.isArray(body.aliases)
      ? body.aliases
      : String(body.aliases || '').split(/[,，、\s]+/);
    const cleanAliases = aliasInput.map((s) => String(s).trim()).filter(Boolean);
    if (cleanAliases.length === 0) {
      cleanAliases.push(`${suggestNextAliasNumber(cfg.accounts || [])}号`);
    }
    if (!cleanAliases.includes(accountId)) cleanAliases.push(accountId);
    aliases = Array.from(new Set(cleanAliases));

    cfg.accounts = Array.isArray(cfg.accounts) ? cfg.accounts : [];
    cfg.accounts.push({ id: accountId, aliases, autoWake });
    writeConfigAtomic(cfg);
    steps.push(`已加入 doorman/config.json（别名：${aliases.join(' / ')}）`);
  }

  let daemonStarted = false;
  if (mode === 'add' ? enableDaemon : fs.existsSync(paths.plistPath)) {
    if (!fs.existsSync(paths.plistPath)) {
      fs.writeFileSync(paths.plistPath, buildAccountPlist(accountId), 'utf8');
      steps.push(`已生成 LaunchAgent: ${paths.plistLabel}`);
    }
    try {
      await reloadLaunchAgent(paths.plistPath);
      daemonStarted = true;
      steps.push('已启动自动审批守护进程');
    } catch (err) {
      steps.push(`启动守护进程警告: ${err.message}`);
    }
  }

  let doormanReloaded = false;
  const doormanPlist = path.join(LAUNCH_AGENTS_DIR, `${DOORMAN_LABEL}.plist`);
  if (mode === 'add' && fs.existsSync(doormanPlist)) {
    try {
      await reloadLaunchAgent(doormanPlist);
      doormanReloaded = true;
      steps.push('已重载飞书门童配置');
    } catch (err) {
      steps.push(`重载飞书门童警告: ${err.message}`);
    }
  }

  sendJson(res, 200, {
    ok: true,
    mode,
    accountId,
    aliases,
    vmId: loginRes.vmId,
    vmName: loginRes.vmName,
    daemonStarted,
    doormanReloaded,
    steps,
  });
}

async function handleRemoveAccount(res, accountId) {
  const cfg = readConfig();
  const idx = (cfg.accounts || []).findIndex((a) => a.id === accountId);
  if (idx < 0) return sendJson(res, 404, { ok: false, error: `账号不存在: ${accountId}` });

  const paths = accountPaths(accountId);
  if (fs.existsSync(paths.plistPath)) {
    await unloadLaunchAgent(paths.plistPath);
    try {
      fs.renameSync(paths.plistPath, `${paths.plistPath}.disabled_${Date.now()}`);
    } catch {}
  }

  cfg.accounts.splice(idx, 1);
  writeConfigAtomic(cfg);

  const doormanPlist = path.join(LAUNCH_AGENTS_DIR, `${DOORMAN_LABEL}.plist`);
  if (fs.existsSync(doormanPlist)) {
    await reloadLaunchAgent(doormanPlist);
  }
  sendJson(res, 200, { ok: true, accountId, note: '已从门童移除并停用守护（本地账号目录已保留备份）' });
}

// ── Main HTTP Server ──
const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, host: os.hostname(), port: PORT, now: new Date().toISOString() });
    }
    if (method === 'GET' && pathname === '/api/overview') {
      return await handleOverview(res);
    }
    if (method === 'GET' && pathname === '/api/logs') {
      return handleLogs(res, urlObj);
    }
    if (method === 'POST' && pathname === '/api/doorman/restart') {
      return await handleRestartDoorman(res);
    }
    if (method === 'POST' && pathname === '/api/otp/send') {
      return await handleOtpSend(req, res);
    }
    if (method === 'POST' && pathname === '/api/otp/confirm') {
      return await handleOtpConfirm(req, res);
    }

    const wakeMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/wake$/);
    if (method === 'POST' && wakeMatch) {
      return await handleWake(res, decodeURIComponent(wakeMatch[1]));
    }
    const approveMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/approve-once$/);
    if (method === 'POST' && approveMatch) {
      return await handleApproveOnce(res, decodeURIComponent(approveMatch[1]));
    }
    const toggleMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/toggle-autowake$/);
    if (method === 'POST' && toggleMatch) {
      return await handleToggleAutoWake(res, decodeURIComponent(toggleMatch[1]));
    }
    const restartMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/restart-daemon$/);
    if (method === 'POST' && restartMatch) {
      return await handleRestartDaemon(res, decodeURIComponent(restartMatch[1]));
    }
    const delMatch = pathname.match(/^\/api\/accounts\/([^/]+)$/);
    if (method === 'DELETE' && delMatch) {
      return await handleRemoveAccount(res, decodeURIComponent(delMatch[1]));
    }

    if (method === 'GET') {
      return serveStatic(res, pathname);
    }
    sendJson(res, 404, { ok: false, error: 'Not Found' });
  } catch (err) {
    console.error('[panel] error:', err);
    sendJson(res, 500, { ok: false, error: err?.message || 'Internal Server Error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[muse-doorman-panel] listening on http://${HOST}:${PORT} (guardianDir=${GUARDIAN_DIR})`);
});
