/**
 * TimeBank 生图桥 - generateTaskImage
 *
 * 部署环境：ai-inspire-plan-d4fdmr8p7a0baca4（小程序成长计划生图资源包所在环境）
 * 调用方：cloud1-8gvjsmyd7860b4a3 的 timebankAI（HTTP 访问服务 + 共享密钥）
 *
 * 环境变量（云函数配置，禁止写入仓库）：
 *   TB_IMAGE_BRIDGE_SECRET - 必填，与 timebankAI 的 TB_IMAGE_BRIDGE_SECRET 一致
 *
 * 请求：POST JSON { prompt, taskName }
 * 响应：{ code: 0, imageUrl, width, height } 或 { code, message }
 */

const crypto = require('crypto');
const cloud = require('@cloudbase/node-sdk');

// 生图耗时通常 10~30 秒，node-sdk 默认请求超时仅 15 秒，显式放宽到 110 秒
// 注意：当前 @cloudbase/node-sdk 导出的是 SYMBOL_CURRENT_ENV，DYNAMIC_CURRENT_ENV 为 undefined
const app = cloud.init({ env: cloud.SYMBOL_CURRENT_ENV, timeout: 110000 });

const IMAGE_MODEL = 'hy-image-v3.5-preview';
const BRIDGE_SECRET = process.env.TB_IMAGE_BRIDGE_SECRET || '';
const MAX_PROMPT_LENGTH = 4000;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-tb-image-secret'
};

function jsonResponse(statusCode, payload, extraHeaders = {}) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    },
    body: JSON.stringify(payload)
  };
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function getHeader(headers, name) {
  if (!headers) return '';
  const target = name.toLowerCase();
  const key = Object.keys(headers).find((k) => k.toLowerCase() === target);
  return key ? headers[key] : '';
}

function parseBody(event) {
  let raw = event && event.body;
  if (event && event.isBase64Encoded && typeof raw === 'string') {
    raw = Buffer.from(raw, 'base64').toString('utf8');
  }
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  return JSON.parse(raw);
}

exports.main = async (event = {}) => {
  const method = String(event.httpMethod || 'POST').toUpperCase();
  if (method === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }
  if (method !== 'POST') {
    return jsonResponse(405, { code: 405, message: 'Method Not Allowed' });
  }

  if (!BRIDGE_SECRET) {
    console.error('[generateTaskImage] 未配置 TB_IMAGE_BRIDGE_SECRET');
    return jsonResponse(500, { code: 500, message: '生图服务未配置共享密钥' });
  }

  const providedSecret = getHeader(event.headers, 'x-tb-image-secret');
  if (!safeEqual(providedSecret, BRIDGE_SECRET)) {
    console.warn('[generateTaskImage] 共享密钥校验失败');
    return jsonResponse(401, { code: 401, message: '未授权' });
  }

  let payload = {};
  try {
    payload = parseBody(event);
  } catch (e) {
    return jsonResponse(400, { code: 400, message: '请求体不是合法 JSON' });
  }

  const prompt = String((payload && payload.prompt) || '').trim();
  const taskName = String((payload && payload.taskName) || '').trim();
  if (!prompt) {
    return jsonResponse(400, { code: 400, message: '缺少 prompt' });
  }
  if (prompt.length > MAX_PROMPT_LENGTH) {
    return jsonResponse(400, { code: 400, message: `prompt 过长（上限 ${MAX_PROMPT_LENGTH} 字符）` });
  }

  console.log(`[generateTaskImage] 开始生图 - task: ${taskName.slice(0, 30)}, prompt长度: ${prompt.length}`);

  try {
    const ai = app.ai();
    const imageModel = ai.createImageModel('cloudbase');
    const genRes = await imageModel.generateImage({
      model: IMAGE_MODEL,
      size: '1024x1024',
      messages: [
        { role: 'user', content: [{ type: 'text', text: prompt }] }
      ]
    });

    if (genRes && genRes.error) {
      const err = genRes.error || {};
      console.error(`[generateTaskImage] 生图接口返回错误: ${JSON.stringify(err).slice(0, 300)}`);
      return jsonResponse(502, { code: 502, message: `生图失败（${err.code || 'UNKNOWN'}）：${err.message || '未知错误'}` });
    }

    // 新模型返回 { choices: [{ delta: { image: { url, width, height } } }] }；兼容部分网关返回 data[0].url
    const firstChoice = genRes && Array.isArray(genRes.choices) ? genRes.choices[0] : null;
    const firstData = genRes && Array.isArray(genRes.data) ? genRes.data[0] : null;
    const image = firstChoice && firstChoice.delta && firstChoice.delta.image;
    const imageUrl = (image && image.url) || (firstData && firstData.url);
    if (!imageUrl) {
      console.error('[generateTaskImage] 生图接口未返回图片地址:', JSON.stringify(genRes).substring(0, 500));
      return jsonResponse(502, { code: 502, message: '生图服务未返回图片地址' });
    }

    console.log(`[generateTaskImage] 生图成功 - task: ${taskName.slice(0, 30)}, size: ${(image && image.width) || '?'}x${(image && image.height) || '?'}`);
    return jsonResponse(200, {
      code: 0,
      imageUrl,
      width: (image && image.width) || null,
      height: (image && image.height) || null
    });
  } catch (e) {
    const status = (e && (e.status || e.statusCode)) || 0;
    const code = (e && (e.code || e.errCode)) || ('HTTP_' + status);
    console.error(`[generateTaskImage] 生图失败 - status=${status}, code=${code}, message=${(e && e.message) || ''}`);

    if (code === 'EXCEED_TOKEN_QUOTA_LIMIT' || status === 429) {
      return jsonResponse(429, { code: 429, message: '成长计划生图额度已用尽' });
    }
    if (code === 'AI_MODEL_NOT_SUPPORTED' || code === 'MODEL_NOT_ENABLED') {
      return jsonResponse(403, { code: 403, message: '当前环境未开通 hy-image-v3.5-preview' });
    }
    return jsonResponse(502, { code: 502, message: `生图失败（${code}）：${(e && e.message) || '未知错误'}` });
  }
};
