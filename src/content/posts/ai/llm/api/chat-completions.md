---
title: "OpenAI Chat Completions"
published: 2026-10-20
updated: 2026-10-20
verified: 2026-10-20
section: blog
description: "大模型 Chat Completions / Responses / Messages 调用接口格式参考"
tags: [ OpenAI, Anthropic, API ]
category: "AI"
lang: "zh-CN"
tabGroup:
  slug: ai/llm/api
  title: "大模型 API 参考"
  id: chat-completions
  label: Chat Completions
  order: 0
---

## 创建 Chat Completion

`POST https://api.openai.com/v1/chat/completions`

传入对话消息列表 `messages`，让模型生成下一条助手回复。这个接口本身不保存会话状态，多轮对话时需要把之前的聊天记录一并塞进
`messages` 传过去；响应里的 `id` 只是本次调用的编号，不能拿来恢复上下文。至于支持哪些输入类型、工具和参数，取决于你选的
`model`。

```http
POST /v1/chat/completions HTTP/1.1
Host: api.openai.com
Authorization: Bearer <OPENAI_API_KEY>
Content-Type: application/json

{
  "model": "gpt-6-astra",
  "messages": [
    {"role": "developer", "content": "用中文简短回答。"},
    {"role": "user", "content": "什么是 HTTP？"}
  ]
}
```

### 请求头

| 名称                    | 必填 | 说明                            |
|-----------------------|----|-------------------------------|
| `Authorization`       | 是  | `Bearer <API_KEY>` 形式的 API 密钥 |
| `Content-Type`        | 是  | `application/json`            |
| `OpenAI-Organization` | 否  | 指定所属组织（一把密钥关联多个组织时使用）         |
| `OpenAI-Project`      | 否  | 指定所属项目                        |
| `X-Client-Request-Id` | 否  | 调用方自定义的请求 ID，方便查日志对账，但不做幂等去重  |

排查问题时，响应头里的 `x-request-id` 可以用来定位具体请求，配额与限流情况看 `x-ratelimit-*`。

## 请求参数

### 必填字段

| 字段         | 类型       | 说明                 |
|------------|----------|--------------------|
| `model`    | string   | 要调用的模型 ID          |
| `messages` | object[] | 完整的对话消息列表，具体结构见下一节 |

### 生成与采样

| 字段                      | 类型                       | 说明                                                           |
|-------------------------|--------------------------|--------------------------------------------------------------|
| `max_completion_tokens` | integer / null           | 生成 token 的上限（把可见文本和内部推理 token 都算在内）                          |
| `temperature`           | number / null            | 采样温度，范围 `0`～`2`。一般和 `top_p` 二选一调节即可，不用两个一起改                  |
| `top_p`                 | number / null            | 核采样（nucleus sampling）的累计概率阈值                                 |
| `frequency_penalty`     | number / null            | 范围 `-2`～`2`，某个词出现次数越多，越抑制它继续重复                               |
| `presence_penalty`      | number / null            | 范围 `-2`～`2`，只要某个词出现过就施加惩罚，鼓励模型聊新话题                           |
| `stop`                  | string / string[] / null | 最多设 4 个停止词，一旦生成出这些词就立刻停笔（停止词本身不会包含在返回文本里）；部分推理模型不支持          |
| `n`                     | integer / null           | 对同一输入一次生成几条候选回复，结果都在 `choices` 里；注意所有候选消耗的 token 都会计费        |
| `logit_bias`            | object / null            | 手动压低或抬高特定 token ID 的出现概率，偏置范围 `-100`～`100`                   |
| `logprobs`              | boolean / null           | 是否返回每个输出 token 的对数概率                                         |
| `top_logprobs`          | integer / null           | 每个位置顺带返回前几个高概率候选 token（范围 `0`～`20`，需先开启 `logprobs: true`）    |
| `seed`                  | integer / null           | Beta 参数，尽量让多次采样结果保持一致；不保证绝对确定性，排查波动时可对照 `system_fingerprint` |

### 输出、推理与工具

| 字段                    | 类型              | 说明                                                                         |
|-----------------------|-----------------|----------------------------------------------------------------------------|
| `modalities`          | string[] / null | 要模型输出哪些模态，比如 `["text"]` 或 `["text", "audio"]`                              |
| `audio`               | object / null   | 音频输出的音色与格式配置（当 `modalities` 包含 `"audio"` 时必填）                              |
| `response_format`     | object          | 约束输出格式：普通文本、合法 JSON 对象，或严格遵循指定的 JSON Schema                                |
| `reasoning_effort`    | string / null   | 推理思考力度，可选 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`（具体支持哪几档看模型） |
| `verbosity`           | string / null   | 回答的啰嗦/详略程度：`low`、`medium`、`high`                                           |
| `prediction`          | object / null   | 当你已经知道输出的大部分内容（比如改写代码）时预先传给模型以加速生成，需模型支持 Predicted Outputs                 |
| `tools`               | object[]        | 供模型调用的函数工具或自定义文本工具列表                                                       |
| `tool_choice`         | string / object | 控制调不调工具：`none`（不调）、`auto`（模型自己定）、`required`（必须调），或直接指定某一个工具                |
| `parallel_tool_calls` | boolean         | 是否允许模型在同一轮回复里同时发起多个工具调用                                                    |
| `web_search_options`  | object          | 联网搜索配置（仅对内置搜索能力的模型生效）                                                      |
| `moderation`          | object / null   | 顺带对输入和输出做安全审核的配置，包含审核所用的 `model` 和可选 `policy`                              |

### 流式、存储与缓存

| 字段                     | 类型             | 说明                                                                     |
|------------------------|----------------|------------------------------------------------------------------------|
| `stream`               | boolean / null | 设为 `true` 时走 SSE 流式返回，每个分片对象的 `object` 会变成 `chat.completion.chunk`     |
| `stream_options`       | object / null  | 流式附加配置（仅 `stream: true` 时有效），比如让流末尾多推一条包含总用量的 chunk                    |
| `store`                | boolean / null | 是否在平台侧保存本次请求与回复（同时受组织的数据保留策略约束）                                        |
| `metadata`             | object / null  | 自定义键值对标签（最多 16 组，key 最长 64 字符，value 最长 512 字符）                         |
| `service_tier`         | string / null  | 服务处理档位，如 `auto`、`default`、`flex`、`scale`、`priority`、`fast`（需账号项目有对应权限） |
| `safety_identifier`    | string / null  | 终端用户的稳定脱敏标识（最长 128 字符，供风控排查，别直接传真实姓名或邮箱）                               |
| `prompt_cache_key`     | string / null  | 提示词缓存路由键，帮相似前缀的请求更容易分到同一缓存池；注意它只管缓存分流，不能代替 `messages` 传历史              |
| `prompt_cache_options` | object         | 新版提示词缓存配置，含 `mode` 与 `ttl`（仅支持该特性的模型可用）                                |

### 已弃用或兼容字段

| 字段                       | 类型              | 现在该用哪个字段替代                                                               |
|--------------------------|-----------------|--------------------------------------------------------------------------|
| `max_tokens`             | integer / null  | 改用 `max_completion_tokens`（老字段在部分推理模型上直接报错）                              |
| `functions`              | object[]        | 改用 `tools`                                                               |
| `function_call`          | string / object | 改用 `tool_choice`                                                         |
| `user`                   | string          | 拆成了两个字段：想优化缓存命中用 `prompt_cache_key`，传风控用户标识用 `safety_identifier`         |
| `prompt_cache_retention` | string / null   | 旧版缓存保留期（`in_memory` 或 `24h`）；新版改用 `prompt_cache_options.ttl`，注意两者语义不完全相同 |

## 消息对象

### `messages[].role`

| 角色          | 用来干什么                    | 常用字段                                               |
|-------------|--------------------------|----------------------------------------------------|
| `developer` | 开发者指令（优先级高于用户消息，是否支持看模型） | `content`、可选 `name`                                |
| `system`    | 系统指令（与 `developer` 类似）   | `content`、可选 `name`                                |
| `user`      | 用户发出的提问或内容               | `content`、可选 `name`                                |
| `assistant` | 模型之前的回复，或发起的工具调用         | `content`、`tool_calls`、`refusal`、`audio`、可选 `name` |
| `tool`      | 客户端执行完工具后回传的结果           | `tool_call_id`、`content`                           |
| `function`  | 已弃用的旧版函数结果角色             | `name`、`content`                                   |

`developer` 和 `system` 的 `content` 可以直接传字符串，也可以传文本块数组；`user` 的 `content` 除了文本，还能塞进图片、音频和文件块；当
`assistant` 消息是在发起工具调用时，它的 `content` 可以是 `null` 或空。

### 内容块

| `type`        | 写法示例                                                               | 说明                                                |
|---------------|--------------------------------------------------------------------|---------------------------------------------------|
| `text`        | `{"type":"text","text":"你好"}`                                      | 普通文本                                              |
| `image_url`   | `{"type":"image_url","image_url":{"url":"…","detail":"auto"}}`     | 远程图片链接，或带 base64 的 `data:` URL；`detail` 可选档位依模型而定 |
| `input_audio` | `{"type":"input_audio","input_audio":{"data":"…","format":"wav"}}` | base64 编码的音频数据，格式支持 `wav` 或 `mp3`                 |
| `file`        | `{"type":"file","file":{"file_id":"file_…"}}`                      | 引用已上传的文件 ID，也可按接口要求直接内联传 `file_data` 和 `filename` |
| `refusal`     | `{"type":"refusal","refusal":"…"}`                                 | 助手消息里的拒答说明                                        |

带图片的提问示例：

```json
[
  {
    "role": "user",
    "content": [
      {
        "type": "text",
        "text": "描述这张图片。"
      },
      {
        "type": "image_url",
        "image_url": {
          "url": "https://www.example.com/example.jpg",
          "detail": "auto"
        }
      }
    ]
  }
]
```

### 多轮消息

多轮对话时，必须把前面每一轮的对话历史按顺序拼在 `messages` 里一块发过去。返回 JSON 里的 `id` 只是单次响应的编号，不能指望传个
`id` 让服务端自动帮你把上下文接上。

```json
{
  "model": "gpt-6-astra",
  "messages": [
    {
      "role": "system",
      "content": "用中文简短回答。"
    },
    {
      "role": "user",
      "content": "什么是 HTTP？"
    },
    {
      "role": "assistant",
      "content": "HTTP 是客户端和服务器交换请求与响应的协议。"
    },
    {
      "role": "user",
      "content": "HTTPS 多了什么？"
    }
  ]
}
```

## 返回对象

<details>
<summary>查看返回 JSON 示例</summary>

```json
{
  "id": "chatcmpl_example",
  "object": "chat.completion",
  "created": 1792454400,
  "model": "gpt-6-astra",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "HTTP 是客户端和服务器交换请求与响应的协议。",
        "refusal": null
      },
      "logprobs": null,
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "prompt_tokens": 20,
    "completion_tokens": 15,
    "total_tokens": 35
  }
}
```

</details>

### Chat Completion

| 字段                   | 类型            | 说明                    |
|----------------------|---------------|-----------------------|
| `id`                 | string        | 本次响应的唯一 ID            |
| `object`             | string        | 固定为 `chat.completion` |
| `created`            | integer       | Unix 秒级时间戳            |
| `model`              | string        | 实际处理请求的模型具体版本         |
| `choices`            | object[]      | 候选回复列表，按 `index` 区分   |
| `usage`              | object / null | 本次消耗的 token 统计与明细     |
| `service_tier`       | string / null | 实际走的服务档位（可能与请求时填的不同）  |
| `system_fingerprint` | string / null | 后端运行环境指纹（注意不是输出内容的哈希） |
| `metadata`           | object / null | 附加元数据                 |
| `moderation`         | object / null | 开启随路审核时返回的输入/输出审核结果   |

### `choices[]`

| 字段                      | 说明                                                           |
|-------------------------|--------------------------------------------------------------|
| `index`                 | 候选回复的序号（从 `0` 开始）                                            |
| `message.role`          | 回复角色，固定是 `assistant`                                         |
| `message.content`       | 生成的文本内容；如果模型决定调工具或拒答，这里可能是 `null`，别盲目直接读                     |
| `message.tool_calls`    | 模型要求调用的函数或自定义工具列表                                            |
| `message.refusal`       | 模型拒答时的说明文本，正常回答时为 `null`                                     |
| `message.audio`         | 音频输出内容，含音频 `id`、base64 `data`、`expires_at` 和文字稿 `transcript` |
| `message.annotations`   | 附加注解（例如联网搜索引用到的网页 URL、标题和正文起止位置）                             |
| `message.function_call` | 已弃用的旧版函数调用字段                                                 |
| `logprobs`              | 开启概率输出后，每个 token 的对数概率、UTF-8 字节及前几名候选列表                      |
| `finish_reason`         | 这条候选回复为什么停下来                                                 |

常见的 `finish_reason` 值：

- `stop`：正常回答完毕，或者遇到了你设的 `stop` 停止词；
- `length`：撞到了 `max_completion_tokens` 上限被截断；
- `tool_calls`：模型停下来等你执行工具并回传结果；
- `content_filter`：触发安全过滤被拦截；
- `function_call`：旧版函数调用的结束标记。

### `usage`

| 字段                                                     | 说明                                         |
|--------------------------------------------------------|--------------------------------------------|
| `prompt_tokens`                                        | 输入消耗的 token 数                              |
| `completion_tokens`                                    | 生成消耗的 token 数                              |
| `total_tokens`                                         | 输入 + 生成的 token 总数                          |
| `prompt_tokens_details.cached_tokens`                  | 输入里命中缓存的 token 数                           |
| `prompt_tokens_details.audio_tokens`                   | 音频输入占用的 token 数                            |
| `completion_tokens_details.reasoning_tokens`           | 内部推理思考消耗的 token 数（已计入 `completion_tokens`） |
| `completion_tokens_details.audio_tokens`               | 音频输出占用的 token 数                            |
| `completion_tokens_details.accepted_prediction_tokens` | 预测输出（`prediction`）里被模型采纳的 token 数          |
| `completion_tokens_details.rejected_prediction_tokens` | 预测输出里被模型推翻重写的 token 数                      |

## 工具调用

### 函数工具定义

普通函数工具的 `tools[].type` 填 `function`，具体签名和参数 Schema 放在 `tools[].function` 里：

```json
{
  "model": "gpt-6-astra",
  "messages": [
    {
      "role": "user",
      "content": "杭州现在的天气如何？"
    }
  ],
  "tools": [
    {
      "type": "function",
      "function": {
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
    }
  ],
  "tool_choice": "auto"
}
```

其中 `name` 是函数名，`description` 告诉模型什么时候该调它，`parameters` 是参数的 JSON Schema。开启 `strict: true` 后模型会严格按
Schema 生成参数（但你写的 Schema 也必须符合 OpenAI 支持的严格子集要求，比如必填字段和 `additionalProperties: false`
）。如果想强制模型本轮必须调某一个函数，可以把 `tool_choice` 写成 `{"type":"function","function":{"name":"get_weather"}}`。

### 调用与回传

注意模型返回的 `arguments` 是一个**还没解析的 JSON 字符串**，需要客户端自己 `JSON.parse`、校验参数、跑完本地函数，再把结果装进一条
`role: "tool"` 的消息里传回去。
下面只贴了往 `messages` 数组末尾追加的两条消息；实际发请求时，前面的历史消息和 `tools` 定义也都要原样带上：

```json
[
  {
    "role": "assistant",
    "content": null,
    "tool_calls": [
      {
        "id": "call_weather_1",
        "type": "function",
        "function": {
          "name": "get_weather",
          "arguments": "{\"city\":\"杭州\"}"
        }
      }
    ]
  },
  {
    "role": "tool",
    "tool_call_id": "call_weather_1",
    "content": "{\"temperature_c\":22,\"condition\":\"晴\"}"
  }
]
```

如果模型一轮里并行发起了多个 `tool_calls`，你必须为每一个 `tool_call_id` 都回传一条对应的 `role: "tool"` 结果消息，不能漏掉。

### 自定义文本工具

如果不想让模型拼 JSON 转义字符串（比如直接输出一段代码或特定语法的文本），可以用自定义工具：
`{"type":"custom","custom":{"name":"…","description":"…","format":{"type":"text"}}}`，还可以配 grammar
语法规则来约束输出格式。此时模型生成的工具入参会放在 `custom.input` 里，而不是 `function.arguments`。

## 格式化输出与高级配置

### `response_format`

默认 `{"type":"text"}` 输出普通自由文本；`{"type":"json_object"}` 只保证输出是个合法 JSON，但不保证字段名；想要模型严格按指定结构返回，用
`json_schema`：

```json
{
  "type": "json_schema",
  "json_schema": {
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
```

哪怕开了 `strict: true` 的 `json_schema`，代码里解析前也一定要先看一眼 `refusal` 和 `finish_reason`：如果模型因为安全原因拒答，或者撞到
token 上限（`finish_reason: "length"`）话没说完，拿到的 `content` 就不是完整合法的 JSON。

### `audio`、`prediction` 与搜索

- **`audio`**：配置音频输出的音色 `voice` 与格式 `format`（如 `wav`、`mp3`、`flac`、`opus`、`pcm16`，具体看音频模型支持情况），需配合
  `modalities` 一起用。
- **`prediction`**：格式为 `{"type":"content","content":"已知的大部分输出内容"}`，其中的 `content` 也可以传文本块数组。
- **`web_search_options`**：配置联网搜索上下文大小 `search_context_size`（`low`、`medium`、`high`）以及可选的用户大致位置
  `user_location`（例如 `{"type":"approximate","approximate":{"country":"CN","city":"杭州","timezone":"Asia/Shanghai"}}`
  ，里面还可以加 `region`）。

### 缓存与审核

- **提示词缓存**：新版 `prompt_cache_options` 支持设置 `mode: "implicit" | "explicit"` 和 `ttl: "30m"`。用显式模式（
  `explicit`）时，可以在支持该能力的内容块上打缓存断点（具体支持哪些模型、最多几个断点以模型文档为准）。至于
  `prompt_cache_key`，它只帮后端把相似请求路由到同一缓存桶，不能代替上传历史消息。
- **随路审核**：`moderation` 的写法如
  `{"model":"omni-moderation-latest","policy":{"input":{"mode":"score"},"output":{"mode":"block"}}}`。注意打分模式（
  `score`）和拦截模式（`block`）的行为不同，审核结果放在响应的 `moderation` 字段里，别跟模型的正文输出混在一起。

## 流式事件

把请求里的 `stream` 设为 `true` 即可开启 SSE 流式输出；如果还想要在流结束时拿到本次的 token 用量统计，记得加上
`"stream_options":{"include_usage":true}`。

每条 SSE `data:` 事件都是一个 `chat.completion.chunk` JSON 对象，事件之间用空行隔开（下面为了易读省掉了部分无关字段）：

```text
data: {"id":"chatcmpl_example","object":"chat.completion.chunk","created":1792454400,"model":"gpt-6-astra","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}

data: {"id":"chatcmpl_example","object":"chat.completion.chunk","created":1792454400,"model":"gpt-6-astra","choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":null}]}

data: {"id":"chatcmpl_example","object":"chat.completion.chunk","created":1792454400,"model":"gpt-6-astra","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: {"id":"chatcmpl_example","object":"chat.completion.chunk","created":1792454400,"model":"gpt-6-astra","choices":[],"usage":{"prompt_tokens":8,"completion_tokens":2,"total_tokens":10}}

data: [DONE]
```

### chunk 拼接规则

| 字段                                      | 客户端怎么拼接处理                               |
|-----------------------------------------|-----------------------------------------|
| `choices[].index`                       | 按 `index` 分别维护每条候选回复（别把多条候选混成一坨）        |
| `delta.role`                            | 记录消息角色，一般只在第一个分片里出现一次                   |
| `delta.content`                         | 往正文后面追加文本片段（可能为空字符串或不存在）                |
| `delta.refusal`                         | 单独拼接拒答说明文本                              |
| `delta.tool_calls[].index`              | 同一条候选内部的工具调用序号，靠它对号入座拼接各个工具调用           |
| `delta.tool_calls[].function.arguments` | 先当普通字符串一路拼起来，等流结束收齐了再 `JSON.parse`      |
| `finish_reason`                         | 非空时代表这条候选已经生成完毕（后面可能还会跟一条汇总用量的事件）       |
| `usage`                                 | 开启 `include_usage` 后在末尾推过来的总用量；中途断流则拿不到 |

自己写底层流式解析时要注意：**网卡一次 `read()` 读上来的字节块，不一定刚好切在 SSE 事件边界上**。一定要先按空行（`\n\n`
）切分出完整事件，把同一事件里的 `data:` 行拼好后再调 `JSON.parse`；最后的 `data: [DONE]` 只是结束暗号，不是合法
JSON，别直接丢给解析器。

## 错误

```json
{
  "error": {
    "message": "Invalid value for a request parameter.",
    "type": "invalid_request_error",
    "param": "messages",
    "code": "invalid_value"
  }
}
```

| HTTP 状态码      | 常见排查方向                                                       |
|---------------|--------------------------------------------------------------|
| `400`         | 请求 JSON 语法不对、参数类型写错、当前模型不支持某参数，或超出了上下文窗口上限                   |
| `401`         | API Key 没传、写错或已失效                                            |
| `403`         | 当前组织、项目或账号没有访问该模型/功能的权限                                      |
| `404`         | 模型名称拼错，或者引用的文件/资源 ID 不存在                                     |
| `429`         | 触发并发/RPM/TPM 限流，或者账户余额不足（先看 `error.code` 区分是限流还是欠费，欠费别死循环重试） |
| `500` / `503` | 服务端偶发故障或过载，建议按响应头做指数退避并限制最大重试次数                              |

## 参考文档

- [Chat Completions 概览](https://developers.openai.com/api/reference/chat-completions/overview)
- [创建接口与嵌套字段](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
- [流式事件](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events)
- [官方 Python SDK 参数定义](https://github.com/openai/openai-python/blob/8968560fb926240aea5fed8ee24e189eade57118/src/openai/types/chat/completion_create_params.py)
- [官方 SDK 返回对象目录](https://github.com/openai/openai-python/tree/8968560fb926240aea5fed8ee24e189eade57118/src/openai/types/chat)
