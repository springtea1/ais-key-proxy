import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = __dirname;
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const PUBLIC_DIR = path.join(DATA_DIR, 'public');

const DEFAULT_CONFIG = {
  port: 8866,
  host: '0.0.0.0',
  accessToken: '',
  upstreamBaseUrl: 'https://generativelanguage.googleapis.com',
  upstreamProxy: process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '',
  cooldownSeconds: 60,
  maxRetries: 4,
  strategy: 'round_robin',
  keys: []
};

const PRESET_MODELS = [
  { id: 'gemini-4-hydrogen', owned_by: 'google' },
  { id: 'gemini-4-neon', owned_by: 'google' },
  { id: 'gemini-4-carbon', owned_by: 'google' },
  { id: 'gemini-4-argon', owned_by: 'google' },
  { id: 'gemini-3.8-flash', owned_by: 'google' }
];

const MODEL_PRIORITY = PRESET_MODELS.map((m) => m.id);
const NON_CHAT_MODEL_RE = /(-tts\b|-image\b|nano-banana|^lyria-|-transcribe|transcribe-|-robotics|computer-use|-omni-|deep-research|antigravity-preview|customtools|embedding|aqa|imagen|veo)/i;
const LEGACY_MODEL_RE = /^(gemini-(1(\.\d+)?|2(\.\d+)?|3(\.[0-7])?)(-|$)|gemini-(pro|flash|flash-lite)-latest$|gemma-)/i;

let modelCache = {
  fetchedAt: 0,
  allModels: [],
  practicalModels: []
};
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;

function isPracticalChatModel(id) {
  return Boolean(id) && !NON_CHAT_MODEL_RE.test(id) && !LEGACY_MODEL_RE.test(id);
}

function sortModelIds(ids) {
  const unique = Array.from(new Set([...MODEL_PRIORITY, ...ids.filter(Boolean)]));
  const rank = (id) => {
    const idx = MODEL_PRIORITY.indexOf(id);
    if (idx !== -1) return idx;
    if (isPracticalChatModel(id)) return 1000;
    if (!NON_CHAT_MODEL_RE.test(id)) return 1500;
    return 3000;
  };
  return unique.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
}

let modelRefreshing = null;

async function fetchModelsFromUpstream(forceRefresh = false) {
  const now = Date.now();
  const isFresh = modelCache.allModels.length > 0 && (now - modelCache.fetchedAt) < MODEL_CACHE_TTL_MS;
  if (!forceRefresh && isFresh) {
    return modelCache;
  }

  // 有旧缓存时先秒回旧缓存、后台静默更新，避免酒馆刷新模型列表卡超时
  if (!forceRefresh && modelCache.allModels.length > 0) {
    if (!modelRefreshing) {
      modelRefreshing = refreshModelsCache().finally(() => {
        modelRefreshing = null;
      });
    }
    return modelCache;
  }

  return refreshModelsCache();
}

async function refreshModelsCache() {
  const now = Date.now();
  const baseUrl = (config.upstreamBaseUrl || DEFAULT_CONFIG.upstreamBaseUrl).replace(/\/+$/, '');
  const keyObj = pickAvailableKey();

  if (keyObj) {
    try {
      const upstream = await requestUpstream(`${baseUrl}/v1beta/models?pageSize=200`, {
        method: 'GET',
        headers: { 'x-goog-api-key': keyObj.key },
        timeoutMs: 4500
      });
      if (upstream.status === 200) {
        const text = await readStreamText(upstream.stream);
        const json = JSON.parse(text);
        if (Array.isArray(json.models) && json.models.length > 0) {
          const rawIds = json.models
            .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
            .map((m) => String(m.name || '').replace(/^models\//, ''));
          const allSorted = sortModelIds(rawIds);
          const practicalSorted = sortModelIds(rawIds.filter(isPracticalChatModel));
          modelCache = {
            fetchedAt: now,
            allModels: allSorted,
            practicalModels: practicalSorted.length > 0 ? practicalSorted : PRESET_MODELS.map((m) => m.id)
          };
          return modelCache;
        }
      }
    } catch {
      // fallback below
    }
  }

  const fallback = PRESET_MODELS.map((m) => m.id);
  if (modelCache.allModels.length > 0) return modelCache;
  return {
    fetchedAt: 0,
    allModels: fallback,
    practicalModels: fallback
  };
}

let config = loadConfig();
const modelRrIndex = new Map();
const recentLogs = [];
const MAX_LOGS = 80;

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      const merged = { ...DEFAULT_CONFIG, ...raw };
      if (!Array.isArray(merged.keys)) merged.keys = [];
      merged.keys = merged.keys.map(normalizeKeyEntry);
      return merged;
    }
  } catch (err) {
    console.error('[config] 读取失败，使用默认配置:', err.message);
  }
  saveConfigSync(DEFAULT_CONFIG);
  return structuredClone(DEFAULT_CONFIG);
}

function normalizePlainNumberMap(obj) {
  const out = {};
  if (obj && typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj)) {
      const n = Number(val || 0);
      if (Number.isFinite(n) && n > 0) out[key] = n;
    }
  }
  return out;
}

function normalizeKeyEntry(k) {
  return {
    id: k.id || crypto.randomUUID(),
    key: String(k.key || '').trim(),
    label: String(k.label || '').trim(),
    enabled: k.enabled !== false,
    status: k.status === 'invalid' ? 'invalid' : 'active',
    cooldownUntil: Number(k.cooldownUntil || 0),
    modelCooldowns: normalizePlainNumberMap(k.modelCooldowns),
    modelRequests: normalizePlainNumberMap(k.modelRequests),
    requests: Number(k.requests || 0),
    successes: Number(k.successes || 0),
    failures: Number(k.failures || 0),
    rateLimits: Number(k.rateLimits || 0),
    lastUsedAt: Number(k.lastUsedAt || 0),
    lastError: String(k.lastError || '')
  };
}

function saveConfigSync(cfg = config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

function addLog(entry) {
  recentLogs.unshift({
    id: crypto.randomUUID(),
    time: new Date().toISOString(),
    ...entry
  });
  if (recentLogs.length > MAX_LOGS) recentLogs.length = MAX_LOGS;
}

function maskKey(k) {
  if (!k || k.length < 12) return '****';
  return `${k.slice(0, 6)}...${k.slice(-4)}`;
}

function getLanIps() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        const isVirtual = /vmware|virtualbox|vbox|vethernet|wsl|docker|hyper-v|loopback|mihomo|clash|tun|utun|sing-box|tailscale|zerotier/i.test(name) || addr.address.startsWith('28.');
        ips.push({
          iface: name,
          ip: addr.address,
          virtual: isVirtual
        });
      }
    }
  }
  ips.sort((a, b) => Number(a.virtual) - Number(b.virtual));
  return ips;
}

function getModelCooldownUntil(k, modelName = '') {
  if (!modelName) return k.cooldownUntil || 0;
  return Math.max(k.cooldownUntil || 0, Number(k.modelCooldowns?.[modelName] || 0));
}

function getModelRequestCount(k, modelName = '') {
  if (!modelName) return k.requests || 0;
  return Number(k.modelRequests?.[modelName] || 0);
}

function pruneExpiredModelCooldowns(keyObj, now = Date.now()) {
  if (!keyObj.modelCooldowns || typeof keyObj.modelCooldowns !== 'object') {
    keyObj.modelCooldowns = {};
    return;
  }
  for (const [m, until] of Object.entries(keyObj.modelCooldowns)) {
    if (!until || until <= now) delete keyObj.modelCooldowns[m];
  }
}

function pickAvailableKey(excludeIds = new Set(), modelName = '') {
  const now = Date.now();
  const poolKey = modelName || '__default__';
  const candidates = config.keys.filter((k) => {
    if (!k.enabled || !k.key) return false;
    if (excludeIds.has(k.id)) return false;
    if (k.status === 'invalid') return false;
    if (getModelCooldownUntil(k, modelName) > now) return false;
    return true;
  });

  if (candidates.length === 0) return null;

  if (config.strategy === 'least_used') {
    candidates.sort((a, b) => getModelRequestCount(a, modelName) - getModelRequestCount(b, modelName));
    return candidates[0];
  }

  const curIdx = modelRrIndex.get(poolKey) || 0;
  const chosen = candidates[curIdx % candidates.length];
  modelRrIndex.set(poolKey, (curIdx + 1) % 1000000);
  return chosen;
}

function markKeyOutcome(keyObj, statusCode, errMsg = '', modelName = '') {
  const now = Date.now();
  keyObj.lastUsedAt = now;
  keyObj.requests += 1;
  if (!keyObj.modelRequests) keyObj.modelRequests = {};
  if (modelName) {
    keyObj.modelRequests[modelName] = Number(keyObj.modelRequests[modelName] || 0) + 1;
  }
  pruneExpiredModelCooldowns(keyObj, now);

  if (statusCode >= 200 && statusCode < 300) {
    keyObj.successes += 1;
    keyObj.status = 'active';
    keyObj.cooldownUntil = 0;
    if (modelName && keyObj.modelCooldowns) {
      delete keyObj.modelCooldowns[modelName];
    }
    keyObj.lastError = '';
    saveConfigSync();
    return;
  }

  keyObj.failures += 1;
  keyObj.lastError = errMsg.slice(0, 240);

  if (statusCode === 429 || statusCode === 503) {
    keyObj.rateLimits += 1;
    const until = now + Math.max(5, Number(config.cooldownSeconds || 60)) * 1000;
    if (modelName) {
      if (!keyObj.modelCooldowns) keyObj.modelCooldowns = {};
      keyObj.modelCooldowns[modelName] = until;
    } else {
      keyObj.cooldownUntil = until;
    }
  } else if (statusCode === 401 || statusCode === 403 || (statusCode === 400 && /API_KEY_INVALID|API key not valid/i.test(errMsg))) {
    keyObj.status = 'invalid';
  }
  saveConfigSync();
}

function parseProxyUrl(proxyStr) {
  if (!proxyStr || !proxyStr.trim()) return null;
  let str = proxyStr.trim();
  if (!/^https?:\/\//i.test(str)) str = `http://${str}`;
  try {
    return new URL(str);
  } catch {
    return null;
  }
}

/**
 * 原生支持直连 + HTTP CONNECT 隧道代理的请求函数，返回 { status, headers, stream }
 */
function requestUpstream(targetUrlStr, { method = 'POST', headers = {}, body = null, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const targetUrl = new URL(targetUrlStr);
    const isHttps = targetUrl.protocol === 'https:';
    const targetPort = Number(targetUrl.port || (isHttps ? 443 : 80));
    const proxyUrl = parseProxyUrl(config.upstreamProxy);

    const reqHeaders = { ...headers };
    if (body !== null && body !== undefined) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      if (!reqHeaders['content-length'] && !reqHeaders['Content-Length']) {
        reqHeaders['Content-Length'] = buf.length;
      }
    }

    const sendOverTransport = (socket = null) => {
      const lib = isHttps ? https : http;
      const opts = {
        hostname: targetUrl.hostname,
        port: targetPort,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs
      };
      if (socket) {
        opts.createConnection = () => socket;
        if (isHttps) {
          opts.servername = targetUrl.hostname;
        }
      }

      const req = lib.request(opts, (res) => {
        resolve({
          status: res.statusCode || 500,
          headers: res.headers,
          stream: res
        });
      });

      req.on('timeout', () => {
        req.destroy(new Error(`Upstream timeout after ${timeoutMs}ms`));
      });
      req.on('error', reject);

      if (body !== null && body !== undefined) {
        req.write(body);
      }
      req.end();
    };

    if (!proxyUrl) {
      sendOverTransport(null);
      return;
    }

    const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80));
    const connectHeaders = {
      Host: `${targetUrl.hostname}:${targetPort}`
    };
    if (proxyUrl.username || proxyUrl.password) {
      const auth = Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64');
      connectHeaders['Proxy-Authorization'] = `Basic ${auth}`;
    }

    const connectReq = http.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetUrl.hostname}:${targetPort}`,
      headers: connectHeaders,
      timeout: 15000
    });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      if (isHttps) {
        const tlsSocket = tls.connect({
          socket,
          servername: targetUrl.hostname
        });
        tlsSocket.on('error', reject);
        sendOverTransport(tlsSocket);
      } else {
        sendOverTransport(socket);
      }
    });

    connectReq.on('timeout', () => {
      connectReq.destroy(new Error('Proxy CONNECT timeout'));
    });
    connectReq.on('error', reject);
    connectReq.end();
  });
}

function readStreamText(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS'
  });
  res.end(payload);
}

function checkClientAuth(req, urlObj) {
  const token = (config.accessToken || '').trim();
  if (!token) return true;
  const authHeader = req.headers['authorization'] || '';
  const xGoogKey = req.headers['x-goog-api-key'] || '';
  const queryKey = urlObj.searchParams.get('key') || '';
  const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
  return bearer === token || xGoogKey === token || queryKey === token;
}

function convertDataUrlToInlineData(url) {
  const m = /^data:([^;]+);base64,(.+)$/i.exec(url || '');
  if (!m) return null;
  return {
    inlineData: {
      mimeType: m[1],
      data: m[2]
    }
  };
}

const THOUGHT_SIG_BY_CALL_ID = new Map();
const THOUGHT_SIG_BY_CALL_FP = new Map();
const MAX_THOUGHT_SIG_CACHE = 500;

function makeToolCallFingerprint(name, args) {
  let normalizedArgs = '';
  if (typeof args === 'string') {
    try {
      normalizedArgs = JSON.stringify(JSON.parse(args));
    } catch {
      normalizedArgs = args;
    }
  } else {
    normalizedArgs = JSON.stringify(args || {});
  }
  return `${name || ''}::${normalizedArgs}`;
}

function rememberThoughtSignature(callId, name, args, signature) {
  if (!signature) return;
  if (callId) {
    if (THOUGHT_SIG_BY_CALL_ID.size >= MAX_THOUGHT_SIG_CACHE) {
      const oldestKey = THOUGHT_SIG_BY_CALL_ID.keys().next().value;
      if (oldestKey) THOUGHT_SIG_BY_CALL_ID.delete(oldestKey);
    }
    THOUGHT_SIG_BY_CALL_ID.set(callId, signature);
  }
  const fp = makeToolCallFingerprint(name, args);
  if (THOUGHT_SIG_BY_CALL_FP.size >= MAX_THOUGHT_SIG_CACHE) {
    const oldestFp = THOUGHT_SIG_BY_CALL_FP.keys().next().value;
    if (oldestFp) THOUGHT_SIG_BY_CALL_FP.delete(oldestFp);
  }
  THOUGHT_SIG_BY_CALL_FP.set(fp, signature);
}

function lookupThoughtSignature(callId, name, args) {
  if (callId && THOUGHT_SIG_BY_CALL_ID.has(callId)) {
    return THOUGHT_SIG_BY_CALL_ID.get(callId);
  }
  const fp = makeToolCallFingerprint(name, args);
  if (THOUGHT_SIG_BY_CALL_FP.has(fp)) {
    return THOUGHT_SIG_BY_CALL_FP.get(fp);
  }
  return '';
}

const GEMINI_SCHEMA_ALLOWED_KEYS = new Set([
  'type',
  'format',
  'title',
  'description',
  'nullable',
  'enum',
  'maxItems',
  'minItems',
  'properties',
  'required',
  'minProperties',
  'maxProperties',
  'minLength',
  'maxLength',
  'pattern',
  'example',
  'anyOf',
  'propertyOrdering',
  'default',
  'items',
  'minimum',
  'maximum'
]);

function sanitizeGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'OBJECT', properties: {} };
  }

  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (v === undefined) continue;
    if (k === 'oneOf' && Array.isArray(v) && !schema.anyOf) {
      out.anyOf = v.map(sanitizeGeminiSchema);
      continue;
    }
    if (k === 'const' && schema.enum === undefined) {
      out.enum = [v];
      continue;
    }
    if (!GEMINI_SCHEMA_ALLOWED_KEYS.has(k)) continue;

    if (k === 'type') {
      if (Array.isArray(v)) {
        const hasNull = v.includes('null') || v.includes('NULL');
        const primary = v.find((t) => String(t).toLowerCase() !== 'null') || 'string';
        out.type = String(primary).toUpperCase();
        if (hasNull) out.nullable = true;
      } else {
        out.type = String(v).toUpperCase();
      }
      continue;
    }

    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const cleanProps = {};
      for (const [propName, propSchema] of Object.entries(v)) {
        cleanProps[propName] = sanitizeGeminiSchema(propSchema);
      }
      out.properties = cleanProps;
      continue;
    }

    if (k === 'items') {
      if (Array.isArray(v)) {
        out.items = v.length > 0 ? sanitizeGeminiSchema(v[0]) : { type: 'STRING' };
      } else if (v && typeof v === 'object') {
        out.items = sanitizeGeminiSchema(v);
      }
      continue;
    }

    if (k === 'anyOf' && Array.isArray(v)) {
      out.anyOf = v.map(sanitizeGeminiSchema);
      continue;
    }

    out[k] = v;
  }

  if (Array.isArray(out.required) && out.properties) {
    out.required = out.required.filter((name) => Object.prototype.hasOwnProperty.call(out.properties, name));
    if (out.required.length === 0) delete out.required;
  }

  if (!out.type && !out.anyOf) {
    out.type = out.properties ? 'OBJECT' : 'STRING';
  }
  return out;
}

function openAiToGeminiPayload(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const systemParts = [];
  const contents = [];
  const toolCallIdToName = new Map();

  for (const msg of messages) {
    const role = msg.role;
    if (role === 'system' || role === 'developer') {
      if (typeof msg.content === 'string' && msg.content.trim()) {
        systemParts.push({ text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const p of msg.content) {
          if (p.type === 'text' && p.text) systemParts.push({ text: p.text });
        }
      }
      continue;
    }

    if (role === 'tool') {
      const resolvedName = msg.name || toolCallIdToName.get(msg.tool_call_id) || msg.tool_call_id || 'tool';
      let responseObj;
      if (msg.content && typeof msg.content === 'object' && !Array.isArray(msg.content)) {
        responseObj = msg.content;
      } else {
        responseObj = { result: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '') };
      }
      const toolPart = {
        functionResponse: {
          name: resolvedName,
          response: responseObj
        }
      };
      const prev = contents[contents.length - 1];
      if (prev && prev.role === 'user') {
        prev.parts.push(toolPart);
      } else {
        contents.push({ role: 'user', parts: [toolPart] });
      }
      continue;
    }

    const geminiRole = role === 'assistant' ? 'model' : 'user';
    const parts = [];

    if (typeof msg.content === 'string') {
      if (msg.content.length > 0) parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const item of msg.content) {
        if (item.type === 'text' && item.text) {
          parts.push({ text: item.text });
        } else if (item.type === 'image_url' && item.image_url?.url) {
          const inline = convertDataUrlToInlineData(item.image_url.url);
          if (inline) {
            parts.push(inline);
          } else {
            parts.push({ fileData: { fileUri: item.image_url.url, mimeType: 'image/jpeg' } });
          }
        }
      }
    }

    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        const fnName = tc.function?.name || 'unknown_tool';
        if (tc.id && fnName) {
          toolCallIdToName.set(tc.id, fnName);
        }
        let argsObj = {};
        try {
          argsObj = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          argsObj = { raw: tc.function?.arguments || '' };
        }
        const sig =
          tc.extra_content?.google?.thought_signature ||
          tc.thought_signature ||
          tc.thoughtSignature ||
          lookupThoughtSignature(tc.id, fnName, argsObj) ||
          'skip_thought_signature_validator';
        parts.push({
          functionCall: {
            name: fnName,
            args: argsObj
          },
          thoughtSignature: sig
        });
      }
    }

    if (parts.length > 0) {
      const prev = contents[contents.length - 1];
      if (prev && prev.role === geminiRole) {
        prev.parts.push(...parts);
      } else {
        contents.push({ role: geminiRole, parts });
      }
    }
  }

  const generationConfig = {};
  if (body.temperature !== undefined) generationConfig.temperature = body.temperature;
  if (body.top_p !== undefined) generationConfig.topP = body.top_p;
  if (body.max_tokens !== undefined) generationConfig.maxOutputTokens = body.max_tokens;
  if (body.max_completion_tokens !== undefined) generationConfig.maxOutputTokens = body.max_completion_tokens;
  if (body.stop) generationConfig.stopSequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body.response_format?.type === 'json_object') {
    generationConfig.responseMimeType = 'application/json';
  }

  const payload = { contents };
  if (systemParts.length > 0) {
    payload.systemInstruction = { parts: systemParts };
  }
  if (Object.keys(generationConfig).length > 0) {
    payload.generationConfig = generationConfig;
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const declarations = body.tools
      .filter((t) => t.type === 'function' && t.function)
      .map((t) => ({
        name: t.function.name,
        description: t.function.description || '',
        parameters: sanitizeGeminiSchema(t.function.parameters)
      }));
    if (declarations.length > 0) {
      payload.tools = [{ functionDeclarations: declarations }];
    }
  }

  return payload;
}

function mapFinishReason(reason) {
  if (!reason || reason === 'STOP') return 'stop';
  if (reason === 'MAX_TOKENS') return 'length';
  if (reason === 'SAFETY' || reason === 'RECITATION') return 'content_filter';
  return 'stop';
}

function extractGeminiCandidate(cand) {
  const parts = cand?.content?.parts || [];
  let text = '';
  let reasoning = '';
  const toolCalls = [];

  for (const p of parts) {
    if (p.thought && p.text) {
      reasoning += p.text;
    } else if (p.text) {
      text += p.text;
    } else if (p.functionCall) {
      const callId = `call_${crypto.randomUUID().slice(0, 12)}`;
      const sig = p.thoughtSignature || p.thought_signature || '';
      if (sig) {
        rememberThoughtSignature(callId, p.functionCall.name, p.functionCall.args, sig);
      }
      const tcObj = {
        id: callId,
        type: 'function',
        function: {
          name: p.functionCall.name,
          arguments: JSON.stringify(p.functionCall.args || {})
        }
      };
      if (sig) {
        tcObj.extra_content = {
          google: {
            thought_signature: sig
          }
        };
      }
      toolCalls.push(tcObj);
    }
  }
  return { text, reasoning, toolCalls };
}

function buildUsage(usageMeta) {
  if (!usageMeta) return undefined;
  return {
    prompt_tokens: usageMeta.promptTokenCount || 0,
    completion_tokens: usageMeta.candidatesTokenCount || 0,
    total_tokens: usageMeta.totalTokenCount || 0
  };
}

async function executeWithKeyRetry(buildRequestFn, onRetryExhausted, modelName = '') {
  const triedIds = new Set();
  const maxAttempts = Math.max(1, Math.min(Number(config.maxRetries || 4), Math.max(1, config.keys.length)));
  let lastError = null;
  let lastStatus = 502;
  let lastKeyObj = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const keyObj = pickAvailableKey(triedIds, modelName);
    if (!keyObj) {
      if (attempt === 0) {
        return { errorStatus: 503, errorMessage: `没有可用的 AI Studio 密钥（当前模型 ${modelName || '默认'} 全部被禁用、失效或正在 429 冷却中）` };
      }
      break;
    }
    triedIds.add(keyObj.id);
    lastKeyObj = keyObj;

    try {
      const { url, method, headers, body } = buildRequestFn(keyObj.key);
      const upstream = await requestUpstream(url, { method, headers, body });

      if (upstream.status >= 200 && upstream.status < 300) {
        return { upstream, keyObj };
      }

      const errText = await readStreamText(upstream.stream);
      lastStatus = upstream.status;
      lastError = errText;
      markKeyOutcome(keyObj, upstream.status, errText, modelName);

      addLog({
        type: 'retry',
        model: modelName || undefined,
        key: maskKey(keyObj.key),
        label: keyObj.label,
        status: upstream.status,
        message: errText.slice(0, 180)
      });

      if (upstream.status === 429 || upstream.status === 401 || upstream.status === 403 || upstream.status === 503) {
        continue;
      }
      return { errorStatus: upstream.status, errorMessage: errText, keyObj };
    } catch (err) {
      lastStatus = 502;
      lastError = err.message;
      markKeyOutcome(keyObj, 502, err.message, modelName);
      addLog({
        type: 'network_error',
        model: modelName || undefined,
        key: maskKey(keyObj.key),
        label: keyObj.label,
        status: 502,
        message: err.message
      });
    }
  }

  return onRetryExhausted
    ? onRetryExhausted(lastStatus, lastError, lastKeyObj)
    : { errorStatus: lastStatus, errorMessage: lastError || '所有可用密钥重试后均失败' };
}

async function handleOpenAIChat(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, 400, { error: { message: err.message, type: 'invalid_request_error' } });
  }

  const rawModel = String(body.model || 'gemini-3.8-flash').replace(/^models\//, '');
  const isStream = Boolean(body.stream);
  const geminiPayload = openAiToGeminiPayload(body);
  const baseUrl = (config.upstreamBaseUrl || DEFAULT_CONFIG.upstreamBaseUrl).replace(/\/+$/, '');
  const action = isStream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  const startMs = Date.now();

  const result = await executeWithKeyRetry((apiKey) => ({
    url: `${baseUrl}/v1beta/models/${encodeURIComponent(rawModel)}:${action}`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify(geminiPayload)
  }), null, rawModel);

  if (result.errorStatus) {
    return sendJson(res, result.errorStatus, {
      error: {
        message: result.errorMessage,
        type: 'upstream_error'
      }
    });
  }

  const { upstream, keyObj } = result;
  const chatId = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);

  if (!isStream) {
    try {
      const rawText = await readStreamText(upstream.stream);
      const data = JSON.parse(rawText);
      const cand = data.candidates?.[0] || {};
      const extracted = extractGeminiCandidate(cand);
      const message = {
        role: 'assistant',
        content: extracted.text || (extracted.toolCalls.length ? null : '')
      };
      if (extracted.reasoning) message.reasoning_content = extracted.reasoning;
      if (extracted.toolCalls.length) message.tool_calls = extracted.toolCalls;

      markKeyOutcome(keyObj, 200, '', rawModel);
      addLog({
        type: 'chat',
        model: rawModel,
        stream: false,
        key: maskKey(keyObj.key),
        label: keyObj.label,
        status: 200,
        latencyMs: Date.now() - startMs
      });

      return sendJson(res, 200, {
        id: chatId,
        object: 'chat.completion',
        created,
        model: rawModel,
        choices: [{
          index: 0,
          message,
          finish_reason: extracted.toolCalls.length ? 'tool_calls' : mapFinishReason(cand.finishReason)
        }],
        usage: buildUsage(data.usageMetadata)
      });
    } catch (err) {
      markKeyOutcome(keyObj, 502, err.message, rawModel);
      return sendJson(res, 502, { error: { message: `解析上游响应失败: ${err.message}` } });
    }
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*'
  });

  let buffer = '';
  let sentRole = false;
  let lastUsage = null;
  let lastFinishReason = 'stop';
  let toolCallIndex = 0;

  const emitChunk = (delta, finishReason = null, usage = undefined) => {
    const chunk = {
      id: chatId,
      object: 'chat.completion.chunk',
      created,
      model: rawModel,
      choices: [{
        index: 0,
        delta,
        finish_reason: finishReason
      }]
    };
    if (usage) chunk.usage = usage;
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  upstream.stream.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const jsonStr = trimmed.slice(5).trim();
      if (!jsonStr || jsonStr === '[DONE]') continue;
      try {
        const parsed = JSON.parse(jsonStr);
        if (parsed.usageMetadata) lastUsage = buildUsage(parsed.usageMetadata);
        const cand = parsed.candidates?.[0];
        if (!cand) continue;
        if (cand.finishReason) lastFinishReason = mapFinishReason(cand.finishReason);

        const extracted = extractGeminiCandidate(cand);
        const delta = {};
        if (!sentRole) {
          delta.role = 'assistant';
          sentRole = true;
        }
        if (extracted.reasoning) delta.reasoning_content = extracted.reasoning;
        if (extracted.text) delta.content = extracted.text;
        if (extracted.toolCalls.length > 0) {
          delta.tool_calls = extracted.toolCalls.map((tc) => ({ index: toolCallIndex++, ...tc }));
          lastFinishReason = 'tool_calls';
        }
        if (Object.keys(delta).length > 0) {
          emitChunk(delta, null);
        }
      } catch {
        // ignore partial SSE fragment
      }
    }
  });

  upstream.stream.on('end', () => {
    emitChunk({}, lastFinishReason, body.stream_options?.include_usage ? lastUsage : undefined);
    res.write('data: [DONE]\n\n');
    res.end();
    markKeyOutcome(keyObj, 200, '', rawModel);
    addLog({
      type: 'chat',
      model: rawModel,
      stream: true,
      key: maskKey(keyObj.key),
      label: keyObj.label,
      status: 200,
      latencyMs: Date.now() - startMs
    });
  });

  upstream.stream.on('error', (err) => {
    markKeyOutcome(keyObj, 502, err.message, rawModel);
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ error: { message: err.message } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    }
  });
}

async function handleOpenAIModels(req, res) {
  const { allModels, practicalModels } = await fetchModelsFromUpstream(false);
  const list = allModels && allModels.length > 0 ? allModels : practicalModels;
  const data = list.map((id) => ({
    id,
    object: 'model',
    created: 1735689600,
    owned_by: 'google'
  }));
  sendJson(res, 200, { object: 'list', data });
}

async function handleGeminiNativeProxy(req, res, urlObj) {
  let rawBody = null;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    rawBody = Buffer.concat(chunks);
  }

  const baseUrl = (config.upstreamBaseUrl || DEFAULT_CONFIG.upstreamBaseUrl).replace(/\/+$/, '');
  const cleanSearch = new URLSearchParams(urlObj.searchParams);
  cleanSearch.delete('key');
  const qs = cleanSearch.toString();
  const targetPath = `${urlObj.pathname}${qs ? `?${qs}` : ''}`;
  const nativeModelMatch = /^\/v1beta\/models\/([^/:]+)/.exec(urlObj.pathname);
  const nativeModel = nativeModelMatch ? decodeURIComponent(nativeModelMatch[1]) : '';
  const startMs = Date.now();

  const result = await executeWithKeyRetry((apiKey) => ({
    url: `${baseUrl}${targetPath}`,
    method: req.method,
    headers: {
      'Content-Type': req.headers['content-type'] || 'application/json',
      'x-goog-api-key': apiKey
    },
    body: rawBody
  }), null, nativeModel);

  if (result.errorStatus) {
    return sendJson(res, result.errorStatus, {
      error: { code: result.errorStatus, message: result.errorMessage, status: 'UNAVAILABLE' }
    });
  }

  const { upstream, keyObj } = result;
  const outHeaders = {
    'Content-Type': upstream.headers['content-type'] || 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  };
  if (String(upstream.headers['content-type'] || '').includes('text/event-stream')) {
    outHeaders['Cache-Control'] = 'no-cache';
    outHeaders['Connection'] = 'keep-alive';
  }
  res.writeHead(upstream.status, outHeaders);

  upstream.stream.pipe(res);
  upstream.stream.on('end', () => {
    markKeyOutcome(keyObj, upstream.status, '', nativeModel);
    addLog({
      type: 'gemini_native',
      model: nativeModel || urlObj.pathname,
      stream: String(upstream.headers['content-type'] || '').includes('event-stream'),
      key: maskKey(keyObj.key),
      label: keyObj.label,
      status: upstream.status,
      latencyMs: Date.now() - startMs
    });
  });
  upstream.stream.on('error', (err) => {
    markKeyOutcome(keyObj, 502, err.message, nativeModel);
  });
}

async function handleAdminApi(req, res, urlObj) {
  const pathname = urlObj.pathname;

  if (req.method === 'GET' && pathname === '/api/state') {
    const now = Date.now();
    const keysView = config.keys.map((k) => {
      pruneExpiredModelCooldowns(k, now);
      const coolingModels = Object.entries(k.modelCooldowns || {})
        .filter(([, until]) => until > now)
        .map(([model, until]) => ({ model, leftSec: Math.ceil((until - now) / 1000) }));
      return {
        id: k.id,
        maskedKey: maskKey(k.key),
        label: k.label,
        enabled: k.enabled,
        status: k.status,
        coolingDown: k.cooldownUntil > now,
        cooldownLeftSec: k.cooldownUntil > now ? Math.ceil((k.cooldownUntil - now) / 1000) : 0,
        coolingModels,
        requests: k.requests,
        successes: k.successes,
        failures: k.failures,
        rateLimits: k.rateLimits,
        lastUsedAt: k.lastUsedAt,
        lastError: k.lastError
      };
    });

    const { practicalModels, allModels } = await fetchModelsFromUpstream(false);

    return sendJson(res, 200, {
      server: {
        port: config.port,
        host: config.host,
        lanIps: getLanIps()
      },
      settings: {
        accessToken: config.accessToken,
        upstreamBaseUrl: config.upstreamBaseUrl,
        upstreamProxy: config.upstreamProxy,
        cooldownSeconds: config.cooldownSeconds,
        maxRetries: config.maxRetries,
        strategy: config.strategy
      },
      keys: keysView,
      logs: recentLogs,
      models: practicalModels,
      allModels
    });
  }

  if (req.method === 'POST' && pathname === '/api/models/refresh') {
    const result = await fetchModelsFromUpstream(true);
    return sendJson(res, 200, {
      ok: true,
      models: result.practicalModels,
      allModels: result.allModels
    });
  }

  if (req.method === 'POST' && pathname === '/api/keys/import') {
    const body = await readJsonBody(req);
    const rawText = String(body.rawText || '');
    const defaultLabel = String(body.label || '').trim();
    const tokens = rawText
      .split(/[\r\n,;\s]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 20);

    const existing = new Set(config.keys.map((k) => k.key));
    let added = 0;
    let skipped = 0;

    for (const token of tokens) {
      if (existing.has(token)) {
        skipped++;
        continue;
      }
      existing.add(token);
      config.keys.push(normalizeKeyEntry({
        key: token,
        label: defaultLabel || `AIS-${config.keys.length + 1}`
      }));
      added++;
    }
    saveConfigSync();
    return sendJson(res, 200, { added, skipped, total: config.keys.length });
  }

  if (req.method === 'POST' && pathname === '/api/keys/toggle') {
    const body = await readJsonBody(req);
    const item = config.keys.find((k) => k.id === body.id);
    if (!item) return sendJson(res, 404, { error: 'Key not found' });
    item.enabled = Boolean(body.enabled);
    if (item.enabled && item.status === 'invalid') item.status = 'active';
    item.cooldownUntil = 0;
    item.modelCooldowns = {};
    saveConfigSync();
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/keys/reset-all') {
    for (const k of config.keys) {
      k.status = 'active';
      k.cooldownUntil = 0;
      k.modelCooldowns = {};
      k.lastError = '';
    }
    saveConfigSync();
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/keys/delete') {
    const body = await readJsonBody(req);
    config.keys = config.keys.filter((k) => k.id !== body.id);
    saveConfigSync();
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/keys/test') {
    const body = await readJsonBody(req);
    const item = config.keys.find((k) => k.id === body.id);
    if (!item) return sendJson(res, 404, { error: 'Key not found' });
    const baseUrl = (config.upstreamBaseUrl || DEFAULT_CONFIG.upstreamBaseUrl).replace(/\/+$/, '');
    const startMs = Date.now();
    try {
      const upstream = await requestUpstream(`${baseUrl}/v1beta/models/gemini-3.8-flash:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': item.key
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'Reply with OK' }] }],
          generationConfig: { maxOutputTokens: 8 }
        }),
        timeoutMs: 20000
      });
      const text = await readStreamText(upstream.stream);
      markKeyOutcome(item, upstream.status, upstream.status >= 400 ? text : '', 'gemini-3.8-flash');
      return sendJson(res, 200, {
        ok: upstream.status >= 200 && upstream.status < 300,
        status: upstream.status,
        latencyMs: Date.now() - startMs,
        detail: upstream.status >= 400 ? text.slice(0, 300) : '连接正常，密钥可用'
      });
    } catch (err) {
      markKeyOutcome(item, 502, err.message, 'gemini-3.8-flash');
      return sendJson(res, 200, {
        ok: false,
        status: 502,
        latencyMs: Date.now() - startMs,
        detail: err.message
      });
    }
  }

  if (req.method === 'POST' && pathname === '/api/settings') {
    const body = await readJsonBody(req);
    if (body.accessToken !== undefined) config.accessToken = String(body.accessToken).trim();
    if (body.upstreamBaseUrl !== undefined) config.upstreamBaseUrl = String(body.upstreamBaseUrl).trim() || DEFAULT_CONFIG.upstreamBaseUrl;
    if (body.upstreamProxy !== undefined) config.upstreamProxy = String(body.upstreamProxy).trim();
    if (body.cooldownSeconds !== undefined) config.cooldownSeconds = Math.max(5, Number(body.cooldownSeconds) || 60);
    if (body.maxRetries !== undefined) config.maxRetries = Math.max(1, Number(body.maxRetries) || 4);
    if (body.strategy !== undefined) config.strategy = body.strategy === 'least_used' ? 'least_used' : 'round_robin';
    saveConfigSync();
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/logs/clear') {
    recentLogs.length = 0;
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: 'Unknown admin API' });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS'
    });
    res.end();
    return;
  }

  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (pathname.startsWith('/v1/') || pathname.startsWith('/v1beta/')) {
    if (!checkClientAuth(req, urlObj)) {
      return sendJson(res, 401, { error: { message: 'Invalid proxy access token' } });
    }
    if (pathname === '/v1/chat/completions' && req.method === 'POST') {
      return handleOpenAIChat(req, res);
    }
    if (pathname === '/v1/models' && req.method === 'GET') {
      return handleOpenAIModels(req, res);
    }
    if (pathname.startsWith('/v1beta/')) {
      return handleGeminiNativeProxy(req, res, urlObj);
    }
    return sendJson(res, 404, { error: { message: `Unsupported route: ${pathname}` } });
  }

  if (pathname.startsWith('/api/')) {
    try {
      return await handleAdminApi(req, res, urlObj);
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  if (pathname === '/' || pathname === '/index.html') {
    const htmlPath = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(htmlPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(htmlPath).pipe(res);
      return;
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

process.on('uncaughtException', (err) => {
  console.error('[AIS Proxy] uncaughtException:', err);
  addLog({
    type: 'process_error',
    status: 500,
    message: `uncaughtException: ${err?.message || String(err)}`
  });
});

process.on('unhandledRejection', (reason) => {
  console.error('[AIS Proxy] unhandledRejection:', reason);
  addLog({
    type: 'process_error',
    status: 500,
    message: `unhandledRejection: ${reason?.message || String(reason)}`
  });
});

const listenPort = Number(process.env.PORT || config.port || 8866);
const listenHost = process.env.HOST || config.host || '0.0.0.0';

server.listen(listenPort, listenHost, () => {
  const ips = getLanIps();
  console.log(`\n[AIS Proxy] 服务已启动: http://127.0.0.1:${listenPort}`);
  for (const item of ips) {
    console.log(`[AIS Proxy] 局域网访问 (${item.iface}${item.virtual ? ' - 虚拟网卡' : ''}): http://${item.ip}:${listenPort}`);
  }
  // 启动后立刻后台预热模型列表，保证客户端首次请求毫秒级返回
  fetchModelsFromUpstream(true).catch(() => {});
});
