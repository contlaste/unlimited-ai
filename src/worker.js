import {
  DEFAULT_MODEL,
  DEFAULT_PROVIDER,
  MODELS,
  PROVIDERS,
  PROMPT_1,
  PROMPT_2,
  PROMPT_3,
  PROMPT_4
} from "./config.js";

// 请求体硬上限（字节）
const MAX_BODY_BYTES = 8 * 1024 * 1024;
// 上下文裁剪参数
const MAX_MESSAGES = 60;
const MAX_MESSAGE_CHARS = 60000;
const MAX_TOTAL_CHARS = 400000;
// 持续预设的长度上限（与 custom_system_prompt 分开，互不挤占）
const MAX_PERSISTENT_PROMPT_CHARS = 8000;
// 等待上游「响应头」的最长时间；超过就主动放弃，避免浏览器干等
// 注意：上游自己在 ~100 秒就会返回 524，这里设 120 秒是为了兜住「连接挂住但没有任何响应」的情况
const UPSTREAM_HEADER_TIMEOUT_MS = 120000;
// 这些状态码通常是上游抖动/排队，自动重试一次（去掉 stream_options 简化请求）
const RETRYABLE_STATUS = new Set([502, 503, 504, 522, 523, 524]);
// 轻量限流（同一 isolate 内存内，best-effort）
const RATE_WINDOW_MS = 60000;
const RATE_MAX = 60;

const rateBuckets = new Map();

function resp(body, contentType = "text/plain; charset=utf-8", status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders
    }
  });
}

function fail(message, status = 400, code = "bad_request") {
  return resp(
    JSON.stringify({ error: { code, message } }),
    "application/json; charset=utf-8",
    status
  );
}

function isAllowedModel(modelId) {
  return MODELS.some((m) => m.id === modelId);
}

// Provider 解析：非法值一律回落到默认服务商
function resolveProvider(id) {
  return (
    PROVIDERS.find((p) => p.id === id) ||
    PROVIDERS.find((p) => p.id === DEFAULT_PROVIDER) ||
    PROVIDERS[0]
  );
}

function jsonOk(data, extraHeaders = {}) {
  return resp(JSON.stringify(data), "application/json; charset=utf-8", 200, extraHeaders);
}

// 动态模型目录：同一 isolate 内缓存 5 分钟，避免每次聊天都打一次 /v1/models
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const modelCache = new Map();

// 这些模型不是「OpenAI chat/completions」能直接调用的：
// 向量/安全/语音等专用端点，以及 claude 系（该平台走 Anthropic 协议，不是 /v1/chat/completions）
const UNSUPPORTED_MODEL_RE =
  /embed|rerank|retriev|guard|safety|moderation|clip|whisper|tts|speech|image|claude/i;

async function fetchDynamicModels(provider, apiKey) {
  const cached = modelCache.get(provider.id);
  if (cached && Date.now() - cached.at < MODEL_CACHE_TTL_MS) return cached.models;

  const res = await fetch(`${provider.baseUrl}/models`, {
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Accept": "application/json"
    }
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`上游 /v1/models 返回 ${res.status}：${text.slice(0, 300)}`);
  }

  const json = await res.json();
  const raw = Array.isArray(json?.data) ? json.data : [];
  const models = raw
    .map((m) => (typeof m === "string" ? { id: m } : m))
    .filter((m) => m && typeof m.id === "string" && !UNSUPPORTED_MODEL_RE.test(m.id))
    .map((m) => ({ id: m.id, label: m.id }));

  modelCache.set(provider.id, { at: Date.now(), models });
  return models;
}

// 静态服务商用写死的白名单；动态服务商从目录校验，目录挂了就放宽（交给上游判断）
async function resolveModel(provider, requested, apiKey) {
  if (provider.modelSource === "static") {
    return isAllowedModel(requested) ? requested : DEFAULT_MODEL;
  }

  let models = [];
  try {
    models = await fetchDynamicModels(provider, apiKey);
  } catch {
    // 目录接口暂不可用时不阻断聊天
  }

  const candidate = typeof requested === "string" ? requested : "";
  if (!models.length) return candidate;
  return models.some((m) => m.id === candidate) ? candidate : models[0].id;
}

async function handleModels(request, env, url) {
  const provider = resolveProvider(url.searchParams.get("provider"));

  if (provider.modelSource === "static") {
    return jsonOk(
      {
        provider: provider.id,
        models: MODELS.map((m) => ({ id: m.id, label: m.label })),
        defaultModel: DEFAULT_MODEL
      },
      { "Cache-Control": "no-store" }
    );
  }

  const apiKey = env[provider.secretName];
  if (!apiKey) {
    return fail(
      `${provider.label} 的 API Key 未配置，请先执行 wrangler secret put ${provider.secretName}。`,
      500,
      "missing_api_key"
    );
  }

  let models;
  try {
    models = await fetchDynamicModels(provider, apiKey);
  } catch (err) {
    return fail(
      `无法读取 ${provider.label} 的模型列表：${err?.message || err}`,
      502,
      "model_list_failed"
    );
  }

  return jsonOk(
    { provider: provider.id, models, defaultModel: models[0]?.id || "" },
    { "Cache-Control": "no-store" }
  );
}

function builtinPromptForModel(modelId) {
  const meta = MODELS.find((m) => m.id === modelId);
  const persona = meta?.persona ?? 1;

  if (persona === 4) return PROMPT_4;
  if (persona === 3) return PROMPT_3;
  if (persona === 2) return PROMPT_2;
  return PROMPT_1;
}

function clientConfigJs() {
  const models = MODELS.map((m) => ({
    id: m.id,
    label: m.label
  }));
  const providers = PROVIDERS.map((p) => ({
    id: p.id,
    label: p.label
  }));

  return `window.APP_MODELS = ${JSON.stringify(models, null, 2)};
window.APP_DEFAULT_MODEL = ${JSON.stringify(DEFAULT_MODEL)};
window.APP_PROVIDERS = ${JSON.stringify(providers, null, 2)};
window.APP_DEFAULT_PROVIDER = ${JSON.stringify(DEFAULT_PROVIDER)};
`;
}

// 只保留 user/assistant，单条与总量都设上限；从最新往回保留，保证首条是 user
function prepareMessages(rawMessages) {
  const cleaned = [];

  for (const msg of rawMessages) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role !== "user" && msg.role !== "assistant") continue;

    let content = typeof msg.content === "string" ? msg.content : "";
    if (!content.trim()) continue;

    if (content.length > MAX_MESSAGE_CHARS) {
      content = content.slice(0, MAX_MESSAGE_CHARS) + "\n\n…(内容过长，已截断)";
    }

    cleaned.push({ role: msg.role, content });
  }

  const kept = [];
  let total = 0;

  for (let i = cleaned.length - 1; i >= 0; i--) {
    const msg = cleaned[i];
    if (kept.length >= MAX_MESSAGES) break;
    if (kept.length > 0 && total + msg.content.length > MAX_TOTAL_CHARS) break;
    kept.push(msg);
    total += msg.content.length;
  }

  kept.reverse();

  // 历史必须以 user 开头，否则部分上游会报错
  while (kept.length && kept[0].role !== "user") kept.shift();

  return kept;
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

function isRateLimited(ip) {
  const now = Date.now();
  const bucket = rateBuckets.get(ip);

  if (!bucket || now - bucket.start > RATE_WINDOW_MS) {
    rateBuckets.set(ip, { start: now, count: 1 });
    if (rateBuckets.size > 5000) rateBuckets.clear();
    return false;
  }

  bucket.count += 1;
  return bucket.count > RATE_MAX;
}

async function handleChat(request, env) {
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    return fail("请求体过大。", 413, "payload_too_large");
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return fail("请求体不是合法 JSON。", 400, "bad_json");
  }

  if (isRateLimited(clientIp(request))) {
    return fail("请求过于频繁，请稍后再试。", 429, "rate_limited");
  }

  const provider = resolveProvider(payload?.provider);
  const apiKey = env[provider.secretName];
  if (!apiKey) {
    return fail(
      `${provider.label} 的 API Key 未配置，请先执行 wrangler secret put ${provider.secretName}。`,
      500,
      "missing_api_key"
    );
  }

  const model = await resolveModel(provider, payload?.model, apiKey);
  if (!model) {
    return fail(`${provider.label} 暂时没有可用模型，请检查 API Key 或稍后重试。`, 502, "no_model");
  }

  const useBuiltinPersona = payload?.use_builtin_persona !== false;
  const customSystemPrompt =
    typeof payload?.custom_system_prompt === "string"
      ? payload.custom_system_prompt.trim().slice(0, 20000)
      : "";

  // 用户在对话期间启用的持续预设：无论 😈/😇 都生效
  const persistentPrompt =
    typeof payload?.persistent_prompt === "string"
      ? payload.persistent_prompt.trim().slice(0, MAX_PERSISTENT_PROMPT_CHARS)
      : "";

  const rawMessages = Array.isArray(payload?.messages) ? payload.messages : [];
  const messages = prepareMessages(rawMessages);

  if (!messages.length || messages[messages.length - 1].role !== "user") {
    return fail("缺少有效的用户消息。", 400, "no_user_message");
  }

  // 合并成一条 system 消息，兼容只认首个 system 的上游
  const upstreamMessages = [];
  const systemParts = [];

  if (useBuiltinPersona) {
    systemParts.push(builtinPromptForModel(model));
  } else if (customSystemPrompt) {
    systemParts.push(customSystemPrompt);
  }

  if (persistentPrompt) {
    systemParts.push(
      "## 用户在对话中启用的持续预设（每一轮都必须遵守）\n" + persistentPrompt
    );
  }

  if (systemParts.length) {
    upstreamMessages.push({ role: "system", content: systemParts.join("\n\n") });
  }

  for (const msg of messages) upstreamMessages.push(msg);

  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, UPSTREAM_HEADER_TIMEOUT_MS);

  const onClientAbort = () => controller.abort();
  if (request.signal) request.signal.addEventListener("abort", onClientAbort);

  const call = (useUsageOption) =>
    fetch(`${provider.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Accept": "text/event-stream"
      },
      body: JSON.stringify(
        provider.supportsUsage && useUsageOption
          ? { model, stream: true, stream_options: { include_usage: true }, messages: upstreamMessages }
          : { model, stream: true, messages: upstreamMessages }
      ),
      signal: controller.signal
    });

  let upstream;
  try {
    upstream = await call(true);

    // 上游抖动（含 524 源站超时）时，去掉 stream_options 再试一次
    if (RETRYABLE_STATUS.has(upstream.status)) {
      try {
        await upstream.body?.cancel();
      } catch {}
      upstream = await call(false);
    }
  } catch (err) {
    if (timedOut) {
      return fail(
        `上游 ${Math.round(UPSTREAM_HEADER_TIMEOUT_MS / 1000)} 秒内没有返回任何内容（已经主动断开）。` +
          "常见原因是上下文太长、附件太大或该模型正在排队，请缩短对话/附件或换个模型再试。",
        504,
        "upstream_timeout"
      );
    }
    if (request.signal?.aborted) {
      return resp("", "text/plain; charset=utf-8", 499);
    }
    return fail(`无法连接上游服务：${err?.message || err}`, 502, "upstream_unreachable");
  } finally {
    clearTimeout(timer);
    if (request.signal) request.signal.removeEventListener("abort", onClientAbort);
  }

  if (!upstream.ok) {
    const errorText = await upstream.text().catch(() => "");
    const status = upstream.status;

    if (status === 524 || status === 504) {
      return fail(
        `${provider.label} 超时（${status}，模型 ${model}）：100 秒内没有吐出第一个 token。` +
          "这通常是上下文过长或该模型排队导致的，请清空/缩短对话、减少附件，或换个模型重试。",
        504,
        "upstream_timeout"
      );
    }

    if (status === 429) {
      return fail(`${provider.label} 限流了（429），请稍后再试或换个模型。`, 429, "upstream_rate_limited");
    }

    if (status === 401 || status === 403) {
      return fail(
        `${provider.label} 拒绝访问（${status}）：${provider.secretName} 可能无效或没有该模型权限。`,
        502,
        "upstream_auth"
      );
    }

    return fail(
      `${provider.label} 返回 ${status}：${errorText.slice(0, 2000)}`,
      502,
      "upstream_error"
    );
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/config.js") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return fail("Method Not Allowed", 405, "method_not_allowed");
      }
      return resp(clientConfigJs(), "text/javascript; charset=utf-8", 200, {
        "Cache-Control": "no-store"
      });
    }

    if (url.pathname === "/api/models") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return fail("Method Not Allowed", 405, "method_not_allowed");
      }
      return handleModels(request, env, url);
    }

    if (url.pathname === "/api/chat") {
      if (request.method !== "POST") {
        return fail("Method Not Allowed", 405, "method_not_allowed");
      }
      return handleChat(request, env);
    }

    if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }

    return resp(
      "Static assets binding 'ASSETS' is missing. Please configure [assets] in wrangler.toml.",
      "text/plain; charset=utf-8",
      500
    );
  }
};
