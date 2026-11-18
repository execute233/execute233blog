---
title: "Anthropic Messages"
published: 2026-10-20
updated: 2026-10-20
verified: 2026-10-20
section: blog
description: "Anthropic Messages 的 HTTP、JSON、请求参数、内容块、工具调用与流式事件参考"
tags: [ Anthropic, API ]
category: "AI"
lang: "zh-CN"
tabGroup:
  slug: ai/llm/api
  title: "大模型 API 参考"
  id: anthropic-messages
  label: Anthropic Messages
  order: 2
---

## 创建 Message

`POST https://api.anthropic.com/v1/messages`

提交对话消息列表 `messages`，让 Claude 生成一条由内容块数组（`content[]`）组成的助手回复。注意在 Anthropic 的接口设计里，系统提示词不塞在 `messages` 数组里，而是单独放在顶层的 `system` 字段。

```http
POST /v1/messages HTTP/1.1
Host: api.anthropic.com
x-api-key: <ANTHROPIC_API_KEY>
anthropic-version: 2023-06-01
Content-Type: application/json

{
  "model": "claude-opus-5-5",
  "max_tokens": 1024,
  "system": "用中文简短回答。",
  "messages": [{"role": "user", "content": "什么是 HTTP？"}]
}
```

### 请求头

| 名称                          | 必填     | 说明                                                  |
|-----------------------------|--------|-----------------------------------------------------|
| `x-api-key`                 | 是      | Anthropic API 密钥（注意不是 `Authorization: Bearer`）      |
| `anthropic-version`         | 建议显式指定 | 接口协议版本，通常填 `2023-06-01`                             |
| `Content-Type`              | 是      | `application/json`                                  |
| `anthropic-beta`            | 否      | 开启特定 Beta 新特性时传对应的特性标识（多个用逗号分隔）                     |
| `anthropic-workspace-id`    | 否      | 当密钥关联多个 Workspace 时指定归属空间（对应 SDK 的 `workspace_id`）  |
| `anthropic-user-profile-id` | 否      | 指定请求归属的用户档案，需对应 Beta 权限（对应 SDK 的 `user_profile_id`） |

排查问题时，响应头里的 `request-id` 可用于定位具体请求；限流与冷却时间见 `retry-after` 和 `anthropic-ratelimit-*`。

## 请求参数

### 必填字段

| 字段           | 类型       | 说明                                                 |
|--------------|----------|----------------------------------------------------|
| `model`      | string   | 要调用的模型 ID                                          |
| `max_tokens` | integer  | 最大输出 token 数（必填，模型说完会自然停笔；在支持缓存预热的配置下也可传 `0` 仅做预热） |
| `messages`   | object[] | 对话消息列表，每条包含 `role` 与 `content`                     |

### 指令、生成与工具

| 字段               | 类型                | 说明                                                                               |
|------------------|-------------------|----------------------------------------------------------------------------------|
| `system`         | string / object[] | 顶层系统提示词；既可以直接传字符串，也可以传文本块数组（比如要给系统提示加缓存断点时）                                      |
| `stop_sequences` | string[]          | 自定义停止词列表；命中时响应的 `stop_reason` 为 `"stop_sequence"`，并在 `stop_sequence` 字段告诉你撞到了哪个词 |
| `stream`         | boolean           | 是否开启 SSE 流式返回                                                                    |
| `thinking`       | object            | 扩展思考（Extended Thinking）配置，支持的模式与默认行为依模型而定                                        |
| `output_config`  | object            | 控制输出格式（如 JSON Schema）和思考力度 `effort`                                              |
| `tools`          | object[]          | 供模型调用的客户端工具和服务端内置工具定义                                                            |
| `tool_choice`    | object            | 控制工具调用策略：自动决策、强制必调、指定某一个工具，或彻底禁用工具                                               |

### 缓存与执行配置

| 字段              | 类型            | 说明                                            |
|-----------------|---------------|-----------------------------------------------|
| `cache_control` | object / null | 顶层自动缓存开关，会自动把缓存断点打在请求里最后一个可缓存的内容块上            |
| `metadata`      | object        | 请求元数据（比如传脱敏后的 `user_id` 供风控排查）                |
| `container`     | object / null | 容器引用与复用配置（搭配代码执行等容器类工具时使用）                    |
| `diagnostics`   | object / null | 传入 `previous_message_id`，让服务端诊断两次请求的缓存为什么没对上  |
| `inference_geo` | string / null | 指定推理计算所在的地理区域（不填则走 Workspace 默认设置）            |
| `service_tier`  | string        | 服务容量档位：`auto` 或 `standard_only`（控制是否使用优先容量池）  |
| `speed`         | string / null | 速度模式：`standard` 或 `fast`（部分模型需配合对应的 Beta 请求头） |

## 消息与内容块

### `messages[]`

`messages` 数组里只用 `user` 和 `assistant` 两种角色。每条消息的 `content` 可以直接写字符串，也可以写成内容块（content block）数组——传字符串其实就等价于只放了一个 `{"type": "text", "text": "..."}` 块：

```json
[
  {
    "role": "user",
    "content": "你好，Claude。"
  },
  {
    "role": "assistant",
    "content": [
      {
        "type": "text",
        "text": "你好。"
      }
    ]
  }
]
```

如果数组里连续放了两条相同 `role` 的消息，服务端会自动把它们合并成同一轮对话；至于能不能在末尾放一条未写完的 `assistant` 消息做「预填引导（prefill）」，取决于具体模型是否支持。

### 输入块目录

| `content[].type`                                                           | 主要字段                                                   | 用途与说明                            |
|----------------------------------------------------------------------------|--------------------------------------------------------|----------------------------------|
| `text`                                                                     | `text`、可选 `cache_control`、可选 `citations`               | 普通文本内容块                          |
| `image`                                                                    | `source`、可选 `cache_control`                            | 图片输入（支持远程 URL、base64 或已上传文件引用）   |
| `document`                                                                 | `source`、`title`、`context`、`citations`、`cache_control` | PDF、纯文本等文档输入，可开启精准原文引用           |
| `search_result`                                                            | `source`、`title`、`content`、引用设置                        | 调用方自己检索出来的资料块，塞给模型做回答和引用         |
| `thinking`                                                                 | `thinking`、`signature`                                 | 上一轮模型输出的扩展思考块（多轮/工具续接时需连同签名原样传回） |
| `redacted_thinking`                                                        | `data`                                                 | 被安全脱敏的加密思考块（多轮续接时同样原样传回）         |
| `tool_use`                                                                 | `id`、`name`、JSON 对象形式的 `input`                         | 助手历史消息里发起的客户端工具调用                |
| `tool_result`                                                              | `tool_use_id`、`content`、可选 `is_error`                  | 在 `user` 消息里回传客户端工具的执行结果         |
| `server_tool_use`                                                          | 工具名称、调用 ID 和输入参数                                       | 服务端内置工具的调用记录                     |
| `web_search_tool_result`、`web_fetch_tool_result`                           | 关联调用 ID、搜索/网页抓取结果或错误                                   | 服务端联网搜索与网页抓取的返回块                 |
| `code_execution_tool_result`                                               | 代码执行输出或错误                                              | 服务端代码执行工具产生的结果块                  |
| `bash_code_execution_tool_result`、`text_editor_code_execution_tool_result` | 终端或文件编辑器执行结果                                           | 对应内置工具产生的结果块                     |
| `tool_search_tool_result`                                                  | 工具检索结果                                                 | 返回按需匹配到的工具引用                     |
| `container_upload`                                                         | 上传至容器的文件引用                                             | 供容器内工具读取使用                       |

### 图片

传图片时，推荐把图片块放在同一条 `user` 消息的文本提问前面：

```json
{
  "role": "user",
  "content": [
    {
      "type": "image",
      "source": {
        "type": "url",
        "url": "https://www.example.com/example.jpg"
      }
    },
    {
      "type": "text",
      "text": "描述这张图片。"
    }
  ]
}
```

如果用 base64 传图，`source` 要包含 `type: "base64"`、`media_type`（如 `"image/jpeg"`）和 `data`。注意这里的 `data` **只放纯 base64 字符串，不要带 `data:image/jpeg;base64,` 前缀**。图片的最大分辨率、张数和支持的格式以所选模型为准。

### 文档与引用

传文档并开启原文引用的示例：

```json
{
  "type": "document",
  "source": {
    "type": "text",
    "media_type": "text/plain",
    "data": "HTTP 采用请求与响应的交互方式。"
  },
  "title": "HTTP 摘要",
  "citations": {
    "enabled": true
  }
}
```

文档的 `source` 除了纯文本，还可以传 PDF URL、base64 PDF、自定义内容块数组或已上传的文件 ID。开启 `citations.enabled: true` 后，模型回复的文本块里会附带 `citations[]`，通过不同的 `type` 标明这句话引用了原文的哪段字符区间、哪一页 PDF 或哪条检索结果。

### 多轮消息

Messages 接口同样是无状态的，多轮对话要把之前的对话历史完整放进 `messages` 里。返回里的 `id` 只是单条消息的编号，不能拿来自动恢复上下文；在工具调用轮次或长任务暂停（`pause_turn`）后续接时，记得把上一轮助手返回的完整 `content` 数组（包括里面的 `thinking` 和 `tool_use` 块）原封不动拼进历史里。

```json
{
  "model": "claude-opus-5-5",
  "max_tokens": 1024,
  "system": "用中文简短回答。",
  "messages": [
    {
      "role": "user",
      "content": "什么是 HTTP？"
    },
    {
      "role": "assistant",
      "content": [
        {
          "type": "text",
          "text": "HTTP 是请求与响应协议。"
        }
      ]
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
  "id": "msg_example",
  "type": "message",
  "role": "assistant",
  "model": "claude-opus-5-5",
  "content": [
    {
      "type": "text",
      "text": "HTTP 是客户端和服务器交换请求与响应的协议。"
    }
  ],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": {
    "input_tokens": 20,
    "output_tokens": 15
  }
}
```

</details>

### Message 字段

| 字段              | 类型            | 说明                                                            |
|-----------------|---------------|---------------------------------------------------------------|
| `id`            | string        | 本条消息的唯一 ID                                                    |
| `type`          | string        | 固定为 `message`                                                 |
| `role`          | string        | 固定为 `assistant`                                               |
| `model`         | string        | 实际生成回复的模型版本                                                   |
| `content`       | object[]      | 内容块数组，按 `type` 区分（一条回复里可能依次包含 `thinking`、`tool_use` 和 `text`） |
| `stop_reason`   | string / null | 为什么停止生成（流式刚开篇的 `message_start` 事件里为 `null`）                   |
| `stop_sequence` | string / null | 当 `stop_reason` 为 `"stop_sequence"` 时，记录具体撞到了哪个停止词            |
| `stop_details`  | object / null | 停止原因的补充结构化信息（如特定拒答细节）                                         |
| `usage`         | object        | 本次请求的输入、输出、缓存及服务端工具用量统计                                       |
| `container`     | object / null | 本次代码执行等使用的容器信息（含容器 ID 与过期时间）                                  |
| `diagnostics`   | object / null | 开启缓存诊断时返回的差异对比结果                                              |

### `stop_reason`

| 值                               | 代表什么情况                                     |
|---------------------------------|--------------------------------------------|
| `end_turn`                      | 模型自然说完了本轮回复                                |
| `max_tokens`                    | 撞到了请求的 `max_tokens` 上限被截断（回复可能没写完）         |
| `stop_sequence`                 | 遇到了你设置的 `stop_sequences` 停止词               |
| `tool_use`                      | 模型发起工具调用，停下来等你执行并回传 `tool_result`          |
| `pause_turn`                    | 服务端长耗时工具轮次暂停，把当前助手消息放回 `messages` 再发一次即可继续 |
| `refusal`                       | 模型因安全策略拒绝回答                                |
| `model_context_window_exceeded` | 撞到了模型自身的上下文窗口天花板                           |

### 输出块

模型的普通文字回复在 `content` 数组里 `type: "text"` 的块中。如果开了扩展思考或调了工具，同一个 `content` 数组里还会出现 `thinking`、`redacted_thinking`、`tool_use`、`server_tool_use` 以及各种服务端工具的结果块，解析时一律按每个块的 `type` 分发处理。

### `usage`

| 字段                            | 说明                                             |
|-------------------------------|------------------------------------------------|
| `input_tokens`                | **未命中缓存**的那部分新增输入 token 数                      |
| `output_tokens`               | 输出 token 总数（已包含思考块消耗的 token，即输出侧的总计费口径）        |
| `cache_creation_input_tokens` | 本次新写入提示词缓存的输入 token 数                          |
| `cache_read_input_tokens`     | 本次从提示词缓存直接命中的输入 token 数                        |
| `cache_creation`              | 按不同缓存 TTL（如 `5m`、`1h`）拆分的缓存写入明细                |
| `output_tokens_details`       | 输出 token 的分类明细（已经包含在 `output_tokens` 里了，别重复相加） |
| `server_tool_use`             | 服务端内置工具（如联网搜索）的调用次数统计                          |
| `service_tier`                | 实际走的服务档位（如 `standard`、`priority`、`batch`）      |
| `inference_geo`、`speed`       | 实际推理区域与速度模式                                    |

算一次请求总共喂了多少输入 token 时，记得把三块加起来：**总输入 token = `input_tokens` + `cache_creation_input_tokens` + `cache_read_input_tokens`**。

## 工具定义

### 客户端工具

```json
{
  "model": "claude-opus-5-5",
  "max_tokens": 1024,
  "messages": [
    {
      "role": "user",
      "content": "杭州现在的天气如何？"
    }
  ],
  "tools": [
    {
      "name": "get_weather",
      "description": "查询指定城市的当前天气。",
      "input_schema": {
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
  ],
  "tool_choice": {
    "type": "auto"
  }
}
```

| 工具定义字段                  | 必填 | 说明                                                     |
|-------------------------|----|--------------------------------------------------------|
| `name`                  | 是  | 工具名称，对应返回块里的 `tool_use.name`                           |
| `input_schema`          | 是  | 入参的 JSON Schema（注意字段名叫 `input_schema`，不叫 `parameters`） |
| `description`           | 否  | 建议尽量写清楚工具的用途、参数含义和适用边界                                 |
| `strict`                | 否  | 开启严格 Schema 校验，确保模型生成的参数百分百符合定义（需模型支持）                 |
| `type`                  | 否  | 普通自定义工具可省略，或显式填 `"custom"`                             |
| `cache_control`         | 否  | 在工具定义列表末尾打上缓存断点                                        |
| `defer_loading`         | 否  | 设为 `true` 时先不塞进初始上下文，配合工具搜索按需加载                        |
| `allowed_callers`       | 否  | 限制允许谁调这个工具（模型直接调，或允许在代码执行环境里调）                         |
| `input_examples`        | 否  | 给模型看的入参示例数组                                            |
| `eager_input_streaming` | 否  | 流式模式下是否尽早推送工具入参片段                                      |

### `tool_choice`

注意 Anthropic 的 `tool_choice` 传的是**对象**而不是字符串：
- `{"type": "auto"}`：由模型自己决定调不调工具；
- `{"type": "any"}`：强制模型必须调用至少一个工具（类似 OpenAI 的 `required`）；
- `{"type": "tool", "name": "get_weather"}`：强制调用指定的工具；
- `{"type": "none"}`：禁止调用任何工具。
在上述对象里还可以顺带加上 `"disable_parallel_tool_use": true`，强制模型一次只调一个工具。

### `tool_use` 与 `tool_result`

跟 OpenAI 返字符串不同，Claude 返回的 `tool_use.input` **已经是解析好的 JSON 对象**。
客户端执行完工具后，注意在 Anthropic 里没有单独的 `tool` 角色——工具结果要包装成 `type: "tool_result"` 的内容块，放在下一条 **`role: "user"`** 的消息里传回去：

```json
[
  {
    "role": "assistant",
    "content": [
      {
        "type": "tool_use",
        "id": "toolu_weather_1",
        "name": "get_weather",
        "input": {
          "city": "杭州"
        }
      }
    ]
  },
  {
    "role": "user",
    "content": [
      {
        "type": "tool_result",
        "tool_use_id": "toolu_weather_1",
        "content": "{\"temperature_c\":22,\"condition\":\"晴\"}"
      }
    ]
  }
]
```

回传 `tool_result` 时，有四条很容易踩坑的格式规矩：
1. **必须紧挨着**：带有 `tool_use` 的那条 `assistant` 消息后面，紧跟着的下一条 `user` 消息里就必须给出对应的 `tool_result`；
2. **`tool_result` 排在前面**：如果这条 `user` 消息里既要回传 `tool_result` 又要附带普通 `text` 文本，**`tool_result` 块必须排在 `text` 块前面**；
3. **一个都不能少**：如果上一条 `assistant` 消息并行发起了多个 `tool_use`，这条 `user` 消息里必须把每一个 `tool_use_id` 的结果都交代清楚；
4. **思考块原样保留**：如果上一条 `assistant` 消息开头带有 `thinking` 或 `redacted_thinking` 块，拼回历史时必须连同 `signature` 原封不动放在 `tool_use` 前面。

要是工具执行报错了，可以在 `tool_result` 里加上 `"is_error": true`，把报错信息填进 `content` 让模型自己调整重试。

### 服务端工具目录

服务端内置工具通过带日期版本号的 `type` 字段来指定 Schema，同时附上固定的 `name`。目前提供的内置工具包括：联网搜索（`web_search`）、网页抓取（`web_fetch`）、代码执行（`code_execution`）、Bash、文本编辑器、记忆（`memory`）、工具搜索以及 Computer Use。

比如开启内置联网搜索时，传 `{"type": "web_search_20250305", "name": "web_search"}`，里面还可以配单次最多搜几次（`max_uses`）、允许/屏蔽的域名列表以及用户所在地区。各内置工具的具体版本号与参数见文末的官方 `ToolUnionParam` 定义。

## 推理、结构化输出与缓存

### `thinking`

- **自适应思考**（推荐支持该模式的模型使用）：`{"type": "adaptive"}`，由模型根据题目难度自动决定要不要深入思考；
- **手动指定思考预算**：`{"type": "enabled", "budget_tokens": 2048}`（`budget_tokens` 最小为 `1024`，且一般要求小于 `max_tokens`；具体支持哪种模式、预算怎么配以对应模型文档为准）；
- **关闭扩展思考**：`{"type": "disabled"}`。

开启后，回复的 `content` 数组开头会出现带 `signature` 签名的 `thinking` 块（或者触发安全策略时变成 `redacted_thinking` 块）。多轮工具调用续接时，把它们原样放回 `assistant` 消息即可，千万别手动删改里面的文字或签名。

### `output_config`

- **`effort`**：控制模型的投入程度，可选 `low`、`medium`、`high`、`xhigh`、`max`（具体支持哪几档看模型）；
- **`format`**：要求模型严格按 JSON Schema 输出结构化数据：

```json
{
  "output_config": {
    "format": {
      "type": "json_schema",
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

同样提醒：解析返回的 JSON 字符串之前，先看一眼 `stop_reason` 是不是 `"end_turn"`——如果撞到了 `"max_tokens"`，拿到的 JSON 可能是半截的。

### `cache_control` 与诊断

Anthropic 的提示词缓存标记写成 `{"type": "ephemeral"}`，还可以按需指定保留期 `ttl`（如默认的 `"5m"` 或延长的 `"1h"`）：
- **省心写法**：直接在请求顶层传 `cache_control: {"type": "ephemeral"}`，服务端会自动把缓存断点打在最后一个可缓存的块上；
- **精细写法**：手动把 `cache_control` 加在 `tools`、`system`、或者 `messages` 里的特定内容块上（最多支持几个断点以及最低起缓 token 数见官方文档）。
注意缓存按「`tools` → `system` → `messages`」的完整前缀顺序匹配，前面任何一处改动都会导致后面的缓存失效。如果发现缓存莫名其妙没命中，可以在请求里传 `diagnostics: {"previous_message_id": "msg_..."}` 让服务端帮你比对差异（它只做缓存比对，不会帮你恢复那条消息的上下文）。

## 流式事件

传 `stream: true` 开启 SSE 流式输出后，事件会按固定节奏推过来：
先是一条 `message_start`（给空壳消息和输入 token 用量） → 接着每个内容块依次走一遍 `content_block_start`、若干条 `content_block_delta`、以及 `content_block_stop` → 最后推 `message_delta`（给停止原因和累计输出 token 数）和 `message_stop` 收尾。期间还可能穿插保活用的 `ping` 事件或 `error` 事件。

```json
event: message_start
data: {"type":"message_start","message":{"id":"msg_example","type":"message","role":"assistant","model":"claude-opus-5-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":8,"output_tokens":1}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}

event: message_stop
data: {"type":"message_stop"}
```

### 事件对象

| 事件名称                  | 核心字段                         | 客户端该怎么处理                                                      |
|-----------------------|------------------------------|---------------------------------------------------------------|
| `message_start`       | `message`                    | 初始化本条消息对象，记录初始的输入/缓存 token 用量                                 |
| `content_block_start` | `index`、`content_block`      | 在 `content[index]` 位置新建对应类型的块（如 `text`、`thinking`、`tool_use`） |
| `content_block_delta` | `index`、`delta`              | 按 `index` 找到对应的块，根据 `delta.type` 往里追加增量                       |
| `content_block_stop`  | `index`                      | 标记 `content[index]` 这个块已经生成完毕（工具入参可在此刻 `JSON.parse`）          |
| `message_delta`       | `delta`、`usage`              | 更新整条消息的 `stop_reason` 和最终输出 token 用量                          |
| `message_stop`        | `type`                       | 整条消息流正常结束                                                     |
| `ping`                | `type`                       | 心跳保活包，直接忽略即可                                                  |
| `error`               | `error.type`、`error.message` | 流中途报错中断，按异常处理                                                 |

### `content_block_delta.delta`

| `delta.type`       | 增量字段名          | 怎么拼接                                                     |
|--------------------|----------------|----------------------------------------------------------|
| `text_delta`       | `text`         | 追加到当前文本块后面                                               |
| `input_json_delta` | `partial_json` | 先当普通字符串一路拼起来，等收到 `content_block_stop` 再解析为工具的 `input` 对象 |
| `thinking_delta`   | `thinking`     | 追加到当前思考块后面                                               |
| `signature_delta`  | `signature`    | 保存到当前思考块的 `signature` 字段上                                |
| `citations_delta`  | `citation`     | 往当前文本块的 `citations` 数组里追加一条引用                            |

写流式解析时有两个常见细节要注意：
1. 一定要按 `index` 区分不同的内容块，别把思考块、工具参数和正文文本全混进同一个字符串里；
2. `message_delta.usage.output_tokens` 给出的是**截至当前的累计总值**，直接拿它覆盖旧值就行，千万别把每次收到的数字再累加一遍。

## 错误

```json
{
  "type": "error",
  "error": {
    "type": "invalid_request_error",
    "message": "The request is not valid."
  },
  "request_id": "req_example"
}
```

| HTTP 状态码 | `error.type`            | 常见排查方向                                      |
|----------|-------------------------|---------------------------------------------|
| `400`    | `invalid_request_error` | 参数格式不对、消息顺序不合规（如漏传 `tool_result`），或模型不支持该特性 |
| `401`    | `authentication_error`  | `x-api-key` 没传、写错或已失效                       |
| `402`    | `billing_error`         | 账户余额不足或计费方式未激活                              |
| `403`    | `permission_error`      | 当前密钥或 Workspace 没有访问该模型/资源的权限               |
| `404`    | `not_found_error`       | 模型名称拼错，或引用的文件/容器 ID 不存在                     |
| `413`    | `request_too_large`     | 请求体体积超过上限（比如塞了太多大图或大 PDF）                   |
| `429`    | `rate_limit_error`      | 触发请求数或 token 速率限制，按响应头的 `retry-after` 等待重试  |
| `500`    | `api_error`             | 服务端内部偶发错误                                   |
| `529`    | `overloaded_error`      | 服务端当前高负载繁忙，建议做有限次数的指数退避重试                   |

## 参考文档

- [Messages API](https://platform.claude.com/docs/en/api/messages)
- [创建 Message](https://platform.claude.com/docs/en/api/messages/create)
- [流式消息](https://platform.claude.com/docs/en/build-with-claude/streaming)
- [错误](https://platform.claude.com/docs/en/api/errors)
- [官方 SDK 生成参数，固定版本](https://github.com/anthropics/anthropic-sdk-python/blob/bcd55fe1d3f0f1240765f8cef04295b67337f55a/src/anthropic/types/message_create_params.py)
- [请求体与请求头映射](https://github.com/anthropics/anthropic-sdk-python/blob/bcd55fe1d3f0f1240765f8cef04295b67337f55a/src/anthropic/resources/messages/messages.py)
- [内容块目录](https://github.com/anthropics/anthropic-sdk-python/blob/bcd55fe1d3f0f1240765f8cef04295b67337f55a/src/anthropic/types/content_block_param.py)
- [工具变体目录](https://github.com/anthropics/anthropic-sdk-python/blob/bcd55fe1d3f0f1240765f8cef04295b67337f55a/src/anthropic/types/tool_union_param.py)
- [官方类型目录，同一版本](https://github.com/anthropics/anthropic-sdk-python/tree/bcd55fe1d3f0f1240765f8cef04295b67337f55a/src/anthropic/types)
