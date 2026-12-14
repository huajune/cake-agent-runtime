# MessageSender 模块 — 消息发送全景

## 核心路由逻辑

Gateway 通过 `connectionId` 选择适配器。进入 Stride 后，`MessageSenderService.sendMessage()` 根据 `_apiType` 选择企业或小组接口。

```
MessageSenderService.sendMessage(data)
  ├── _apiType === 'group'   → 小组级 API
  └── _apiType === undefined → 企业级 API
```

## 两套 Stride API 对比

|                      | 小组级 API                      | 企业级 API                                            |
| -------------------- | ------------------------------- | ----------------------------------------------------- |
| **URL**              | `POST /stream-api/message/send` | `POST /enterprise-v2/message/send?token=xxx`          |
| **认证**             | token 在 body 里                | token 在 URL 参数里                                   |
| **寻址**             | `chatId`（会话 ID）             | `imBotId` + `imContactId`（私聊）/ `imRoomId`（群聊） |
| **文本 messageType** | `0`                             | `7`（SendMessageType.TEXT）                           |

> `MessageSenderService` 内部自动做 messageType 转换（企业级 → 小组级），调用方统一用企业级类型编号。

## 各场景发送路径

### 1. Agent 对话回复（"从哪来，回哪去"）

回复的 API 路由由**消息回调来源**决定：

```
企业级回调进来 → _apiType 为空 → 回复走企业级 API（imBotId + imContactId）
小组级回调进来 → _apiType='group' → 回复走小组级 API（token + chatId）
```

普通回调经 `StrideWebhookService` 进入 `ChannelGatewayService`。文本投递依次经过 `MessageDeliveryService → ChannelRouter → StrideAdapter → MessageSenderService`。原请求 ID 和已受理段由 Gateway 与动作执行器记录，恢复时只续发仍可派发的段。

### 2. 群任务通知（抢单群/兼职群/店长群/工作小贴士）

固定走**小组级 API**（主动发送，没有回调触发）。

```
GroupTaskSchedulerService → Strategy → NotificationSenderService
  → MessageSenderService.sendMessage({ _apiType: 'group', token, chatId })
```

### 3. 邀人进群（invite_to_group 工具）

群邀请由 `GroupInviteService` 通过 `GroupInvitationChannel` 调用 `RoomService.addMemberEnterprise()`。邀请动作单独核对执行许可与回执。私聊中的文本回复沿用上面的 Agent 投递链路。

### 4. Controller `/message/send`（手动调用）

DTO 校验强制走**企业级 API**（不支持 `_apiType` / `chatId` 字段）。

### 5. 降级回复（fallback）

跟回调来源一致，与场景 1 相同。

## messageType 映射表（企业级 → 小组级）

```
TEXT:         7 → 0
IMAGE:        6 → 1
LINK:        12 → 2
FILE:         1 → 3
MINI_PROGRAM: 9 → 4
VIDEO:       13 → 5
CHANNELS:    14 → 7
VOICE:        2 → 8
EMOTION:      5 → 9
LOCATION:     8 → 10
```
