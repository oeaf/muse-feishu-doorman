'use strict';
/**
 * muse-chat.cjs — Multiplexed Noise XX WebSocket chat + media fetcher (hatch-web).
 * Runs with cwd = MuseAutoApprove repo dir and MUSE_DATA_DIR / MUSE_LOG_DIR / MUSE_PROXY env vars.
 *
 * Stdin: JSON payload { prompt, expect?, waitMs?, graceMs?, mediaDir?, maxMedia?, accountId? }
 *   OR plain text prompt (fallback).
 * Stdout: single JSON line { ok, node_id, reply, media, mediaErrors, timedOut, elapsedMs, via }
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REFUSAL_HINTS = [
  '安全检查', '内容审核', '拦截', '拦下', '没能生成', '未能生成',
  '无法生成', '不能生成', '没办法生成', '拒绝生成', '无法满足', '违规',
  '违反', '敏感', '不符合', 'safety', 'blocked', 'policy',
  'inappropriate', 'violat', 'refus', "can't generate", 'cannot generate',
];

const PROGRESS_HINTS = [
  '正在生成', '正在制作', '正在渲染', '正在处理', '开始生成', '马上去做',
  '去生成', '好了就发', '完成后发', '做好了发', '生成好发', '生成完发',
  '稍等', '等一下', '请稍候', '马上就好', '马上发', 'generating',
  'rendering', 'working on it', "i'll send", 'will send', 'once ready',
];

function normalizeMediaPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return null;
  const p = rawPath.trim();
  let remote = null;
  let uri = null;
  if (p.startsWith('sandbox://')) {
    remote = p.slice('sandbox://'.length);
    uri = p;
  } else if (p.startsWith('workspace/')) {
    remote = p;
    uri = 'sandbox://' + p;
  } else {
    return null;
  }
  if (remote.startsWith('workspace/user/')) return null;
  if (remote.includes('..')) return null;
  return { uri, remote };
}

function extractMediaCandidates(value, output = []) {
  if (Array.isArray(value)) {
    for (const child of value) extractMediaCandidates(child, output);
    return output;
  }
  if (!value || typeof value !== 'object') return output;

  let cur = value;
  if (typeof cur.metadata === 'string' && cur.metadata.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(cur.metadata);
      if (parsed && typeof parsed === 'object') {
        cur = { ...cur, metadata: parsed };
        extractMediaCandidates(parsed, output);
      }
    } catch {
      // ignore invalid metadata JSON
    }
  }

  const candidatePath = cur.path || cur.uri || cur.image_path || cur.video_path;
  let norm = typeof candidatePath === 'string' ? normalizeMediaPath(candidatePath) : null;
  let resObj = cur;
  if (!norm && cur.metadata && typeof cur.metadata === 'object' && !Array.isArray(cur.metadata)) {
    const meta = cur.metadata;
    norm = normalizeMediaPath(meta.path || meta.uri);
    if (norm) {
      resObj = {
        ...cur,
        path: norm.uri,
        mime: cur.mime || cur.mime_type || meta.mime_type,
        mime_type: cur.mime_type || meta.mime_type,
        width: cur.width || meta.width,
        height: cur.height || meta.height,
        byte_len: cur.byte_len || meta.byte_len || meta.size_bytes,
      };
    }
  }
  if (norm) {
    const resource = { ...resObj, path: norm.uri };
    if (!output.some((item) => item.resource && item.resource.path === norm.uri)) {
      output.push({ resource });
    }
  }

  for (const [k, child] of Object.entries(cur)) {
    if (k === 'request' || k === 'data_base64') continue;
    extractMediaCandidates(child, output);
  }
  return output;
}

function resourceKind(resource) {
  const mime = String(resource?.mime || resource?.mime_type || '').toLowerCase();
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('image/')) return 'image';
  const p = String(resource?.path || resource?.uri || resource?.image_path || resource?.video_path || '').toLowerCase();
  const ext = path.extname(p);
  if (['.mp4', '.webm', '.mov'].includes(ext)) return 'video';
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return 'image';
  return 'file';
}

function payloadDeviceId(payload) {
  const ctx = payload && payload.chat_context;
  if (ctx && typeof ctx === 'object' && ctx.device_id) {
    return String(ctx.device_id);
  }
  return null;
}

function transcriptText(payload) {
  const parts = [];
  const messages = payload?.transcript?.messages;
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (!Array.isArray(msg?.content)) continue;
      for (const part of msg.content) {
        if (part && part.type === 'text' && part.text) {
          parts.push(String(part.text));
        }
      }
    }
  }
  if (parts.length > 0) return parts.join('').trim();
  const fallback = payload?.content || payload?.display_text || '';
  return String(fallback || '').trim();
}

function cleanReply(text) {
  return String(text || '').replace(/\[\[hatch_widget:[^\]]+\]\]/g, '').trim();
}

function looksLikeRefusal(text) {
  const s = String(text || '').toLowerCase();
  if (!s) return false;
  return REFUSAL_HINTS.some((h) => s.includes(h.toLowerCase()));
}

function looksLikeProgress(text) {
  const s = String(text || '').toLowerCase();
  if (!s) return false;
  return PROGRESS_HINTS.some((h) => s.includes(h.toLowerCase()));
}

function shouldWaitPastGrace(expect, matchedCount, text) {
  if (!expect || matchedCount > 0) return false;
  if (looksLikeRefusal(text)) return false;
  return looksLikeProgress(text);
}

function safeFilename(remotePath, accountId, idx) {
  const base = path.basename(remotePath || `media_${idx}.bin`).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
  const clean = base || `media_${idx}.bin`;
  const tag = String(accountId || 'acc').replace(/[^A-Za-z0-9_-]+/g, '_');
  return `${Date.now()}_${tag}_${idx}_${clean}`;
}

function pickMatchingMedia(candidates, expect, maxMedia) {
  const videos = [];
  const images = [];
  const others = [];
  for (const c of candidates) {
    const res = c.resource;
    const kind = resourceKind(res);
    if (kind === 'video') videos.push(res);
    else if (kind === 'image') images.push(res);
    else others.push(res);
  }
  if (expect === 'video') return videos.slice(0, maxMedia);
  if (expect === 'image') return images.slice(0, maxMedia);
  // General chat: prioritize videos, then images, then other files
  return [...videos, ...images, ...others].slice(0, maxMedia);
}

class NoiseMux {
  constructor(conn, te) {
    this.conn = conn;
    this.te = te;
    this.handlers = new Map();
    this.closed = false;
    this.closeReason = null;

    conn.ws.onmessage = (ev) => {
      let bytes = null;
      if (ev.data instanceof ArrayBuffer) bytes = new Uint8Array(ev.data);
      else if (ArrayBuffer.isView(ev.data)) bytes = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength);
      else return;
      let msg = null;
      try {
        msg = conn.transport.decryptFrame(bytes);
      } catch (err) {
        this.failAll(err);
        return;
      }
      if (!msg) return;
      const key = msg.streamId.toString();
      const h = this.handlers.get(key);
      if (!h) return;
      if (msg.type === 'response') {
        if (h.onResponse) h.onResponse(msg);
        if (msg.endBody) {
          this.handlers.delete(key);
          if (h.onEnd) h.onEnd();
        }
      } else if (msg.type === 'bodyChunk') {
        if (h.onChunk) h.onChunk(Buffer.from(msg.data || []));
        if (msg.endBody) {
          this.handlers.delete(key);
          if (h.onEnd) h.onEnd();
        }
      } else if (msg.type === 'reset') {
        this.handlers.delete(key);
        if (h.onReset) h.onReset(new Error('stream reset by daemon'));
      }
    };

    conn.ws.onclose = () => {
      this.closed = true;
      this.closeReason = this.closeReason || new Error('ws closed');
      this.failAll(this.closeReason);
    };

    conn.ws.onerror = () => {
      this.closeReason = new Error('ws error');
    };
  }

  failAll(err) {
    for (const [, h] of this.handlers.entries()) {
      if (h.onReset) h.onReset(err);
    }
    this.handlers.clear();
  }

  async openStream(method, reqPath, bodyObj, handler) {
    if (this.closed) throw this.closeReason || new Error('ws already closed');
    const headers = [
      { key: 'x-request-id', value: crypto.randomUUID() },
      { key: 'x-app-id', value: 'hatch-web' },
      { key: 'Accept-Language', value: 'zh-CN' },
      { key: 'Accept-Encoding', value: 'identity' },
    ];
    let body = new Uint8Array(0);
    if (bodyObj !== null && bodyObj !== undefined) {
      headers.unshift({ key: 'Content-Type', value: 'application/json' });
      body = this.te.encode(JSON.stringify(bodyObj));
    }
    const { streamId, frames } = await this.conn.transport.encryptHttpRequest({
      httpMethod: method,
      path: reqPath,
      body,
      service: 'daemon',
      headers,
    });
    const key = streamId.toString();
    this.handlers.set(key, handler);
    for (const f of frames) this.conn.ws.send(f);
    return key;
  }

  async requestJson(method, reqPath, bodyObj, timeoutMs = 60000) {
    return await new Promise((resolve, reject) => {
      let status = 0;
      const chunks = [];
      let streamKey = null;
      const timer = setTimeout(() => {
        if (streamKey) this.handlers.delete(streamKey);
        reject(new Error(`RPC timeout: ${method} ${reqPath} (${timeoutMs}ms)`));
      }, timeoutMs);

      const finish = (err) => {
        clearTimeout(timer);
        if (err) {
          reject(err);
          return;
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch { /* non-json */ }
        resolve({ status, raw, json });
      };

      this.openStream(method, reqPath, bodyObj, {
        onResponse: (msg) => {
          status = msg.status || 200;
          if (msg.body && msg.body.length) chunks.push(Buffer.from(msg.body));
        },
        onChunk: (buf) => {
          if (buf && buf.length) chunks.push(buf);
        },
        onEnd: () => finish(null),
        onReset: (err) => finish(err),
      }).then((k) => { streamKey = k; }).catch((err) => finish(err));
    });
  }

  async subscribe(onEvent, timeoutMs = 30000) {
    return await new Promise((resolve, reject) => {
      let status = 0;
      let pendingBuf = Buffer.alloc(0);
      let acked = false;
      const timer = setTimeout(() => {
        if (!acked) reject(new Error('chat.subscribe timeout'));
      }, timeoutMs);

      const processBuffer = () => {
        let nlIdx = pendingBuf.indexOf(0x0a);
        while (nlIdx !== -1) {
          const line = pendingBuf.subarray(0, nlIdx).toString('utf8').trim();
          pendingBuf = pendingBuf.subarray(nlIdx + 1);
          if (line) {
            let parsed = null;
            try { parsed = JSON.parse(line); } catch { /* ignore malformed line */ }
            if (parsed) {
              if (!acked) {
                acked = true;
                clearTimeout(timer);
                if (parsed.status !== 'ok') {
                  reject(new Error(`chat.subscribe rejected: ${line.slice(0, 200)}`));
                  return;
                }
                resolve(parsed);
              } else {
                onEvent(parsed);
              }
            }
          }
          nlIdx = pendingBuf.indexOf(0x0a);
        }
      };

      this.openStream(
        'POST',
        '/chat/subscribe',
        { after_stream_seq: 0, after_chat_event_seq: 0, capabilities: [] },
        {
          onResponse: (msg) => {
            status = msg.status || 0;
            if (status !== 200 && !acked) {
              acked = true;
              clearTimeout(timer);
              reject(new Error(`chat.subscribe HTTP ${status}`));
              return;
            }
            if (msg.body && msg.body.length) {
              pendingBuf = Buffer.concat([pendingBuf, Buffer.from(msg.body)]);
              processBuffer();
            }
          },
          onChunk: (buf) => {
            if (buf && buf.length) {
              pendingBuf = Buffer.concat([pendingBuf, buf]);
              processBuffer();
            }
          },
          onEnd: () => {
            if (!acked) {
              acked = true;
              clearTimeout(timer);
              reject(new Error('chat.subscribe ended before ack'));
            }
          },
          onReset: (err) => {
            if (!acked) {
              acked = true;
              clearTimeout(timer);
              reject(err);
            }
          },
        }
      ).catch((err) => {
        if (!acked) {
          acked = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }
}

async function downloadSandboxFile(mux, sandboxUri) {
  const remotePath = String(sandboxUri || '').replace(/^sandbox:\/\//, '');
  if (!remotePath || remotePath.includes('..')) {
    throw new Error(`Invalid sandbox path: ${sandboxUri}`);
  }
  const chunks = [];
  let offset = 0;
  const chunkSize = 1048576; // 1MB
  while (true) {
    const resp = await mux.requestJson('POST', '/fs/read', {
      path: remotePath,
      offset,
      len: chunkSize,
    }, 60000);
    if (resp.status !== 200) {
      throw new Error(`fs.read HTTP ${resp.status}`);
    }
    const result = (resp.json && resp.json.result) ? resp.json.result : resp.json;
    if (!result || typeof result.data_base64 !== 'string') {
      throw new Error('fs.read missing data_base64');
    }
    const buf = Buffer.from(result.data_base64, 'base64');
    if (result.len !== undefined && buf.length !== result.len) {
      throw new Error(`fs.read length mismatch: expected ${result.len}, got ${buf.length}`);
    }
    chunks.push(buf);
    if (result.eof) break;
    if (buf.length === 0) throw new Error('fs.read returned zero-length non-EOF chunk');
    offset += buf.length;
  }
  return Buffer.concat(chunks);
}

async function runChat(opts) {
  const start = Date.now();
  const prompt = String(opts.prompt || '').trim();
  if (!prompt) throw new Error('empty prompt');
  const expect = opts.expect || null; // 'video' | 'image' | null
  const waitMs = Number(opts.waitMs || (expect === 'video' ? 240000 : expect === 'image' ? 120000 : 90000));
  const graceMs = Number(opts.graceMs || (expect === 'video' ? 90000 : expect === 'image' ? 25000 : 4000));
  const maxMedia = Number(opts.maxMedia || 3);
  const mediaDir = opts.mediaDir || path.join(process.env.MUSE_LOG_DIR || process.cwd(), 'media');
  const accountId = opts.accountId || 'acc';

  const { connect } = require(path.join(process.cwd(), 'work', 'muse-rpc.cjs'));
  const { te } = require(path.join(process.cwd(), 'work', 'muse-noise.cjs'));

  const conn = await connect();
  const mux = new NoiseMux(conn, te);
  const nodeId = crypto.randomUUID();
  const seenSeq = new Set();
  const textParts = [];
  const candidates = [];
  let doneAt = null;
  let doneText = '';
  let presentationReadyAt = null;
  let firstMatchedAt = null;
  let fatalErr = null;
  let wakeLoop = null;
  const diag = {
    doneCount: 0,
    presentationCount: 0,
    candidateCount: 0,
    otherDeviceMediaCount: 0,
    otherDeviceMedia: [],
    nullDeviceMediaCount: 0,
    exitReason: null,
  };
  const nudge = () => { if (wakeLoop) { const fn = wakeLoop; wakeLoop = null; fn(); } };

  try {
    await mux.subscribe((event) => {
      if (!event || typeof event !== 'object') return;
      const seq = event.seq;
      if (seq !== undefined && seq !== null) {
        if (seenSeq.has(seq)) return;
        seenSeq.add(seq);
      }
      const name = event.event || event.type;
      const payload = event.payload;
      if (name === 'res' || !payload || typeof payload !== 'object') return;
      const devId = payloadDeviceId(payload);
      const ours = devId === nodeId;
      if (!ours) {
        if (
          name === 'delta.presentation' ||
          name === 'delta.message_done' ||
          name === 'delta.tool_done' ||
          name === 'delta.placeholder'
        ) {
          const otherCands = extractMediaCandidates(payload, []);
          if (otherCands.length > 0) {
            if (devId === null) diag.nullDeviceMediaCount += otherCands.length;
            else diag.otherDeviceMediaCount += otherCands.length;
            if (diag.otherDeviceMedia.length < 10) {
              diag.otherDeviceMedia.push({
                event: name,
                devId: devId || null,
                count: otherCands.length,
                paths: otherCands.map((c) => c.resource?.path).filter(Boolean).slice(0, 3),
              });
            }
          }
        }
        return;
      }

      if (name === 'delta.text_append') {
        if (payload.text) {
          textParts.push(String(payload.text));
          nudge();
        }
        return;
      }

      if (
        name === 'delta.presentation' ||
        name === 'delta.message_done' ||
        name === 'delta.tool_done' ||
        name === 'delta.placeholder'
      ) {
        const before = candidates.length;
        extractMediaCandidates(payload, candidates);
        diag.candidateCount = candidates.length;
        if (name === 'delta.presentation') diag.presentationCount += 1;
        if (name === 'delta.presentation' && candidates.length > before) {
          presentationReadyAt = presentationReadyAt || Date.now();
          nudge();
        }
      }

      if (name === 'delta.message_done') {
        const status = payload.status;
        if (status && status !== 'completed') {
          fatalErr = new Error(`Muse generation failed: ${status}`);
          nudge();
          return;
        }
        diag.doneCount += 1;
        doneAt = doneAt || Date.now();
        const t = transcriptText(payload);
        if (t) doneText = t;
        nudge();
        return;
      }

      if (name === 'delta.message_removed') {
        fatalErr = new Error('Muse removed the generation before completion');
        nudge();
      }
    }, 30000);

    const chatBody = {
      items: [{ type: 'text', text: prompt }],
      node_id: nodeId,
      capabilities: {},
    };
    const sent = await mux.requestJson('POST', '/chat/stream', chatBody, 60000);
    if (sent.status !== 200) {
      throw new Error(`chat.stream HTTP ${sent.status}: ${String(sent.raw || '').slice(0, 200)}`);
    }

    const deadline = start + waitMs;
    let timedOut = false;

    while (true) {
      if (fatalErr) throw fatalErr;
      const now = Date.now();
      const matched = pickMatchingMedia(candidates, expect, maxMedia);
      const anyMedia = candidates.length > 0;
      const currentText = cleanReply(textParts.join('') || doneText);

      // Expected media arrived and settled briefly
      if (expect && matched.length > 0) {
        firstMatchedAt = firstMatchedAt || now;
        const refAt = presentationReadyAt || firstMatchedAt;
        if (now - refAt >= 2000) {
          diag.exitReason = 'media_ready';
          break;
        }
      }

      // Refusal with no media -> stop early
      if (expect && matched.length === 0 && doneAt !== null && looksLikeRefusal(currentText)) {
        diag.exitReason = 'refusal';
        break;
      }

      // Message done: keep waiting up to deadline if this is an interim progress ack for expected media
      if (doneAt !== null && !shouldWaitPastGrace(expect, matched.length, currentText)) {
        const waitMore = expect ? graceMs : (anyMedia ? 2000 : graceMs);
        if (now - doneAt >= waitMore) {
          diag.exitReason = 'done_grace';
          break;
        }
      }

      if (now >= deadline || mux.closed) {
        diag.exitReason = mux.closed ? 'ws_closed' : 'deadline';
        if (!currentText && matched.length === 0) timedOut = true;
        break;
      }

      await new Promise((resolve) => {
        const t = setTimeout(() => { wakeLoop = null; resolve(); }, 500);
        wakeLoop = () => { clearTimeout(t); resolve(); };
      });
    }

    const reply = cleanReply(textParts.join('') || doneText) || null;
    const toDownload = pickMatchingMedia(candidates, expect, maxMedia);
    const media = [];
    const mediaErrors = [];

    if (toDownload.length > 0) {
      fs.mkdirSync(mediaDir, { recursive: true });
      for (let i = 0; i < toDownload.length; i++) {
        const resObj = toDownload[i];
        const uri = String(resObj.path || '');
        const kind = resourceKind(resObj);
        try {
          const buf = await downloadSandboxFile(mux, uri);
          const remote = uri.replace(/^sandbox:\/\//, '');
          const fname = safeFilename(remote, accountId, i + 1);
          const localPath = path.join(mediaDir, fname);
          fs.writeFileSync(localPath, buf);
          media.push({
            type: kind,
            path: localPath,
            filename: fname,
            sandboxUri: uri,
            mime: resObj.mime || resObj.mime_type || (kind === 'video' ? 'video/mp4' : 'application/octet-stream'),
            sizeBytes: buf.length,
          });
        } catch (err) {
          mediaErrors.push({ sandboxUri: uri, type: kind, error: err.message });
        }
      }
    }

    return {
      ok: true,
      node_id: nodeId,
      expect,
      reply,
      media,
      mediaErrors,
      timedOut,
      elapsedMs: Date.now() - start,
      via: 'hatch-web.subscribe+fs.read',
      diag,
    };
  } finally {
    try { conn.ws.close(); } catch { /* ignore */ }
  }
}

if (process.argv.includes('--self-test')) {
  const sample = {
    chat_context: { device_id: 'node-123' },
    data: {
      metadata: JSON.stringify({ path: 'workspace/out/cat.mp4', mime_type: 'video/mp4', size_bytes: 1234 }),
    },
    nested: [
      { path: 'sandbox://workspace/user/files/ignore.png', mime_type: 'image/png' },
      { path: 'sandbox://workspace/out/cover.png', mime_type: 'image/png' },
    ],
  };
  const cands = extractMediaCandidates(sample, []);
  const tests = [
    payloadDeviceId(sample) === 'node-123',
    cands.length === 2,
    resourceKind(cands[0].resource) === 'video',
    pickMatchingMedia(cands, 'video', 3).length === 1,
    pickMatchingMedia(cands, null, 3)[0].path.endsWith('cat.mp4'),
    normalizeMediaPath('workspace/../etc/passwd') === null,
    normalizeMediaPath('sandbox://workspace/user/files/a.png') === null,
    looksLikeRefusal('抱歉，内容审核拦截，无法生成') === true,
    cleanReply('好了 [[hatch_widget:abc]]') === '好了',
    looksLikeProgress('好，正在生成3秒兔子奔跑的视频，好了就发给你') === true,
    looksLikeProgress('抱歉，内容审核拦截，无法生成') === false,
    shouldWaitPastGrace('video', 0, '好，正在生成3秒兔子奔跑的视频，好了就发给你') === true,
    shouldWaitPastGrace('video', 1, '好，正在生成3秒兔子奔跑的视频，好了就发给你') === false,
    shouldWaitPastGrace('video', 0, '抱歉，无法生成') === false,
    shouldWaitPastGrace(null, 0, '正在生成中') === false,
  ];
  const bad = tests.filter((x) => !x).length;
  console.log(bad === 0 ? `[muse-chat self-test] ALL PASSED (${tests.length}/${tests.length})` : `[muse-chat self-test] FAILED (${bad})`);
  process.exit(bad === 0 ? 0 : 1);
}

(async () => {
  const raw = fs.readFileSync(0, 'utf8').trim();
  let opts;
  try {
    opts = JSON.parse(raw);
    if (!opts || typeof opts !== 'object' || typeof opts.prompt !== 'string') {
      opts = { prompt: raw };
    }
  } catch {
    opts = { prompt: raw };
  }
  const result = await runChat(opts);
  console.log(JSON.stringify(result));
})().catch((err) => {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
});
