---
title: "OpenAI Responses"
published: 2026-10-20
updated: 2026-10-20
verified: 2026-10-20
section: blog
description: "OpenAI Responses 的 HTTP、JSON、请求参数、输出项与流式事件参考"
tags: [ OpenAI, API ]
category: "AI"
lang: "zh-CN"
tabGroup:
  slug: ai/llm/api
  title: "大模型 API 参考"
  id: responses
  label: Responses
  order: 1
---

## 创建 Response

`POST https://api.openai.com/v1/responses`

向模型提交文本或结构化输入项（`input`），返回消息、推理过程、工具调用等输出项（`output`）。无论是输入还是输出，里面的元素都通过
`type` 字段区分。多轮对话的上下文既可以由客户端自己拼接维护，也可以传 `previous_response_id` 或 `conversation` 交给服务端托管。

```http
POST /v1/responses HTTP/1.1
Host: api.openai.com
Authorization: Bearer <OPENAI_API_KEY>
Content-Type: application/json

{
  "model": "gpt-6-astra",
  "instructions": "用中文简短回答。",
  "input": "什么是 HTTP？"
}
```

### 请求头

| 名称                    | 必填 | 说明                            |
|-----------------------|----|-------------------------------|
| `Authorization`       | 是  | `Bearer <API_KEY>` 形式的 API 密钥 |
| `Content-Type`        | 是  | `application/json`            |
| `OpenAI-Organization` | 否  | 指定所属组织                        |
| `OpenAI-Project`      | 否  | 指定所属项目                        |
| `X-Client-Request-Id` | 否  | 调用方自定义的请求 ID，方便查日志对账，但不做幂等去重  |

排查问题时，响应头里的 `x-request-id` 可用于定位具体请求，配额与限流情况见 `x-ratelimit-*`。

## 请求参数

### 模型与输入

| 字段                     | 类型                     | 说明                                                                              |
|------------------------|------------------------|---------------------------------------------------------------------------------|
| `model`                | string                 | 要调用的模型 ID                                                                       |
| `input`                | string / object[]      | 可以直接传一段纯文本，也可以传包含消息、工具结果、历史引用的输入项数组                                             |
| `instructions`         | string / null          | 本次生成的系统/开发者指令；注意用 `previous_response_id` 续接对话时，上一轮的 `instructions` 不会自动继承，需要重新传 |
| `previous_response_id` | string / null          | 续接上一条 Response 的上下文（与 `conversation` 互斥，不能同时传）                                  |
| `conversation`         | string / object / null | 绑定一个服务端会话 ID（或含 `id` 的对象），自动带入该会话历史并把本轮输入输出追加进去                                 |
| `prompt`               | object / null          | 引用平台侧保存的提示词模板（含模板 `id`、可选 `version` 和变量 `variables`）                            |
| `context_management`   | object[] / null        | 上下文管理策略，比如配 `{"type":"compaction","compact_threshold":…}` 开启自动压缩                |
| `truncation`           | string / null          | 超出上下文窗口时的处理方式：默认 `disabled` 直接报错；设为 `auto` 则自动丢弃较早的输入项以塞进窗口                     |

### 输出与生成控制

| 字段                  | 类型              | 说明                                         |
|---------------------|-----------------|--------------------------------------------|
| `max_output_tokens` | integer / null  | 单次输出 token 上限（把可见回复和内部推理 token 都算在内）       |
| `temperature`       | number / null   | 采样温度，范围 `0`～`2`                            |
| `top_p`             | number / null   | 核采样阈值，一般与 `temperature` 二选一调节即可            |
| `text`              | object          | 文本输出控制，里面包含输出格式 `format` 和详略程度 `verbosity` |
| `reasoning`         | object / null   | 推理思考配置（思考力度、摘要详略、跨轮次上下文保留和执行模式）            |
| `include`           | string[] / null | 指定要额外附带返回的细项数据（比如搜索原始结果、加密推理内容等）           |
| `top_logprobs`      | integer / null  | 每个输出位置顺带返回前几个高概率候选 token，范围 `0`～`20`       |
| `moderation`        | object / null   | 随路审核所用的模型及输入/输出审核策略                        |

### 工具

| 字段                    | 类型              | 说明                                                    |
|-----------------------|-----------------|-------------------------------------------------------|
| `tools`               | object[]        | 供模型使用的客户端函数、自定义工具及平台内置工具列表                            |
| `tool_choice`         | string / object | 控制工具调用策略：`none`、`auto`、`required`，或指定特定工具 / 划定可用工具白名单 |
| `parallel_tool_calls` | boolean / null  | 是否允许模型在同一轮里并行发起多个工具调用                                 |
| `max_tool_calls`      | integer / null  | 单次 Response 内所有**内置工具**累计调用的总次数上限（不是每个工具单独算）          |

### 流式、存储与服务配置

| 字段                       | 类型             | 说明                                                          |
|--------------------------|----------------|-------------------------------------------------------------|
| `stream`                 | boolean / null | 设为 `true` 时通过 SSE 流式返回带明确 `event` 类型的事件流                    |
| `stream_options`         | object / null  | 流式附加配置（如 `include_obfuscation`）                             |
| `background`             | boolean / null | 是否放到后台异步执行；开启后初次返回的状态可能是 `queued` 或 `in_progress`           |
| `store`                  | boolean / null | 是否在服务端保存本次 Response 以供后续引用查询（默认 `true`，同时受组织数据策略约束）         |
| `metadata`               | object / null  | 自定义键值对标签（最多 16 组，key 最长 64 字符、value 最长 512 字符）              |
| `service_tier`           | string / null  | 服务处理档位，可用选项取决于模型、账户与项目权限                                    |
| `safety_identifier`      | string / null  | 终端用户的稳定脱敏标识（供安全风控排查，避免直接传真实姓名或邮箱）                           |
| `prompt_cache_key`       | string / null  | 提示词缓存路由键                                                    |
| `prompt_cache_options`   | object         | 新版缓存配置（含缓存模式、TTL、预热与命中诊断）                                   |
| `access_programs`        | object         | 特定领域的专享访问计划（如 `cyber`，需账号开通对应权限）                            |
| `user`                   | string         | 旧版兼容字段，现在建议分别改用 `safety_identifier` 和 `prompt_cache_key`    |
| `prompt_cache_retention` | string / null  | 已弃用的旧版缓存保留策略；新版请改用 `prompt_cache_options.ttl`（注意两者语义并非简单改名） |

## 输入项

### 消息

在 `input` 数组里传消息时，`role` 支持 `user`、`assistant`、`system` 或 `developer`。每条消息的 `content`
可以直接写字符串，也可以传内容块数组；写完整结构时用 `type: "message"` 标识：

```json
[
  {
    "role": "user",
    "content": [
      {
        "type": "input_text",
        "text": "描述这张图片。"
      },
      {
        "type": "input_image",
        "image_url": "https://www.example.com/example.jpg",
        "detail": "auto"
      }
    ]
  }
]
```

| 内容块类型         | 关键字段                                            | 说明                                    |
|---------------|-------------------------------------------------|---------------------------------------|
| `input_text`  | `text`                                          | 普通文本输入                                |
| `input_image` | `image_url` 或 `file_id`，以及可选 `detail`           | 传图片 URL、`data:` base64 URL 或已上传的文件 ID |
| `input_file`  | `file_id` / `file_url` / `file_data`、`filename` | 传已上传文件 ID、远程文件 URL 或内联文件数据（三选一）       |

模型生成的助手消息内容块里，正常回答是 `output_text`，拒答则是 `refusal`。如果你自己维护多轮历史，把上一轮生成的 `output`
项塞回下一轮的 `input` 时，直接保留它们原本的结构即可。

### 工具结果与引用

除了普通对话消息，`input` 数组还能直接放函数执行结果（`function_call_output`）、自定义工具结果、计算机操作（Computer
Use）结果，以及上一轮的工具调用项和推理项；也可以用 `{"type":"item_reference","id":"…"}` 按 ID 直接引用服务端已存的项。

回传函数执行结果的示例：

```json
{
  "model": "gpt-6-astra",
  "previous_response_id": "resp_weather_example",
  "input": [
    {
      "type": "function_call_output",
      "call_id": "call_weather_1",
      "output": "{\"temperature_c\":22,\"condition\":\"晴\"}"
    }
  ]
}
```

注意对号入座时：`function_call_output` 里的 `call_id`，要填模型发起调用时给的那个 `call_id`（如 `call_weather_1`
），而不是那条输出项自身的 `id`（`fc_...`）。

### 多轮状态

在 Responses 接口里维护多轮对话有两种路子：

1. **客户端自己管**：每次请求把之前的历史输入项和模型返回的 `output` 项按顺序拼进新的 `input` 数组里；
2. **交给服务端管**：传 `previous_response_id` 指向刚才那条响应，或者传 `conversation` 绑定会话 ID（这两个参数二选一，不能同时传）。

```json
{
  "model": "gpt-6-astra",
  "previous_response_id": "resp_example",
  "instructions": "继续用中文简短回答。",
  "input": "HTTPS 多了什么？"
}
```

用 `previous_response_id` 续接时，前面攒下的历史上下文依然会一并送进模型并计入输入 token 用量。

## 返回对象

<details>
<summary>查看返回 JSON 示例</summary>

```json
{
  "id": "resp_example",
  "object": "response",
  "created_at": 1792454400,
  "status": "completed",
  "model": "gpt-6-astra",
  "error": null,
  "incomplete_details": null,
  "output": [
    {
      "id": "msg_example",
      "type": "message",
      "status": "completed",
      "role": "assistant",
      "content": [
        {
          "type": "output_text",
          "text": "HTTP 是客户端和服务器交换请求与响应的协议。",
          "annotations": []
        }
      ]
    }
  ],
  "usage": {
    "input_tokens": 20,
    "input_tokens_details": {
      "cached_tokens": 0
    },
    "output_tokens": 15,
    "output_tokens_details": {
      "reasoning_tokens": 0
    },
    "total_tokens": 35
  }
}
```

</details>

### Response 字段

| 字段                                                                 | 说明                                                                                               |
|--------------------------------------------------------------------|--------------------------------------------------------------------------------------------------|
| `id`、`object`                                                      | 响应唯一 ID；`object` 固定为 `response`                                                                  |
| `created_at`、`completed_at`                                        | Unix 秒级时间戳（`completed_at` 仅在生成完成时才有值）                                                            |
| `model`                                                            | 实际处理请求的模型版本                                                                                      |
| `status`                                                           | 当前状态：`queued`、`in_progress`、`completed`、`failed`、`cancelled` 或 `incomplete`                      |
| `error`                                                            | 失败时的错误对象（含 `code`、`message`），正常完成时为 `null`                                                       |
| `incomplete_details`                                               | 状态为 `incomplete` 时说明为什么没生成完（如撞到 `max_output_tokens`、`max_messages`、`content_filter` 或 `steered`） |
| `output`                                                           | 模型产出的输出项数组（里面可能按顺序同时装着推理块、工具调用和最终回复消息）                                                           |
| `usage`                                                            | 输入、输出、缓存命中、推理思考及总 token 用量明细                                                                     |
| `instructions`                                                     | 本轮生效的系统/开发者指令                                                                                    |
| `conversation`、`previous_response_id`                              | 关联的会话与前一条响应 ID                                                                                   |
| `tools`、`tool_choice`、`parallel_tool_calls`、`max_tool_calls`       | 本轮生效的工具配置                                                                                        |
| `text`、`reasoning`                                                 | 本轮生效的文本格式与推理配置                                                                                   |
| `temperature`、`top_p`、`top_logprobs`、`max_output_tokens`           | 本轮生效的采样与长度限制                                                                                     |
| `background`、`service_tier`                                        | 是否后台运行，以及实际走的服务档位                                                                                |
| `metadata`、`prompt`、`safety_identifier`、`user`                     | 自定义元数据、提示词模板引用及用户标识                                                                              |
| `prompt_cache_key`、`prompt_cache_retention`、`prompt_cache_options` | 提示词缓存相关配置                                                                                        |
| `prompt_cache_diagnostics`                                         | 开启缓存对比诊断时返回的详细命中/未命中分析                                                                           |
| `moderation`、`access_programs`                                     | 随路审核结果与实际生效的专享访问计划                                                                               |
| `truncation`                                                       | 生效的输入截断策略                                                                                        |

注意：直接调原生 HTTP 接口时，返回 JSON 顶层**没有** `output_text` 这个字段——文本藏在 `output` 数组里 `type: "message"` 项的
`content` 中（找 `type: "output_text"` 的 `text`）；你在官方 Python/JS SDK 里直接读的 `response.output_text`，其实是 SDK
在客户端帮你遍历拼出来的便捷属性。

### 输出项类型

| `output[].type`                                    | 主要字段与作用                                                       |
|----------------------------------------------------|---------------------------------------------------------------|
| `message`                                          | 助手回复消息，含 `id`、`role`、`status`、`content[]`                     |
| `function_call`                                    | 客户端函数调用，含 `id`、`call_id`、`name`、JSON 字符串 `arguments`、`status` |
| `custom_tool_call`                                 | 自定义工具调用，含 `call_id`、`name` 和自由文本入参 `input`                    |
| `reasoning`                                        | 内部推理项，含 `id`、推理摘要 `summary[]`、可选 `encrypted_content` 等        |
| `web_search_call`                                  | 内置联网搜索动作、状态及可选的来源列表                                           |
| `file_search_call`                                 | 内置文件向量检索的查询词、状态及按需附带的检索结果                                     |
| `code_interpreter_call`                            | 代码解释器使用的容器、生成的 Python 代码、执行状态和输出                              |
| `computer_call`                                    | Computer Use 界面操作动作、调用 ID 与待确认的安全检查                           |
| `mcp_call`、`mcp_list_tools`、`mcp_approval_request` | 远程 MCP 工具调用、工具列表拉取及调用审批请求                                     |
| `image_generation_call`                            | 内置图片生成的状态与产出结果                                                |
| `local_shell_call`、`shell_call`、`apply_patch_call` | 受支持环境下的 Shell 命令执行或文件补丁修改调用                                   |
| `tool_search_call`                                 | 按需搜索并延迟加载工具的相关记录                                              |
| `compaction`                                       | 上下文自动压缩生成的摘要块（后续自己传历史时应原样保留回传）                                |

文本块里的 `output_text.annotations` 会附上引用脚标（如引用了哪个上传文件、网页 URL、文件路径或容器内文件，按注解的 `type`
区分）。

## 工具定义

### 函数工具

注意跟 Chat Completions 的写法有个直观区别：在 Responses 接口里，函数的 `name`、`description`、`parameters` **直接平铺在工具对象顶层
**，外面不再套一层 `"function": { ... }`：

```json
{
  "model": "gpt-6-astra",
  "input": "杭州现在的天气如何？",
  "tools": [
    {
      "type": "function",
      "name": "get_weather",
      "description": "查询指定城市的当前天气。",
      "parameters": {
        "type": "object",
        "properties": {
          "city": {
            "type": "string"
          }
        },
        "required": [
          "city"
        ],
        "additionalProperties": false
      },
      "strict": true
    }
  ],
  "tool_choice": "auto"
}
```

当模型在 `output` 里产出一条 `function_call` 项后，客户端解析里面的 `arguments`、执行本地函数，再在下一轮请求里用前面讲的
`function_call_output` 把结果和 `call_id` 传回去。

### 工具类型目录

| `tools[].type`                      | 配置与执行方式                                                            |
|-------------------------------------|--------------------------------------------------------------------|
| `function`                          | 客户端本地执行；顶层直接配 `name`、`parameters`、`description`、`strict`           |
| `custom`                            | 客户端接收自由格式文本入参；配 `name`、`description`、`format`（纯文本或 grammar 语法规则）   |
| `web_search` / `web_search_preview` | 服务端直接执行联网搜索；可配域名过滤、搜索上下文大小、用户大致位置等                                 |
| `file_search`                       | 服务端检索向量库；需指定 `vector_store_ids`，可配返回条数 `max_num_results`、过滤条件和重排参数 |
| `code_interpreter`                  | 服务端沙箱跑代码；通过 `container` 指定复用已有容器，或让它自动建新容器并挂载文件                    |
| `image_generation`                  | 服务端生成图片；可配尺寸、质量、格式、背景透明度等，结果以 `image_generation_call` 项返回          |
| `computer_use_preview` / `computer` | 声明屏幕分辨率与环境类型；模型给出点击/输入动作，由客户端执行并截屏回传                               |
| `mcp`                               | 连接远程 MCP 服务器；配 `server_label`、地址或连接器、允许的工具白名单、鉴权头及审批策略             |
| `local_shell` / `shell`             | 在客户端或托管容器里跑 Shell 命令，按对应模式处理输出与权限                                  |
| `apply_patch`                       | 模型输出结构化文件补丁，由客户端执行环境校验并落盘修改                                        |
| `tool_search`                       | 工具数量很多时，让模型按需检索并动态加载工具定义（需模型支持）                                    |
| `programmatic_tool_calling`         | 允许通过代码编排方式批量组合调用工具（需模型与执行环境支持）                                     |

各内置工具的详细嵌套参数可查阅文末链接的官方 SDK `ToolParam` 类型定义。

### `tool_choice`

简单控制直接传字符串：`none`（禁止调工具）、`auto`（模型自决）、`required`（至少调一个）。
如果要强制调某个自定义函数，注意同样是平铺写法：`{"type":"function","name":"get_weather"}`；如果只想把本轮可用的工具缩窄到某几个，可以用
`allowed_tools` 传一份白名单；MCP、自定义工具和内置工具也都有各自对应的选择对象。

## 格式化输出与高级配置

### `text`

Responses 把原来散装的 `response_format` 和 `verbosity` 收拢到了顶层的 `text` 对象下面：

- `text.verbosity`：控制回答详略（`low`、`medium`、`high`）；
- `text.format`：控制输出格式，支持 `{"type":"text"}`、`{"type":"json_object"}` 或严格遵循 JSON Schema 的
  `{"type":"json_schema", ...}`（注意 `name`、`strict`、`schema` 也是直接平铺在 `format` 里）：

```json
{
  "text": {
    "format": {
      "type": "json_schema",
      "name": "city_result",
      "strict": true,
      "schema": {
        "type": "object",
        "properties": {
          "city": {
            "type": "string"
          }
        },
        "required": [
          "city"
        ],
        "additionalProperties": false
      }
    }
  }
}
```

### `reasoning`

| 字段                 | 取值与作用                                                               |
|--------------------|---------------------------------------------------------------------|
| `effort`           | 思考力度：`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`（按模型支持范围选） |
| `summary`          | 是否让模型顺带输出一份可读的推理过程摘要：`auto`、`concise`、`detailed`                    |
| `context`          | 多轮对话中保留哪些历史推理块：`auto`、`current_turn`、`all_turns`                    |
| `mode`             | 推理执行模式（如 `standard` 或 `pro`，取决于模型是否提供）                              |
| `generate_summary` | 已弃用的老字段，现在改用 `summary`                                              |

如果你不让服务端保存状态（`store: false`），但又想在多轮对话及工具调用之间无损传递模型的内部推理状态，可以在请求里加上
`include: ["reasoning.encrypted_content"]`，拿到加密后的推理块并在下一轮原样塞回 `input`。

### `include`

想让响应里额外带回默认省略的详细数据时，可以在 `include` 数组里按需填入下面这些路径：

- `file_search_call.results`（文件检索命中的具体片段）
- `web_search_call.results`、`web_search_call.action.sources`（联网搜索结果与参考来源）
- `message.input_image.image_url`、`computer_call_output.output.image_url`（输入图片或截屏的 URL）
- `code_interpreter_call.outputs`（代码解释器的详细输出）
- `reasoning.encrypted_content`（无状态多轮续接用的加密推理内容）
- `message.output_text.logprobs`（输出文本的 token 概率）

### 缓存、审核与访问计划

- **`prompt_cache_options`**：包含缓存模式 `mode`（`implicit` / `explicit`）、保留期 `ttl`（如 `30m`）、缓存预热 `prewarm`
  以及对比诊断 `comparison_response_id`。开启诊断后，响应里的 `prompt_cache_diagnostics` 会告诉你这次缓存为什么没命中、和指定的上一条请求差在哪。
- **`moderation`**：指定审核模型 `model`，并可分别把 `policy.input.mode` 和 `policy.output.mode` 设为 `score`（仅打分）或
  `block`（违规拦截）。
- **`access_programs`**：如 `access_programs.cyber` 可选 `standard`、`daybreak_blue`、`daybreak_red`（需账户具备对应计划权限）。

## 流式事件

开启 `stream: true` 后，Responses 会推送语义非常清晰的 SSE 事件流——不再像旧接口那样所有东西都塞在同一种 `chunk` 里，而是用
`event:` 行明确区分「整体生命周期 → 输出项（item） → 内容块（part） → 文本/参数增量（delta）」四个层级：

```text
event: response.created
data: {"type":"response.created","sequence_number":0,"response":{"id":"resp_example","object":"response","status":"in_progress","output":[]}}

event: response.output_text.delta
data: {"type":"response.output_text.delta","sequence_number":3,"item_id":"msg_example","output_index":0,"content_index":0,"delta":"你好","logprobs":[]}

event: response.output_text.done
data: {"type":"response.output_text.done","sequence_number":4,"item_id":"msg_example","output_index":0,"content_index":0,"text":"你好","logprobs":[]}

event: response.completed
data: {"type":"response.completed","sequence_number":7,"response":{"id":"resp_example","object":"response","status":"completed","output":[{"id":"msg_example","type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"你好","annotations":[]}]}]}}
```

（上面为了简洁省掉了中间的 `output_item.added`、`content_part.added` 等过渡事件，所以示例里的 `sequence_number` 跳号了。）

### 生命周期与内容事件

| 事件名称                                                                    | 代表什么阶段                                        |
|-------------------------------------------------------------------------|-----------------------------------------------|
| `response.created`、`response.queued`、`response.in_progress`             | 响应已创建、排队中、开始生成（具体推哪些取决于是否后台运行）                |
| `response.completed`                                                    | 整次生成圆满结束，事件里的 `response` 带着完整输出和最终 `usage` 用量 |
| `response.failed`、`response.incomplete`                                 | 生成失败或半途截断（注意不能当成正常完成处理）                       |
| `response.output_item.added` / `.done`                                  | `output` 数组里新开了一个输出项 / 该输出项生成完毕               |
| `response.content_part.added` / `.done`                                 | 消息内部新开了一个内容块 / 该内容块生成完毕                       |
| `response.output_text.delta` / `.done`                                  | 正文文本的增量片段 / 该段文本的完整定稿                         |
| `response.output_text.annotation.added`                                 | 正文里新增了一条引用脚标注解                                |
| `response.refusal.delta` / `.done`                                      | 拒答文本的增量片段 / 完整拒答文本                            |
| `response.reasoning_summary_part.*`、`response.reasoning_summary_text.*` | 推理摘要块及其文本的增量与完成事件                             |
| `response.reasoning_text.*`                                             | 推理正文的增量与完成事件（仅支持公开推理文本的模型会发）                  |
| `error`                                                                 | 流式传输中途出错（哪怕一开始 HTTP 状态码是 200，半路也可能收到它）        |

### 工具与专用事件

- **函数与自定义工具入参**：分别走 `response.function_call_arguments.delta` / `.done` 和
  `response.custom_tool_call_input.delta` / `.done`；
- **平台内置工具**：联网搜索、文件检索、代码解释器、图片生成、MCP、Shell、补丁和工具搜索都有各自专属的状态变化与增量事件（完整枚举见文末的官方事件类型源码）。

**流式拼接小贴士**：

1. 先看 `item_id`（或 `output_index`）定位是哪一个输出项，再看 `content_index` 定位是里面的哪一个内容块；
2. 收到 `.delta` 事件时往缓冲区里追加增量；随后收到的 `.done` 事件里已经带了这段文本或参数的**完整结果**
   ，可以直接拿来覆盖校验，千万别再往缓冲区后面追加一遍；
3. **Responses 的流式输出没有 `data: [DONE]`**，判断流是否结束，一律看 `response.completed`、`response.failed` 或
   `response.incomplete` 这几个生命周期终止事件。

## 错误

请求本身不合法时，HTTP 直接返回非 200 状态码和 `error` 对象；而如果请求已经受理并创建了 Response，执行中途出错或截断则会体现在
Response 对象的 `status: "failed"`（配 `error` 字段）或 `status: "incomplete"`（配 `incomplete_details` 字段）上。

```json
{
  "error": {
    "message": "The request contains an unsupported parameter.",
    "type": "invalid_request_error",
    "param": "reasoning",
    "code": "unsupported_parameter"
  }
}
```

常见 HTTP 状态码排查方向：`400` 查参数拼写与当前模型支持范围，`401` 查 API Key，`403` 查组织/项目权限，`404` 查模型名或引用的资源
ID 是否存在，`429` 区分是触发速率限制还是账户欠费，`5xx` 做有限次数的指数退避重试。

## 参考文档

- [Responses 概览](https://developers.openai.com/api/reference/responses/overview)
- [创建接口](https://developers.openai.com/api/reference/resources/responses/methods/create)
- [流式事件](https://developers.openai.com/api/reference/resources/responses/streaming-events)
- [官方 SDK 顶层参数](https://github.com/openai/openai-python/blob/8968560fb926240aea5fed8ee24e189eade57118/src/openai/types/responses/response_create_params.py)
- [输入项定义](https://github.com/openai/openai-python/blob/8968560fb926240aea5fed8ee24e189eade57118/src/openai/types/responses/response_input_param.py)
- [工具类型目录](https://github.com/openai/openai-python/blob/8968560fb926240aea5fed8ee24e189eade57118/src/openai/types/responses/tool_param.py)
- [输出项目录](https://github.com/openai/openai-python/blob/8968560fb926240aea5fed8ee24e189eade57118/src/openai/types/responses/response_output_item.py)
- [事件类型目录](https://github.com/openai/openai-python/blob/8968560fb926240aea5fed8ee24e189eade57118/src/openai/types/responses/response_stream_event.py)
