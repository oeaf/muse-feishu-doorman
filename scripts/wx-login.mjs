#!/usr/bin/env node
/**
 * Generic WeChat iLink Bot QR login helper.
 * Usage:
 *   node scripts/wx-login.mjs --name account1
 *   node scripts/wx-login.mjs --out ~/muse-guardian/doorman/secrets/wx-account1.json
 *   node scripts/wx-login.mjs --name account1 --timeout 180
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseArgs(argv) {
  const args = {
    name: '',
    out: '',
    baseUrl: DEFAULT_BASE_URL,
    botType: '3',
    timeoutSec: 180,
    pollIntervalMs: 2000,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if ((a === '--name' || a === '-n') && argv[i + 1]) args.name = argv[++i];
    else if ((a === '--out' || a === '-o') && argv[i + 1]) args.out = argv[++i];
    else if (a === '--base-url' && argv[i + 1]) args.baseUrl = argv[++i];
    else if (a === '--bot-type' && argv[i + 1]) args.botType = argv[++i];
    else if (a === '--timeout' && argv[i + 1]) args.timeoutSec = Math.max(30, Number(argv[++i]) || 180);
    else if (a === '--help' || a === '-h') {
      console.log([
        'WeChat iLink QR Login Helper',
        'Usage: node scripts/wx-login.mjs [--name <alias>] [--out <token_file.json>] [--base-url <url>] [--timeout <sec>]',
        '',
        'Options:',
        '  --name, -n    Logical bot name; default output path becomes ./secrets/wx-<name>.json',
        '  --out, -o     Explicit output JSON path for bot_token credentials (chmod 600)',
        '  --base-url    iLink API base URL (default: https://ilinkai.weixin.qq.com)',
        '  --bot-type    iLink bot_type query param (default: 3)',
        '  --timeout     Max wait time in seconds for QR confirmation (default: 180)',
      ].join('\n'));
      process.exit(0);
    }
  }
  return args;
}

function sanitizeName(raw) {
  return String(raw || 'bot').trim().replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'bot';
}

function tryRenderTerminalQr(content) {
  try {
    const qrTerminal = require('qrcode-terminal');
    qrTerminal.generate(content, { small: true });
    return true;
  } catch {
    return false;
  }
}

async function fetchJson(url, headers = {}, timeoutMs = 20000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: ac.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

async function requestQrCode(baseUrl, botType) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const data = await fetchJson(
    `${cleanBase}/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    { 'iLink-App-ClientVersion': '1' }
  );
  if (!data || !data.qrcode) {
    throw new Error(`Unexpected get_bot_qrcode response: ${JSON.stringify(data).slice(0, 240)}`);
  }
  return data;
}

async function pollQrStatus(baseUrl, qrcode) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return await fetchJson(
    `${cleanBase}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
    { 'iLink-App-ClientVersion': '1' },
    35000
  );
}

async function main() {
  const args = parseArgs(process.argv);
  const safeName = sanitizeName(args.name || 'account1');
  const outPath = expandHome(args.out || path.join(process.cwd(), 'secrets', `wx-${safeName}.json`));
  let baseUrl = args.baseUrl.replace(/\/+$/, '');

  console.log(`[wx-login] Requesting QR code from ${baseUrl} (bot_type=${args.botType}) ...`);
  const qr = await requestQrCode(baseUrl, args.botType);
  const qrContent = qr.qrcode_img_content || '';

  console.log('');
  console.log('=== WeChat iLink QR Code ===');
  if (qrContent) {
    const rendered = tryRenderTerminalQr(qrContent);
    if (!rendered) {
      console.log('Scan URL (open in browser or generate QR code image locally):');
    }
    console.log(qrContent);
  } else {
    console.log(`QR token: ${qr.qrcode}`);
  }
  console.log('============================');
  console.log(`[wx-login] Waiting for scan & confirmation (timeout ${args.timeoutSec}s) ...`);

  const deadline = Date.now() + args.timeoutSec * 1000;
  let lastStatus = '';

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, args.pollIntervalMs));
    let st;
    try {
      st = await pollQrStatus(baseUrl, qr.qrcode);
    } catch (err) {
      if (err && err.name === 'AbortError') continue;
      console.warn(`[wx-login] poll retry: ${err.message}`);
      continue;
    }

    const status = String(st?.status || '');
    if (status && status !== lastStatus) {
      lastStatus = status;
      if (status === 'wait') console.log('[wx-login] Status: waiting for scan...');
      else if (status === 'scaned') console.log('[wx-login] Status: scanned, please tap Confirm on your phone...');
      else if (status === 'scaned_but_redirect' && st.redirect_host) {
        baseUrl = `https://${String(st.redirect_host).replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;
        console.log(`[wx-login] Redirected to ${baseUrl}`);
      } else {
        console.log(`[wx-login] Status: ${status}`);
      }
    }

    if (status === 'expired') {
      throw new Error('QR code expired before confirmation. Please run this command again.');
    }

    if (status === 'confirmed') {
      if (!st.bot_token) {
        throw new Error(`Confirmed but missing bot_token: ${JSON.stringify(st).slice(0, 200)}`);
      }
      const creds = {
        name: args.name || safeName,
        bot_token: st.bot_token,
        ilink_bot_id: st.ilink_bot_id || '',
        ilink_user_id: st.ilink_user_id || '',
        baseurl: st.baseurl || baseUrl,
        updated_at: new Date().toISOString(),
      };
      fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
      const tmpPath = `${outPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpPath, JSON.stringify(creds, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(tmpPath, 0o600);
      fs.renameSync(tmpPath, outPath);

      console.log('');
      console.log(`[wx-login] SUCCESS! Credentials saved (mode 600): ${outPath}`);
      console.log(`[wx-login] bot_id: ${creds.ilink_bot_id ? `${creds.ilink_bot_id.slice(0, 6)}***` : '(none)'}`);
      console.log('[wx-login] Add this tokenFile path to wx-config.json and restart wx-doorman.');
      return;
    }
  }

  throw new Error(`Timed out after ${args.timeoutSec}s waiting for QR confirmation.`);
}

main().catch((err) => {
  console.error(`[wx-login] ERROR: ${err?.message || err}`);
  process.exit(1);
});
