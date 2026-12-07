# DeepSeek Worker UI

Cloudflare Workers 上的极简 AI 聊天前端，把请求代理到两套 OpenAI 兼容上游（NVIDIA NIM / 书生·端砚），可随时切换。零依赖、零构建。

## 功能

- **两套服务商一键切换**：顶栏「服务商」下拉在 NVIDIA NIM 与书生·端砚之间切换，各自记住上次选的模型
- 多模型下拉切换（NVIDIA 用静态白名单；端砚从它的 `/v1/models` 动态拉取，所以模型上下线不用重新部署）
- 流式输出 + 精确 token 统计（上游返回 usage 时显示 prompt/completion/speed，否则给出估算值）
- 生成中可点 **停止** 中断（同时取消上游请求，避免继续计费）
- 每条回复支持 **复制**；最后一条支持 **重新生成**（丢弃该条回复后重新请求，不会重复添加提问）
- **一键回退**：用户消息和 AI 消息都能点「回退」，删掉该条及之后的所有消息；点用户消息会把原提问和附件放回输入区方便改了重发，误点还能「撤销」
- 输入框 **+** 可上传文本文件（txt / md / 代码 / json / csv / 日志等）和 **Word 文档（.docx / .docm / .doc）**，正文会被提取后随消息发给模型
- 😈 使用内置人格模板；😇 使用网页端自定义 system prompt
- **持续提示预设**：顶栏下拉随时切换／关闭，选中的预设会随**每一轮**请求发送（😈/😇 都生效）。适合放「始终用中文」「输出用表格」「扮演某角色」这类长期要求；在设置里可新建、编辑、删除
- 本地对话记忆与自定义模板分开存储，可分别清除
- 打赏入口

## 目录

```
src/worker.js        Worker 入口：/api/chat 代理 + /api/models 模型目录 + 动态 /config.js
src/config.js        服务商配置、模型列表、默认模型、内置人格模板（要改的都在这里）
public/index.html    页面结构
public/app.js        前端全部逻辑
public/sse.js        带缓冲的 SSE 解析器（跨 chunk 拆行也能正确解析）
public/docs.js       零依赖 Word 正文提取（docx 解 zip+XML，doc 解 OLE2 片段表）
public/styles.css    样式（暗色主题，CSS 变量驱动）
dev-server.mjs       本地联调用的零依赖服务器
test/                自测脚本
wrangler.toml        Workers 配置（ASSETS 绑定 + run_worker_first）
```

## 部署

```bash
npm i -g wrangler
wrangler login
wrangler secret put NVIDIA_API_KEY   # NVIDIA NIM 的 key（必需）
wrangler secret put INTERN_API_KEY   # 书生·端砚的 key（可选，不配则第二套不可用）
wrangler deploy
```

部署完成后直接打开 Worker 地址即可使用。**两个 key 都只存在 Worker 的环境变量里**，不在代码、不在前端、也不在仓库里。

## 想改的东西

| 想改什么 | 改哪里 |
|---|---|
| 默认服务商 | `src/config.js` → `DEFAULT_PROVIDER` |
| 新增/修改服务商 | `src/config.js` → `PROVIDERS`（`baseUrl` / `secretName` / `supportsUsage` / `modelSource`） |
| 默认模型 | `src/config.js` → `DEFAULT_MODEL`（仅对 NVIDIA 生效） |
| 可选模型 | `src/config.js` → `MODELS`（`id` 必须存在于上游；`persona` 决定用哪份内置模板）。改完跑 `npm run check:models` 核对 |
| 内置人格 | `src/config.js` → `PROMPT_1` ~ `PROMPT_4` |
| 上下文条数/字数上限 | `src/worker.js` → `MAX_MESSAGES` / `MAX_TOTAL_CHARS` / `MAX_MESSAGE_CHARS` |
| 限流 | `src/worker.js` → `RATE_MAX` / `RATE_WINDOW_MS` |
| 持续预设长度 | `src/worker.js` → `MAX_PERSISTENT_PROMPT_CHARS`（默认 8000 字） |
| 附件数量、体积与字数 | `public/app.js` → `MAX_FILES` / `MAX_FILE_BYTES` / `MAX_FILE_CHARS` / `MAX_TOTAL_ATTACH_CHARS` |
| 允许的附件类型 | 文本：`public/app.js` → `TEXT_EXT`；Word：`public/docs.js` → `detectWordKind`；两处都要同步 `index.html` 的 `accept` |

## 本地联调

不装 wrangler 也能在本机跑：

```bash
# Windows PowerShell: $env:NVIDIA_API_KEY="sk-xxx"
NVIDIA_API_KEY=sk-xxx INTERN_API_KEY=xxx node dev-server.mjs
# 打开 http://localhost:8788
```

不带 key 时页面照常打开，只是发送会返回 500（用于验证 UI）。本地也可以把 key 写进 `.dev.vars`（已在 `.gitignore` 里，不会被提交）。

## 自测

```bash
npm i        # 只为测试装 jsdom，部署不需要
npm test     # = 下面三条
node test/run-tests.mjs    # 45 项：SSE 解析器 + Worker 路由/双服务商/模型目录/裁剪/限流/524 重试/持续预设
node test/docs-test.mjs    # 23 项：docx / doc 正文提取（样本由 test/fixtures.mjs 现场构造）
node test/dom-test.mjs     # 29 项：jsdom 里跑真实前端交互（发送/停止/回退/撤销/预设/切换服务商/上传）
```

模型 ID 会随 NVIDIA 目录变动，另有一个**不需要 API key** 的体检脚本：

```bash
npm run check:models        # = node test/check-models.mjs
```

它会读取官方 `GET /v1/models`，逐个探测 `src/config.js` 里的 ID（401 = 可用、410 = 已下线、404 = ID 不存在），发现失效会以非零状态退出，方便挂到定时任务里。若本地设了 `INTERN_API_KEY`，还会顺带列出书生·端砚当前的模型目录。

## 两套服务商

| | NVIDIA NIM | 书生·端砚 Intern InkStone |
|---|---|---|
| Base URL | `https://integrate.api.nvidia.com/v1` | `https://discovery-api.intern-ai.org.cn/v1` |
| 协议 | OpenAI 兼容 | OpenAI 兼容（平台另有 Anthropic 协议入口，本项目只用 OpenAI 那个） |
| Key 环境变量 | `NVIDIA_API_KEY` | `INTERN_API_KEY` |
| 模型来源 | `src/config.js` 静态表（含 `persona` 映射） | 运行时从 `/v1/models` 拉取，缓存 5 分钟 |
| `stream_options.include_usage` | 发送（能显示精确 token 统计） | 不发送（保守兼容）；统计走前端估算 |

**端砚 API Key 怎么来**：登录 [discovery.intern-ai.org.cn](https://discovery.intern-ai.org.cn/) 后进「墨点计划 / Token Plan」控制台，在 **API Key** 区域创建并复制。它是能单独吊销的专用凭证，别把账号主密码写进任何配置。

切到端砚时，前端先请求 `/api/models?provider=intern` 拿列表；Worker 会过滤掉 embedding / 安全 / 语音，以及 `claude` 系（该平台走另一套协议）模型，只留能用于 `/v1/chat/completions` 的。没配 `INTERN_API_KEY` 时会明确提示，不会静默失败。

## 常见错误

| 页面提示 | 含义 | 处理 |
|---|---|---|
| `请求失败（504）/ 上游超时 524` | NVIDIA 源站 100 秒没返回首个 token，通常是上下文太长、附件太大，或该模型在排队 | 清空/缩短对话、减少附件、换模型；Worker 已自动重试一次，仍失败就是上游问题 |
| `请求失败（429）` | 本地限流（60 次/分钟）或上游限流 | 等一分钟；调 `src/worker.js` 的 `RATE_MAX` |
| `上游拒绝访问（401/403）` | 对应服务商的 Key 无效或无该模型权限 | 重新 `wrangler secret put` 错误提示里点名的那个 secret |
| `书生·端砚 的 API Key 未配置` | 没执行 `wrangler secret put INTERN_API_KEY` | 配好后重新部署；或切回 NVIDIA |
| `端砚 模型加载失败` | Key 无效、额度用尽或目录接口抖动 | 看提示里的 detail；先在控制台确认 Key 有效 |
| `上游返回 400` | 消息格式或模型不支持（例如 `stream_options`） | 看响应体里的 detail |
| `上游返回 410 Gone` | 该模型已被 NVIDIA 正式下线（EOL） | 跑 `npm run check:models`，把失效 ID 换成仍在目录里的模型 |
| 上传提示「设了打开密码」 | 加密的 Office 文档会被存成 OLE 容器，不是 zip | 在 Word 里去掉打开密码后另存为 .docx |
| 上传提示「无法识别…文件头 xx xx」 | 扩展名是假的（.doc 改名、下载到的是错误页） | 用 Word 打开后另存为 .docx；把提示里的文件头发我可进一步判断 |

`wrangler tail` 可以看到每次请求的实际状态码（注意 524 是上游返回的，不是你 Worker 崩了）。

## 限额

| 项 | 值 | 改哪里 |
|---|---|---|
| 历史条数 | 60 条 | `src/worker.js` → `MAX_MESSAGES` |
| 单条消息 | 6 万字 | `MAX_MESSAGE_CHARS` |
| 上下文总量 | 40 万字（超出从最早的消息开始丢） | `MAX_TOTAL_CHARS` |
| 附件数量与体积 | 3 个 / 每个 200 KB | `public/app.js` → `MAX_FILES` / `MAX_FILE_BYTES` |
| 附件正文 | 单条 6 万字、合计 6 万字 | `MAX_FILE_CHARS` / `MAX_TOTAL_ATTACH_CHARS` |
| 限流 | 60 次 / 分钟（单 isolate） | `RATE_MAX` |

注意：附件正文最终仍受「单条消息 6 万字」约束——超出的部分会被截断并提示。

## 关于持续预设

预设内容会和内置人格（或 😇 的自定义模板）**合并成一条 system 消息**再发给上游——有些上游只认第一条 system，这样最稳。预设独立于 `custom_system_prompt`，互不覆盖；关掉下拉里的「不使用」就不会发送。

回退是纯前端操作：删掉的只是浏览器里的会话，不会撤回已经发给上游的请求，也不会退还 token。撤销用的是内存快照，刷新页面后就失效了。

## 说明

- 对话历史与自定义模板只存在浏览器 `localStorage`，不会上传到服务端。
- 单次请求超过 `MAX_TOTAL_CHARS` 时会从最早的消息开始裁剪，保证请求不撑爆上游上下文。
- 限流基于 isolate 内存，属于尽力而为的软限制；需要严格限额请自行接 Durable Objects 或 KV。
- 设置面板在手机端可独立上下滑动（打开时锁定背景滚动）；点顶栏「＋ 管理预设…」会自动定位到预设卡片。
- **密钥安全**：所有 API Key 只通过 Worker secret 注入（`NVIDIA_API_KEY` / `INTERN_API_KEY`），前端只拿到服务商名称和模型 ID。切勿把 Key 或账号密码写进源码、README 或提交到仓库。
