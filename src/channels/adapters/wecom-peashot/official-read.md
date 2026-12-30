# Cake 企业微信会话存档

[渠道配置与回退](../../../../docs/guides/wecom-channels.md#官方读取) · [按主体同步](archive-sync.service.ts) · [游标与恢复](archive-cursor.ts)

**存档读取默认关闭。** 先确认企业可读窗口中所有会话的处理授权。SDK 按企业读取整页，单一联系人的授权不足以启动读取。桌面监听与执行分别受独立开关控制。

## 官方前提

1. 在[内部开发](https://developer.work.weixin.qq.com/document/path/91360)模式核对「我的企业 → 企业信息」的企业 ID。「管理工具 → 会话内容存档」核实版本、有效席位和成员、员工告知、可信出口、消息加密公钥及版本。路径来自[腾讯 SDK 文档](https://developer.work.weixin.qq.com/document/path/91774)，实际租户菜单可能调整。存档 Secret 仅用于 SDK 及存档令牌。开启成员可能与未开启成员互聊，外部联系人需要同意，详见[使用前帮助](https://developer.work.weixin.qq.com/document/path/91361)。
2. 在「客户联系 → 权限配置 → 使用范围」核对员工。在「客户联系 → 可调用接口的应用」核对「蛋糕」并核对该应用的可见成员、可信 IP。只有可见的跟进人能用来核实客户关系。自建应用可用于[客户资料](https://developer.work.weixin.qq.com/document/path/92114)，不授予存档读取权。核对[标识空间](https://developer.work.weixin.qq.com/document/path/92109)，禁止借用 Stride ID、第三方应用 ID、昵称或手机号关联。令牌按企业、配置版本及用途分别复用。
3. 开通、试用、付费、修改范围或 IP、读取或重置 Secret、变更密钥或回调均需另行确认。不要把真实数据、令牌、配置或密钥粘贴到命令、日志和工单。确认固定公网出口、DNS、HTTPS 及 CA 信任链，放行官方接口域名和获准的头像域名。避免代理记录包含凭据的 URL。生产环境另行评估稳定出口，不能借用生产网络做试验。
4. 可选的[存档事件](https://developer.work.weixin.qq.com/document/path/95039)在有活动时每 15 秒聚合，核实存档接收事件配置处对应的 AgentID。普通应用回调、机器人和数据与智能专区不提供这条员工聊天读取链。

## 成品镜像与官方库

Cake 以 Node 24、pnpm 10.34.5 和 Koffi 3.5.1 运行。保留锁文件、依赖脚本限制和预编译平台包。Docker 构建只带 TypeScript 编译结果、生产依赖和 Node 根证书集合。每次更新库需重新核对头文件、包内摘要、架构、动态依赖和 [SHA-256 白名单](finance-sdk.ts)。不支持在 macOS 直接加载 Linux ELF。无需额外端口、业务服务或编译工具链。

腾讯 [v4.0](https://developer.work.weixin.qq.com/document/path/91774) 发布于 2026-11-16。下载 [Linux ARM64](https://wwcdn.weixin.qq.com/node/wwcomm/sdk_arm_v4_20261022.4ce4e9d4.tgz) 或 [Linux x86_64](https://wwcdn.weixin.qq.com/node/wwcomm/sdk_x86_v4_20261022.113b0111.tgz)，仅在仓库外解出 C_sdk。以下变量 SDK_DIR 指向该目录。只读挂载需保持文件为普通文件。不要给挂载目录全员写权限。

| 架构 | 原包 SHA-256 | 动态库 SHA-256 |
| --- | --- | --- |
| ARM64 | `ae19f8838c5aad5c9c97a1f41f4e6033f4b07b49c6c14c83cc0429a2ecb44602` | `30f2a637d6bc0e47a81ec49d6f5d15dbe009ac5682a3c3a44d68024665f74655` |
| x86_64 | `afad1dddd4c490dba0c5e9e027d9139491f6aa8fde4a2c22b2d6276c0e5cdc04` | `d6738cc1c0182d7c89ddad8fd492fac1a6fac111a8efb32d65f9778917501cc2` |

在 Cake 根目录用本地镜像运行[禁网测试](../../../../tests/channels/gateway/finance-native.ts)。它只使用虚构参数和临时测试密钥，检查无效密文、资源释放、重复关闭和两个失败页。此测试不能验证企业授权。避免让系统保存原生崩溃转储。

```bash
docker build --platform linux/arm64 -t cake-finance:local \
  --build-arg NPM_REGISTRY=https://registry.npmjs.org \
  --build-arg NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 \
  --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY=isolated-only .
docker run --rm --network none --read-only --ulimit core=0 --tmpfs /tmp:rw,mode=1777 \
  -v "$SDK_DIR:/sdk:ro" -v "$PWD/tests/channels/gateway/finance-native.ts:/app/finance-native.mts:ro" \
  cake-finance:local node --expose-gc /app/finance-native.mts
```

## 按主体配置

将仓库外的受保护目录只读挂到 `/run/private`。目录权限 0700，凭据文件和各版 PEM 权限 0600，拒绝符号链接和相对路径。目录必须对运行 Cake 的用户可读。按 `WECOM_ARCHIVE_CREDENTIAL_DIR/<credentialRef>.json` 提供。以下均为虚构占位。

```json
{
  "corpId": "test-corp",
  "archiveSecret": "fixture-archive",
  "customerSecret": "fixture-customer",
  "financeLibrary": "/sdk/libWeWorkFinanceSdk_C.so",
  "certPath": "/app/finance-ca.pem",
  "privateKeys": {
    "1": "/run/private/finance-v1.pem",
    "2": "/run/private/finance-v2.pem"
  },
  "excludedEmployees": []
}
```

- v4 的第四个参数是验证 HTTPS 服务端的 CA 文件路径。省略时传空串，使用 libcurl 默认信任配置。slim 镜像请显式使用上述 CA 包，不传私钥、客户端证书或 NULL，不禁用 TLS。
- 按 publickey_ver 装载 2048 位 RSA 私钥，支持未加口令的 PKCS#1 或 PKCS#8 PEM。用 [Node Crypto](https://nodejs.org/download/release/v24.16.0/docs/api/crypto.html#cryptoprivatedecryptprivatekey-buffer) 将规范 Base64 解码后的随机密钥按 PKCS#1 v1.5 解密，再交官方 DecryptData。运行时必须支持隐式拒绝，不允许回退安全选项。轮换时保留窗口及待重放页需要的旧版本。
- excludedEmployees 只列已确认属于本企业、授权本次处理但排除出业务的员工。它不会减少 GetChatData 的读取范围。它只限定已批准的业务范围，未绑定和停托不能作为排除依据。需要回调才配置 callback，包含 token、aesKey、建议明确指定的 agentId，取自同一存档接收事件应用。
- [ArchiveSource](archive-source.ts) 校验主体和私有文件后，在该企业首次持有读取租约时按需启动 [Node 子进程](finance-worker.ts)。[IPC 客户端](finance-client.ts) 用随机请求号关联。每个进程只处理一个在途请求。拉页和媒体分别使用独立进程，媒体请求按主体排队。初次经 IPC 传 SDK 专用配置，不继承父进程环境、调试参数或日志流。每次拉取复用实例。配置内容、密钥、CA、库文件或主体版本变化时丢弃对应旧令牌和进程。停用时回收。直接修改配置需使用原子替换并核实新版本读权。
- SDK 调用超时 5 秒，IPC 超时 12 秒。异常退出、超时和协议错误拒绝在途请求。下一次持租约读取才会重建，进程故障从 1 秒起指数退避，连续 4 次后熔断，修复配置后更换版本或重启。同步失败有独立 Redis 退避，最长 60 秒。关闭时先断开 IPC、销毁 SDK，超出 1.5 秒强制终止。C 切片在 finally 中释放。

## 同步与故障恢复

1. 核实[服务端配置](../../../../docs/guides/wecom-channels.md#数据模型与字段)、凭据版本、企业授权和完整密钥窗口。仅显式设置 `WECOM_ARCHIVE_ENABLED=true` 才启动同步。首次读取和丢失进度后的重建只补历史，追平后的新消息按当前托管资格处理。存档开关本身不授予桌面执行资格。
2. [主进程](archive-sync.service.ts)每秒轮询，事件只辅助唤醒。按企业租约串行，每轮最多 8 页，每页 100 条。取原始 JSON 的 seq 词元，IPC 和 Redis 使用十进制字符串，传给 Koffi 时用 bigint。单调递增，可稀疏。已知群聊、内部互聊、明确范围外员工、切换日志、同意事件和明确拒绝分项计数。七类消息保留原类型与可用内容，图片和表情保存 SDK 引用。撤回与其他类型只留历史。解密、未知事件、关系、同意状态、覆盖或持久化异常都保留原页。
3. [存档许可](https://developer.work.weixin.qq.com/document/path/91614)与[客户同意](https://developer.work.weixin.qq.com/document/path/91782)在每页按双方去重，最多 100 对。复用最长 5 秒，过期重新查。按完整身份匹配，不依赖响应顺序。消息早于最新同意时间时停页。头像 URL、昵称和跟进人要核实，拉头像字节留给单聊证据验证。无跨页资料或同意缓存。
   仅在许可员工、外部单聊双方和同意时间均已核实且客户详情首页明确返回 `84061` 时，允许缺少当前资料的记录只存历史，计入 `profileMissing`。此错误响应的 `follow_user` 可以缺省或为空数组，不能带跟进人记录、客户资料或续页游标。不识别错误描述，不补造客户资料。其他错误、续页返回该码、成功响应缺资料或跟进人不符均停页。桌面身份核验仍须完整资料。
4. 通知、定时、翻页和重试都经过 Redis 同主体限速。SDK、许可、同意、客户详情、令牌分别间隔至少 25、75、35、30、30 毫秒。共享公网出口或同企业另有调用方时仍需统一核算配额。整页提交前复核关系和版本。过滤页按真实末序号推进，只由原始空页标记追平。五天未追平、SDK 报过期、丢键后找不到原锚点均需人工核对，禁止跳序号、删键追平或转发补偿。旧版本的初始化标志没有首次时间，迁移前须另行核实历史覆盖。

5. [辅助回调](archive-notify.controller.ts)只在验签和解密通过后唤醒轮询。用 `archive_progress` 核对请求数、分项计数、序号与追平状态。出现 `archive_page_held` 时按失败阶段排查，修复后从最后提交的游标重读。停用时保留进度和未决动作。

## 本机隔离测试

在 Cake 根目录运行 `bash tests/channels/gateway/wecom-local.sh`。覆盖 [SDK 整页解密和精确序号](../../../../tests/channels/gateway/finance-sdk.spec.ts)、[IPC 和媒体](../../../../tests/channels/gateway/finance-client.spec.ts)、[凭据轮换](../../../../tests/channels/gateway/archive-source.spec.ts)、[游标恢复](../../../../tests/channels/gateway/archive-redis.spec.ts)及[回调校验](../../../../tests/channels/gateway/archive-notify.spec.ts)。这些测试使用虚构凭据与合成消息。
