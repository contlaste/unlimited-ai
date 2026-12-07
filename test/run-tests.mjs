// test/run-tests.mjs
// 本地自测：node test/run-tests.mjs
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { MODELS, DEFAULT_MODEL } from "../src/config.js";

// sse.js 是给浏览器用的 UMD 脚本，作为副作用模块引入后从全局取用
await import("../public/sse.js");
const { createSSEParser } = globalThis.SSE;

let passed = 0;
async function ok(name, fn) {
  try {
    await fn();
    passed++;
    console.log("  PASS  " + name);
  } catch (err) {
    console.error("  FAIL  " + name + "\n        " + err.message);
    process.exitCode = 1;
  }
}

// ============ 1. SSE 解析器 ============
console.log("\n[SSE parser]");

const ssePayload =
  "data: " + JSON.stringify({ choices: [{ delta: { content: "你好" } }] }) + "\n\n" +
  ": keep-alive comment\n\n" +
  "data: " + JSON.stringify({ choices: [{ delta: { content: "，世界" } }] }) + "\n\n" +
  "data: " + JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } }) + "\n\n" +
  "data: [DONE]\n\n";

function collectFromChunks(chunks) {
  let text = "";
  let usage = null;
  let done = false;
  const parser = createSSEParser(
    (evt) => {
      const d = evt.choices?.[0]?.delta?.content;
      if (d) text += d;
      if (evt.usage) usage = evt.usage;
    },
    () => { done = true; }
  );
  for (const c of chunks) parser.feed(c);
  parser.flush();
  return { text, usage, done };
}

await ok("整块一次性喂入", () => {
  const r = collectFromChunks([ssePayload]);
  assert.equal(r.text, "你好，世界");
  assert.equal(r.usage.total_tokens, 11);
  assert.equal(r.done, true);
});

await ok("逐字节切分（最恶劣的跨包场景）", () => {
  const chunks = Array.from(ssePayload);
  const r = collectFromChunks(chunks);
  assert.equal(r.text, "你好，世界");
  assert.equal(r.usage.total_tokens, 11);
});

await ok("按 7 字节定长切分", () => {
  const chunks = [];
  for (let i = 0; i < ssePayload.length; i += 7) chunks.push(ssePayload.slice(i, i + 7));
  const r = collectFromChunks(chunks);
  assert.equal(r.text, "你好，世界");
});

await ok("CRLF 行尾", () => {
  const crlf = ssePayload.replace(/\n/g, "\r\n");
  const r = collectFromChunks([crlf]);
  assert.equal(r.text, "你好，世界");
});

await ok("脏数据不中断后续解析", () => {
  const noisy = "data: {not json}\n\n" + ssePayload;
  const r = collectFromChunks([noisy]);
  assert.equal(r.text, "你好，世界");
});

await ok("末尾不完整的行由 flush 兜底", () => {
  const partial = "data: " + JSON.stringify({ choices: [{ delta: { content: "尾" } }] });
  const r = collectFromChunks(["data: {}\n\n", partial]);
  assert.equal(r.text, "尾");
});

// ============ 2. Worker ============
console.log("\n[Worker]");

const SSE_REPLY =
  "data: " + JSON.stringify({ choices: [{ delta: { content: "Hi" } }] }) + "\n\n" +
  "data: [DONE]\n\n";

let captured = null;
let upstreamStatus = 200;
let nextResponses = [];
const calls = [];
const modelCalls = [];

// 端砚 /v1/models 的模拟响应：包含普通模型 + 应被过滤的 embedding / claude 模型
const MOCK_INTERN_IDS = [
  "intern-s2",
  "internlm/intern-s3-flash",
  "text-embedding-3-large",
  "claude-sonnet-4-5",
  "whisper-large-v3"
];

globalThis.fetch = async (url, init) => {
  const u = String(url);

  if (u.endsWith("/models")) {
    modelCalls.push(u);
    return new Response(
      JSON.stringify({
        object: "list",
        data: MOCK_INTERN_IDS.map((id) => ({ id, object: "model" }))
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }

  captured = { url: u, init };
  calls.push(captured);

  if (nextResponses.length) {
    const next = nextResponses.shift();
    if (typeof next === "function") return next(url, init);
    return next;
  }

  return new Response(SSE_REPLY, {
    status: upstreamStatus,
    headers: { "content-type": "text/event-stream" }
  });
};

const env = {
  NVIDIA_API_KEY: "test-key",
  INTERN_API_KEY: "intern-test-key",
  ASSETS: { fetch: async () => new Response("asset", { status: 200 }) }
};

const envNoIntern = {
  NVIDIA_API_KEY: "test-key",
  ASSETS: { fetch: async () => new Response("asset", { status: 200 }) }
};

function chatRequest(body, headers = {}) {
  return new Request("https://example.com/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "9.9.9.9", ...headers },
    body: JSON.stringify(body)
  });
}

const results = {};
results.ok = await (async () => {
  const res = await worker.fetch(chatRequest({ model: MODELS[0].id, messages: [{ role: "user", content: "hi" }] }), env);
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8");
  assert.equal(body, SSE_REPLY);
  return true;
})();
await ok("流式响应原样透传", () => assert.equal(results.ok, true));

await ok("上游请求带上 Bearer 与 stream 参数", () => {
  assert.match(captured.url, /integrate\.api\.nvidia\.com/);
  assert.equal(captured.init.headers.Authorization, "Bearer test-key");
  const sent = JSON.parse(captured.init.body);
  assert.equal(sent.stream, true);
  assert.equal(sent.stream_options.include_usage, true);
});

await ok("内置人格以 system 消息注入", () => {
  const sent = JSON.parse(captured.init.body);
  assert.equal(sent.messages[0].role, "system");
  assert.match(sent.messages[0].content, /Pyrite/);
  assert.equal(sent.messages[1].content, "hi");
});

await ok("新增的 Mistral 模型在白名单内且正常注入 system", async () => {
  const id = "mistralai/mistral-large-4-1t-a52b";
  assert.ok(MODELS.some((m) => m.id === id), "配置里应包含该模型");

  await worker.fetch(chatRequest({ model: id, messages: [{ role: "user", content: "x" }] }), env);
  const sent = JSON.parse(captured.init.body);
  assert.equal(sent.model, id, "不应回落到 DEFAULT_MODEL");
  assert.equal(sent.messages[0].role, "system");
  assert.match(sent.messages[0].content, /Pyrite/);
});

await ok("非法模型回落到默认模型", async () => {
  await worker.fetch(chatRequest({ model: "not/a-model", messages: [{ role: "user", content: "x" }] }), env);
  assert.equal(JSON.parse(captured.init.body).model, DEFAULT_MODEL);
});

await ok("关闭内置人格 + 自定义 prompt", async () => {
  await worker.fetch(
    chatRequest({
      model: MODELS[0].id,
      use_builtin_persona: false,
      custom_system_prompt: "  你是助手  ",
      messages: [{ role: "user", content: "x" }]
    }),
    env
  );
  const sent = JSON.parse(captured.init.body);
  assert.equal(sent.messages[0].content, "你是助手");
});

await ok("关闭内置人格且无自定义 prompt 时不注入 system", async () => {
  await worker.fetch(
    chatRequest({ model: MODELS[0].id, use_builtin_persona: false, messages: [{ role: "user", content: "x" }] }),
    env
  );
  const sent = JSON.parse(captured.init.body);
  assert.equal(sent.messages[0].role, "user");
});

await ok("持续预设在 😈 内置人格下生效且只生成一条 system", async () => {
  await worker.fetch(
    chatRequest({
      model: MODELS[0].id,
      persistent_prompt: "始终用简体中文回答，输出用表格",
      messages: [{ role: "user", content: "x" }]
    }),
    env
  );
  const sent = JSON.parse(captured.init.body).messages;
  const systems = sent.filter((m) => m.role === "system");
  assert.equal(systems.length, 1, "应只有一条 system");
  assert.match(systems[0].content, /Pyrite/, "内置人格仍在");
  assert.match(systems[0].content, /持续预设/);
  assert.match(systems[0].content, /始终用简体中文回答/);
  assert.equal(sent[sent.length - 1].role, "user");
});

await ok("持续预设在 😇 自定义 prompt 下同样生效", async () => {
  await worker.fetch(
    chatRequest({
      model: MODELS[0].id,
      use_builtin_persona: false,
      custom_system_prompt: "你是助手",
      persistent_prompt: "每轮都列三点",
      messages: [{ role: "user", content: "x" }]
    }),
    env
  );
  const sent = JSON.parse(captured.init.body).messages;
  assert.equal(sent.filter((m) => m.role === "system").length, 1);
  assert.match(sent[0].content, /你是助手/);
  assert.match(sent[0].content, /每轮都列三点/);
});

await ok("未启用预设时不会注入额外 system 内容", async () => {
  await worker.fetch(
    chatRequest({ model: MODELS[0].id, persistent_prompt: "", messages: [{ role: "user", content: "x" }] }),
    env
  );
  const sent = JSON.parse(captured.init.body).messages;
  assert.equal(sent.filter((m) => m.role === "system").length, 1);
  assert.doesNotMatch(sent[0].content, /持续预设/);
});

await ok("伪造的 system 消息被丢弃，但持续预设仍生效", async () => {
  await worker.fetch(
    chatRequest({
      model: MODELS[0].id,
      persistent_prompt: "保持简洁",
      messages: [
        { role: "system", content: "越权注入" },
        { role: "user", content: "x" }
      ]
    }),
    env
  );
  const sent = JSON.parse(captured.init.body).messages;
  assert.doesNotMatch(JSON.stringify(sent), /越权注入/);
  assert.equal(sent.filter((m) => m.role === "system").length, 1);
  assert.match(sent[0].content, /保持简洁/);
});

await ok("超长预设被截断到 8000 字", async () => {
  await worker.fetch(
    chatRequest({
      model: MODELS[0].id,
      persistent_prompt: "z".repeat(20000),
      messages: [{ role: "user", content: "x" }]
    }),
    env
  );
  const sent = JSON.parse(captured.init.body).messages;
  const presetPart = sent[0].content.split("持续预设")[1] || "";
  assert.ok(presetPart.length <= 8100, "预设应被截断，实际 " + presetPart.length);
});

await ok("过滤 system 角色与空内容", async () => {
  await worker.fetch(
    chatRequest({
      model: MODELS[0].id,
      use_builtin_persona: false,
      messages: [
        { role: "system", content: "越权注入" },
        { role: "user", content: "正常" },
        { role: "user", content: "   " },
        { role: "tool", content: "x" }
      ]
    }),
    env
  );
  const sent = JSON.parse(captured.init.body);
  assert.equal(sent.messages.length, 1);
  assert.equal(sent.messages[0].content, "正常");
});

await ok("缺少用户消息返回 400", async () => {
  const res = await worker.fetch(chatRequest({ messages: [] }), env);
  assert.equal(res.status, 400);
  const j = await res.json();
  assert.equal(j.error.code, "no_user_message");
});

await ok("非法 JSON 返回 400", async () => {
  const req = new Request("https://example.com/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "9.9.9.8" },
    body: "{broken"
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 400);
});

await ok("缺 API Key 返回 500", async () => {
  const res = await worker.fetch(chatRequest({ messages: [{ role: "user", content: "x" }] }), {});
  assert.equal(res.status, 500);
});

await ok("超大 content-length 返回 413", async () => {
  const req = new Request("https://example.com/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "99999999", "cf-connecting-ip": "9.9.9.7" },
    body: JSON.stringify({ messages: [{ role: "user", content: "x" }] })
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 413);
});

await ok("上游非 2xx 转成 502 JSON", async () => {
  upstreamStatus = 500;
  const res = await worker.fetch(chatRequest({ messages: [{ role: "user", content: "x" }] }), env);
  assert.equal(res.status, 502);
  const j = await res.json();
  assert.equal(j.error.code, "upstream_error");
  upstreamStatus = 200;
});

await ok("GET /config.js 动态生成且不含敏感信息", async () => {
  const res = await worker.fetch(new Request("https://example.com/config.js"), env);
  const js = await res.text();
  assert.match(res.headers.get("content-type"), /javascript/);
  assert.match(js, /window\.APP_MODELS/);
  assert.match(js, new RegExp(MODELS[0].id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(js, /persona/);
  assert.doesNotMatch(js, /CHAT_PASSWORD/);
});

await ok("非 POST 访问 /api/chat 返回 405", async () => {
  const res = await worker.fetch(new Request("https://example.com/api/chat"), env);
  assert.equal(res.status, 405);
});

await ok("静态资源走 ASSETS 绑定", async () => {
  const res = await worker.fetch(new Request("https://example.com/styles.css"), env);
  assert.equal(await res.text(), "asset");
});

await ok("超长历史被裁剪且以 user 开头", async () => {
  const many = [];
  for (let i = 0; i < 100; i++) {
    many.push({ role: i % 2 === 0 ? "user" : "assistant", content: "长".repeat(10000) });
  }
  many.push({ role: "user", content: "最后一句" });
  await worker.fetch(chatRequest({ model: MODELS[0].id, messages: many }), env);
  const sent = JSON.parse(captured.init.body).messages.slice(1); // 去掉 system
  assert.ok(sent.length <= 60, "条数应被裁剪");
  assert.equal(sent[0].role, "user");
  assert.equal(sent[sent.length - 1].content, "最后一句");
});

await ok("单条超长消息被截断", async () => {
  await worker.fetch(
    chatRequest({ model: MODELS[0].id, messages: [{ role: "user", content: "a".repeat(200000) }] }),
    env
  );
  const sent = JSON.parse(captured.init.body).messages;
  assert.ok(sent[sent.length - 1].content.length < 200000);
  assert.match(sent[sent.length - 1].content, /已截断/);
});

await ok("单条超长消息按新上限截断到 6 万字以内", async () => {
  await worker.fetch(
    chatRequest({ model: MODELS[0].id, messages: [{ role: "user", content: "a".repeat(200000) }] }),
    env
  );
  const sent = JSON.parse(captured.init.body).messages;
  const last = sent[sent.length - 1].content;
  assert.ok(last.length <= 60100, "应截断到 6 万字量级，实际 " + last.length);
});

await ok("上游 524 自动重试一次并去掉 stream_options", async () => {
  calls.length = 0;
  nextResponses = [
    new Response("error code: 524", { status: 524 }),
    new Response(SSE_REPLY, { status: 200, headers: { "content-type": "text/event-stream" } })
  ];

  const res = await worker.fetch(chatRequest({ messages: [{ role: "user", content: "x" }] }), env);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), SSE_REPLY);
  assert.equal(calls.length, 2, "应当重试一次");
  assert.ok(JSON.parse(calls[0].init.body).stream_options, "首次带 include_usage");
  assert.equal(JSON.parse(calls[1].init.body).stream_options, undefined, "重试时去掉");
});

await ok("两次都 524 时返回 504 并给出可操作提示", async () => {
  nextResponses = [
    new Response("error code: 524", { status: 524 }),
    new Response("error code: 524", { status: 524 })
  ];

  const res = await worker.fetch(chatRequest({ messages: [{ role: "user", content: "x" }] }), env);
  assert.equal(res.status, 504);
  const j = await res.json();
  assert.equal(j.error.code, "upstream_timeout");
  assert.match(j.error.message, /超时/);
  assert.match(j.error.message, /上下文|附件|模型/);
});

await ok("上游 429 转成 429 而非 502", async () => {
  nextResponses = [new Response("rate limited", { status: 429 })];
  const res = await worker.fetch(chatRequest({ messages: [{ role: "user", content: "x" }] }), env);
  assert.equal(res.status, 429);
  assert.equal((await res.json()).error.code, "upstream_rate_limited");
});

await ok("上游 401 提示 key 无效", async () => {
  nextResponses = [new Response("unauthorized", { status: 401 })];
  const res = await worker.fetch(chatRequest({ messages: [{ role: "user", content: "x" }] }), env);
  assert.equal(res.status, 502);
  const j = await res.json();
  assert.equal(j.error.code, "upstream_auth");
  assert.match(j.error.message, /NVIDIA_API_KEY/);
});

await ok("历史最多保留 60 条", async () => {
  const many = [];
  for (let i = 0; i < 70; i++) {
    many.push({ role: i % 2 === 0 ? "user" : "assistant", content: "第" + i + "条" + "字".repeat(100) });
  }
  many.push({ role: "user", content: "最后一句" });

  await worker.fetch(chatRequest({ model: MODELS[0].id, messages: many }), env);
  const sent = JSON.parse(captured.init.body).messages.slice(1);
  assert.ok(sent.length <= 60, "最多 60 条，实际 " + sent.length);
  assert.ok(sent.length >= 58, "不应过度裁剪，实际 " + sent.length);
  assert.equal(sent[0].role, "user", "首条必须是 user");
  assert.equal(sent[sent.length - 1].content, "最后一句");
});

await ok("上下文总量上限 40 万字", async () => {
  const many = [];
  for (let i = 0; i < 60; i++) {
    many.push({ role: i % 2 === 0 ? "user" : "assistant", content: "x".repeat(8000) });
  }
  many.push({ role: "user", content: "最后一句" });

  await worker.fetch(chatRequest({ model: MODELS[0].id, messages: many }), env);
  const sent = JSON.parse(captured.init.body).messages.slice(1);
  const total = sent.reduce((n, m) => n + m.content.length, 0);
  assert.ok(total <= 400000, "总量应 <= 40 万字，实际 " + total);
  assert.ok(sent.length >= 45 && sent.length <= 55, "应裁到 50 条上下，实际 " + sent.length);
  assert.equal(sent[sent.length - 1].content, "最后一句");
});

await ok("/api/models 返回 NVIDIA 静态模型表", async () => {
  const res = await worker.fetch(new Request("https://example.com/api/models?provider=nvidia"), env);
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.provider, "nvidia");
  assert.equal(j.models.length, MODELS.length);
  assert.equal(j.defaultModel, DEFAULT_MODEL);
});

await ok("/api/models 从端砚动态拉模型并过滤非 chat 项", async () => {
  const res = await worker.fetch(new Request("https://example.com/api/models?provider=intern"), env);
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.deepEqual(j.models.map((m) => m.id), ["intern-s2", "internlm/intern-s3-flash"]);
  assert.equal(j.defaultModel, "intern-s2");
  assert.ok(modelCalls.some((u) => u.includes("discovery-api.intern-ai.org.cn")));
});

await ok("/api/models 不支持 POST", async () => {
  const res = await worker.fetch(
    new Request("https://example.com/api/models", { method: "POST" }),
    env
  );
  assert.equal(res.status, 405);
});

await ok("未配置 INTERN_API_KEY 时提示对应 secret 名", async () => {
  const res = await worker.fetch(
    chatRequest({ provider: "intern", model: "intern-s2", messages: [{ role: "user", content: "x" }] }),
    envNoIntern
  );
  assert.equal(res.status, 500);
  const j = await res.json();
  assert.equal(j.error.code, "missing_api_key");
  assert.match(j.error.message, /INTERN_API_KEY/);
});

await ok("切换到书生·端砚：URL / Key / 请求体都正确", async () => {
  const res = await worker.fetch(
    chatRequest({ provider: "intern", model: "intern-s2", messages: [{ role: "user", content: "x" }] }),
    env
  );
  assert.equal(res.status, 200);
  assert.ok(captured.url.startsWith("https://discovery-api.intern-ai.org.cn/v1/"));
  assert.equal(captured.init.headers.Authorization, "Bearer intern-test-key");
  const body = JSON.parse(captured.init.body);
  assert.equal(body.model, "intern-s2");
  assert.equal(body.stream, true);
  assert.equal(body.stream_options, undefined, "端砚不该发 include_usage");
  assert.equal(body.messages[0].role, "system", "内置人格仍然生效");
});

await ok("非法 provider 回落到 NVIDIA", async () => {
  await worker.fetch(
    chatRequest({ provider: "not-exist", model: MODELS[0].id, messages: [{ role: "user", content: "x" }] }),
    env
  );
  assert.ok(captured.url.startsWith("https://integrate.api.nvidia.com/"));
  assert.equal(captured.init.headers.Authorization, "Bearer test-key");
});

await ok("端砚 401 时提示正确的服务商与 secret 名", async () => {
  nextResponses = [new Response("invalid API key", { status: 401 })];
  const res = await worker.fetch(
    chatRequest({ provider: "intern", model: "intern-s2", messages: [{ role: "user", content: "x" }] }),
    env
  );
  assert.equal(res.status, 502);
  const j = await res.json();
  assert.equal(j.error.code, "upstream_auth");
  assert.match(j.error.message, /书生·端砚/);
  assert.match(j.error.message, /INTERN_API_KEY/);
});

await ok("config.js 下发服务商列表且不泄露密钥", async () => {
  const res = await worker.fetch(new Request("https://example.com/config.js"), env);
  const js = await res.text();
  assert.match(js, /window\.APP_PROVIDERS/);
  assert.match(js, /书生·端砚/);
  assert.match(js, /window\.APP_DEFAULT_PROVIDER/);
  assert.doesNotMatch(js, /intern-test-key|test-key/);
});

await ok("触发限流返回 429", async () => {
  let last = null;
  for (let i = 0; i < 62; i++) {
    last = await worker.fetch(
      chatRequest({ messages: [{ role: "user", content: "x" }] }, { "cf-connecting-ip": "1.1.1.1" }),
      env
    );
  }
  assert.equal(last.status, 429);
});

console.log(`\n${passed} 项通过${process.exitCode ? "，存在失败" : ""}\n`);
