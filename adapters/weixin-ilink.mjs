import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
const CHANNEL_VERSION = '2.0.0';

function makeWechatUin() {
  const n = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(n), 'utf8').toString('base64');
}

function buildHeaders(botToken) {
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${botToken}`,
    'X-WECHAT-UIN': makeWechatUin(),
  };
}

export function encryptAes128Ecb(plainBuf, keyBuf) {
  const cipher = crypto.createCipheriv('aes-128-ecb', keyBuf, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(plainBuf), cipher.final()]);
}

export function decryptAes128Ecb(encBuf, keyBuf) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', keyBuf, null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(encBuf), decipher.final()]);
}

export function buildTextSendPayload({ toUserId, clientId, contextToken, text }) {
  const msg = {
    to_user_id: toUserId,
    client_id: clientId,
    message_type: 2,
    message_state: 2,
    item_list: [
      {
        type: 1,
        text_item: { text: String(text || '') },
      },
    ],
  };
  if (contextToken) msg.context_token = contextToken;
  return {
    msg,
    base_info: { channel_version: CHANNEL_VERSION },
  };
}

export function buildMediaItem({ kind, encryptedQueryParam, aesKeyHex, encSize, rawSize, filename }) {
  const aesKeyB64 = Buffer.from(aesKeyHex, 'utf8').toString('base64');
  const media = {
    encrypt_query_param: encryptedQueryParam,
    aes_key: aesKeyB64,
    encrypt_type: 1,
  };
  if (kind === 'image') {
    return {
      type: 2,
      image_item: { media, mid_size: encSize },
    };
  }
  if (kind === 'video') {
    return {
      type: 5,
      video_item: { media, video_size: encSize },
    };
  }
  return {
    type: 4,
    file_item: {
      media,
      file_name: filename || 'file.bin',
      len: String(rawSize ?? encSize),
    },
  };
}

export function extractTextFromMessage(msg) {
  const items = Array.isArray(msg?.item_list) ? msg.item_list : [];
  const parts = [];
  for (const it of items) {
    if (it && it.type === 1 && it.text_item && it.text_item.text) {
      parts.push(String(it.text_item.text));
    } else if (it && it.text_item && it.text_item.text) {
      parts.push(String(it.text_item.text));
    }
  }
  return parts.join('\n').trim();
}

function splitChunks(text, maxLen = 1800) {
  const s = String(text || '');
  if (s.length <= maxLen) return [s];
  const out = [];
  for (let i = 0; i < s.length; i += maxLen) {
    out.push(s.slice(i, i + maxLen));
  }
  return out;
}

function safeName(name) {
  const s = String(name || 'wx');
  const ascii = s.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  if (ascii && ascii === s) return ascii;
  const h = crypto.createHash('sha1').update(s).digest('hex').slice(0, 8);
  return `${ascii || 'wx'}_${h}`;
}

function trimMap(map, maxSize = 1000) {
  while (map.size > maxSize) {
    const first = map.keys().next().value;
    map.delete(first);
  }
}

export function createWeixinIlinkRuntime(botCfg, { logDir, logEvent, expandHome, onMessage }) {
  const tokenFile = expandHome(botCfg.tokenFile);
  if (!tokenFile || !fs.existsSync(tokenFile)) {
    throw new Error(`weixin_ilink tokenFile not found for bot=${botCfg.name}: ${botCfg.tokenFile || ''}`);
  }
  const creds = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  const botToken = creds.bot_token;
  if (!botToken) {
    throw new Error(`weixin_ilink tokenFile missing bot_token for bot=${botCfg.name}`);
  }
  const baseUrl = String(creds.baseurl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const cdnBaseUrl = String(botCfg.cdnBaseUrl || DEFAULT_CDN_BASE_URL).replace(/\/+$/, '');
  const statePath = botCfg.stateFile
    ? expandHome(botCfg.stateFile)
    : path.join(logDir, `wx-${safeName(botCfg.stateKey || botCfg.bindAccount || botCfg.name)}-state.json`);

  let cursor = '';
  const contextTokens = new Map();
  const msgToSender = new Map();
  let stopped = false;

  function loadWxState() {
    try {
      if (!fs.existsSync(statePath)) return;
      const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (typeof st.cursor === 'string') cursor = st.cursor;
      if (st.contextTokens && typeof st.contextTokens === 'object') {
        for (const [k, v] of Object.entries(st.contextTokens)) {
          if (typeof v === 'string' && v) contextTokens.set(k, v);
        }
      }
    } catch {
      // ignore corrupt state
    }
  }

  function saveWxState() {
    try {
      const payload = {
        updatedAt: new Date().toISOString(),
        cursor,
        contextTokens: Object.fromEntries(contextTokens.entries()),
      };
      const tmp = `${statePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, statePath);
    } catch (err) {
      logEvent('wx_state_save_error', { bot: botCfg.name, error: err.message });
    }
  }

  async function postJson(endpoint, body, timeoutMs = 45000) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      // 微信 iLink 直连腾讯域名，不走 museProxy
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: buildHeaders(botToken),
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
    }
  }

  async function sendPayload(toUserId, contextToken, itemList) {
    const clientId = crypto.randomUUID();
    const msg = {
      to_user_id: toUserId,
      client_id: clientId,
      message_type: 2,
      message_state: 2,
      item_list: itemList,
    };
    if (contextToken) msg.context_token = contextToken;
    const data = await postJson('/ilink/bot/sendmessage', {
      msg,
      base_info: { channel_version: CHANNEL_VERSION },
    }, 30000);
    if (data && data.ret !== undefined && data.ret !== 0) {
      throw new Error(`sendmessage ret=${data.ret} errmsg=${data.errmsg || ''}`);
    }
    return { clientId, data };
  }

  async function replyText(messageId, text) {
    const toUserId = msgToSender.get(messageId) || '';
    if (!toUserId) {
      logEvent('wx_reply_error', { bot: botCfg.name, messageId, error: 'missing sender mapping' });
      return;
    }
    const ctxTok = contextTokens.get(toUserId) || '';
    const chunks = splitChunks(text, 1800);
    for (let i = 0; i < chunks.length; i++) {
      try {
        const res = await sendPayload(toUserId, ctxTok, [
          { type: 1, text_item: { text: chunks[i] } },
        ]);
        logEvent('wx_reply_sent', {
          bot: botCfg.name,
          messageId,
          clientId: res.clientId,
          part: `${i + 1}/${chunks.length}`,
          textLen: chunks[i].length,
          textPreview: chunks[i].replace(/\s+/g, ' ').slice(0, 120),
        });
      } catch (err) {
        logEvent('wx_reply_error', { bot: botCfg.name, messageId, error: err.message });
      }
    }
  }

  async function replyMedia(messageId, item, attIdx = 0) {
    const toUserId = msgToSender.get(messageId) || '';
    if (!toUserId) {
      throw new Error(`missing sender mapping for messageId=${messageId}`);
    }
    if (!item || !item.path || !fs.existsSync(item.path)) {
      throw new Error(`media missing: ${item?.path || ''}`);
    }
    const ctxTok = contextTokens.get(toUserId) || '';
    const rawBuf = fs.readFileSync(item.path);
    const rawsize = rawBuf.length;
    const rawfilemd5 = crypto.createHash('md5').update(rawBuf).digest('hex');
    const aesKey = crypto.randomBytes(16);
    const aesKeyHex = aesKey.toString('hex');
    const encBuf = encryptAes128Ecb(rawBuf, aesKey);
    const filekey = crypto.randomBytes(16).toString('hex');
    const kind = item.type === 'image' ? 'image' : item.type === 'video' ? 'video' : 'file';
    const mediaType = kind === 'image' ? 1 : kind === 'video' ? 2 : 3;
    const fname = path.basename(item.path);

    const upMeta = await postJson('/ilink/bot/getuploadurl', {
      filekey,
      media_type: mediaType,
      to_user_id: toUserId,
      rawsize,
      rawfilemd5,
      filesize: encBuf.length,
      no_need_thumb: true,
      aeskey: aesKeyHex,
      base_info: { channel_version: CHANNEL_VERSION },
    }, 30000);

    if (upMeta && upMeta.ret !== undefined && upMeta.ret !== 0) {
      throw new Error(`getuploadurl ret=${upMeta.ret} errmsg=${upMeta.errmsg || ''}`);
    }
    const uploadUrl = upMeta.upload_full_url || (
      upMeta.upload_param
        ? `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(upMeta.upload_param)}&filekey=${encodeURIComponent(filekey)}`
        : ''
    );
    if (!uploadUrl) {
      throw new Error(`getuploadurl missing upload_param/upload_full_url`);
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 90000);
    let encParam = '';
    try {
      const cdnRes = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(encBuf.length),
        },
        body: encBuf,
        signal: ac.signal,
      });
      encParam = cdnRes.headers.get('x-encrypted-param') || '';
      if (!cdnRes.ok || !encParam) {
        const bodyTxt = await cdnRes.text().catch(() => '');
        throw new Error(`cdn upload failed: status=${cdnRes.status} hasEncParam=${!!encParam} body=${bodyTxt.slice(0, 160)}`);
      }
    } finally {
      clearTimeout(timer);
    }

    const msgItem = buildMediaItem({
      kind,
      encryptedQueryParam: encParam,
      aesKeyHex,
      encSize: encBuf.length,
      rawSize: rawsize,
      filename: fname,
    });
    const sent = await sendPayload(toUserId, ctxTok, [msgItem]);
    return {
      sentMessageId: sent.clientId,
      msgType: kind,
      attIdx,
      rawsize,
      encSize: encBuf.length,
    };
  }

  async function pollLoop() {
    let backoffMs = 1000;
    logEvent('wx_client_ready', {
      bot: botCfg.name,
      mode: botCfg.mode,
      bindAccount: botCfg.bindAccount,
      ilinkBotId: creds.ilink_bot_id || null,
      baseurl: baseUrl,
      hasCursor: !!cursor,
    });

    while (!stopped) {
      try {
        const data = await postJson('/ilink/bot/getupdates', {
          get_updates_buf: cursor,
          base_info: { channel_version: CHANNEL_VERSION },
        }, 45000);

        if (data && data.ret !== undefined && data.ret !== 0) {
          if (data.ret === -14) {
            logEvent('wx_token_expired', { bot: botCfg.name, ret: data.ret, errmsg: data.errmsg || '' });
            await new Promise((r) => setTimeout(r, 60000));
            continue;
          }
          logEvent('wx_getupdates_error', { bot: botCfg.name, ret: data.ret, errmsg: data.errmsg || '' });
          await new Promise((r) => setTimeout(r, Math.min(backoffMs, 10000)));
          backoffMs = Math.min(backoffMs * 2, 10000);
          continue;
        }

        backoffMs = 1000;
        if (typeof data?.get_updates_buf === 'string' && data.get_updates_buf !== cursor) {
          cursor = data.get_updates_buf;
          saveWxState();
        }

        const msgs = Array.isArray(data?.msgs) ? data.msgs : [];
        for (const m of msgs) {
          if (!m || m.message_type !== 1) continue; // only user inbound messages
          const senderId = String(m.from_user_id || '');
          const messageId = String(m.message_id || m.seq || `${senderId}:${m.create_time_ms || Date.now()}`);
          if (senderId && m.context_token) {
            contextTokens.set(senderId, String(m.context_token));
            trimMap(contextTokens, 500);
            saveWxState();
          }
          if (senderId) {
            msgToSender.set(messageId, senderId);
            trimMap(msgToSender, 1000);
          }
          const rawText = extractTextFromMessage(m);
          if (!rawText) continue;
          Promise.resolve(onMessage({
            senderId,
            messageId,
            chatType: 'p2p',
            rawText,
          })).catch((err) => logEvent('handle_message_error', { bot: botCfg.name, error: err.message }));
        }
      } catch (err) {
        if (err && err.name === 'AbortError') continue;
        logEvent('wx_poll_error', { bot: botCfg.name, error: err.message });
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 10000);
      }
    }
  }

  loadWxState();
  logEvent('bot_starting', {
    bot: botCfg.name,
    channel: 'weixin_ilink',
    mode: botCfg.mode,
    bindAccount: botCfg.bindAccount,
    ilinkBotId: creds.ilink_bot_id || null,
  });
  pollLoop().catch((err) => logEvent('wx_poll_fatal', { bot: botCfg.name, error: err.message }));

  return {
    botCfg,
    replyText,
    replyMedia,
    stop: () => { stopped = true; },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain && process.argv.includes('--self-test')) {
  const key = crypto.randomBytes(16);
  const keyHex = key.toString('hex');
  const sample = Buffer.from('hello-wechat-ilink-video-test');
  const enc = encryptAes128Ecb(sample, key);
  const dec = decryptAes128Ecb(enc, key);
  const textPayload = buildTextSendPayload({
    toUserId: 'u@im.wechat',
    clientId: 'cid-1',
    contextToken: 'ctx-1',
    text: 'hi',
  });
  const vidItem = buildMediaItem({
    kind: 'video',
    encryptedQueryParam: 'eqp',
    aesKeyHex: keyHex,
    encSize: enc.length,
    rawSize: sample.length,
    filename: 'a.mp4',
  });
  const imgItem = buildMediaItem({
    kind: 'image',
    encryptedQueryParam: 'eqp2',
    aesKeyHex: keyHex,
    encSize: enc.length,
    rawSize: sample.length,
    filename: 'a.png',
  });
  const tests = [
    dec.equals(sample),
    enc.length === Math.ceil((sample.length + 1) / 16) * 16,
    textPayload.msg.context_token === 'ctx-1' && textPayload.msg.item_list[0].text_item.text === 'hi',
    vidItem.type === 5 && vidItem.video_item.media.encrypt_type === 1,
    Buffer.from(vidItem.video_item.media.aes_key, 'base64').toString('utf8') === keyHex,
    imgItem.type === 2 && imgItem.image_item.mid_size === enc.length,
    extractTextFromMessage({ item_list: [{ type: 1, text_item: { text: ' 测试 ' } }] }) === '测试',
    splitChunks('a'.repeat(4000), 1800).length === 3,
    safeName('botA') !== safeName('botB'),
    safeName('bot_alpha') === 'bot_alpha',
  ];
  const bad = tests.filter((x) => !x).length;
  console.log(bad === 0 ? `[weixin-ilink self-test] ALL PASSED (${tests.length}/${tests.length})` : `[weixin-ilink self-test] FAILED (${bad})`);
  process.exit(bad === 0 ? 0 : 1);
}
