# Mauwork 手机端：后端开发需求（交付版）

> 交付对象：账号后端团队、中继部署方（阿里云 B）
> 版本：v1，2026-11-27
> 背景文档：`mauwork/.agents/plans/2026-11-25-mobile-account-directory.md` 的 §8、§9。本文件是交给后端的裁剪版，后端只看本文件即可开发。
> 可执行参考实现：`E:\work\code\mauwork\fake-backend\server.mjs`（下文简称「假后端」）。桌面插件和 Android 客户端已经按它完成联调，**本文件与假后端行为不一致时，以假后端为准**；假后端自带 `smoke.mjs`，14 项契约核对全过。

---

## 0. 一页纸

**要做的事：**

1. 在现有业务后端（前缀 `{businessBaseUrl}/mio/client/v1`）上新增 8 个接口：桌面电脑注册/心跳、手机查电脑列表、删除电脑、申请配对票、电脑取中继 client token，加两个免鉴权的验签公钥端点。
2. 新增 2 张表：电脑设备表、配对票记录表。
3. 用后端手里的两把 Ed25519 私钥签发两种短期 JWS：配对票（2 分钟）、中继租约（10 分钟）。
4. 另起一台独立中继服务器（阿里云 B），部署 frps + 租约验签 sidecar，按 SNI 透传字节，不终止 TLS、不存内容。

**不用做的事：**

- 不改现有 `/auth/*`、`/users/me` 的请求和响应；手机直接复用这套登录。
- 不做云端会话、聊天记录、模型 key 下发；这些都不经过账号后端。
- 不做手机端「设备管理」；吊销由电脑本地管理。
- 中继不建库、不回调后端（只在启动和定时拉取验签公钥）。

**客户端状态（已就绪）：**

- 桌面插件（`mauwork-mobile/src/directory/*`）：注册、心跳、租约热更新、配对票验签、手机审批、地址/证书指纹上报，全部完成。
- Android（`mauwork-mobile/apps/mobile/android`）：登录、我的电脑、逐地址连接、指纹固定、自动重配，全部完成。
- 剩余只差真实后端和中继；后端按本文件实现后即可切生产联调。

**必须优先回复的 5 个问题**（见 §8.3）：多端 token 并存、单 token 登出、受限 token、短信风控、账号可用状态取值。前 3 个影响客户端是否要改代码。

---

## 1. 范围

### 1.1 本次后端交付物

| # | 交付物 | 归属 |
|---|---|---|
| A1 | `POST /mobile/devices/register` 等 7 个接口 | 账号后端 |
| A2 | `mobile_host_device`、`mobile_pair_ticket` 两张表与清理任务 | 账号后端 |
| A3 | 配对票签名密钥 `k1`、中继租约签名密钥 `r1` 的生成、保管、轮换 | 账号后端（KMS/环境变量） |
| A4 | 限流、审计日志、监控指标 | 账号后端 |
| B1 | 中继 ECS、`*.relay.<域名>` 通配 DNS、443/7000 端口 | 运维 + 后端 |
| B2 | frps 配置 + 租约验签 sidecar | 后端（可参考 PoC） |

### 1.2 不在本期范围

- 多中继容灾（v1 单中继，接受整机故障时人工切换）。
- 电脑离线时手机看会话、云端历史、跨设备同步。
- 手机扫码登录、手机端设备吊销。
- 给手机下发模型 key 或电脑的长期凭据。

---

## 2. 系统角色与三条链路

| 角色 | 干什么 | 不干什么 |
|---|---|---|
| 账号后端 | 认人、列设备、发配对票、发中继租约 | 不参与聊天内容；不直连电脑或手机 |
| 中继（独立机器） | 按 SNI 把手机字节转发到电脑的长连接 | 不终止 TLS、不解密、不存账号/设备数据、不建库 |
| 电脑（桌面客户端） | 注册目录、上报地址和证书指纹、本地终止 TLS、审批手机 | 不向外暴露账号 token 给手机 |
| 手机（Android） | 登录账号、查电脑列表、取票、直连电脑换设备 token | 不信任中继、不经过中继读明文 |

**三条链路：**

1. **注册/心跳（电脑 → 账号后端）**：电脑每 30 秒（±20% 抖动）带 Bearer token 上报设备信息、可用地址、TLS 指纹；后端 upsert 并续发中继租约。
2. **配对（手机 → 账号后端 → 电脑）**：手机从列表点电脑，后端签发一张绑定「手机 deviceId + 手机公钥 + 目标电脑」的 2 分钟票；手机拿着票直接 POST 到电脑的 HTTPS 地址，电脑本地验签后进入审批/直接发设备 token。后端不参与这次直连。
3. **连接（手机 → 中继 → 电脑）**：电脑用后端发的租约连上中继；手机连 `https://<子域名>.relay.<域名>`，中继按 SNI 转发字节；TLS 终点在电脑，手机校验后端列表里拿到的指纹。

```
          ┌────────────┐   Bearer /mio/client/v1/mobile/*   ┌──────────────┐
          │   电脑      │ ─────────────────────────────────▶ │  账号后端     │
          │ (桌面客户端) │ ◀───── 租约 JWS / 设备信息 ───────── │ (阿里云 A)    │
          └────────────┘                                     └──────────────┘
                ▲                                                   ▲
                │ ①配对票直连（HTTPS，指纹固定）                      │ Bearer 登录/列表/取票
                │ ②完成后走中继                                      │
          ┌────────────┐   TLS ClientHello(SNI=dev-xxx.relay…)   ┌──────────────┐
          │    手机     │ ─────────────────────────────────▶ │  中继         │
          │  (Android)  │ ◀────── 原样字节转发（不终止 TLS）──── │ (阿里云 B)    │
          └────────────┘                                     └──────────────┘
```

---

## 3. 通用约定（必须严格遵守）

### 3.1 地址与前缀

- 所有新接口挂在现有业务地址下：`{businessBaseUrl}/mio/client/v1/mobile/*`。
- 桌面和手机都会自己拼 `/mio/client/v1`，后端配置里只填到 `businessBaseUrl`。
- 两个免鉴权端点：`GET /mio/client/v1/mobile/pair-key`、`GET /mio/client/v1/mobile/relay-key`。

### 3.2 响应包络（复用现有，不要自创第二种）

所有 JSON 响应（包括两个公钥端点）都使用现有业务包络：

```json
{
  "code": 200,
  "msg": "",
  "data": { },
  "serverTime": 1764115200000,
  "traceId": "f0c1a2b3c4d5e6f7"
}
```

- `code`：成功固定 `200`；失败时与 HTTP 状态码相同。
- `msg`：用户可读文案，客户端不直接展示给用户（手机只用错误类型）。
- `traceId`：每次请求新生成，用于后端排查；客户端失败时会记录它。
- `serverTime`：毫秒时间戳，见 §3.3。
- **桌面客户端校验很严**：HTTP 非 2xx、或 `code !== 200`、或包络缺 `code`/`data`，都会按失败处理；所以失败时也必须返回上面的 JSON 包络。

成功、失败示例：

```json
{ "code": 200, "msg": "", "data": { "known": true }, "serverTime": 1764115200000, "traceId": "…" }
```

```json
{
  "code": 404,
  "msg": "device not found",
  "data": null,
  "errorCode": "dev/not-found",
  "serverTime": 1764115200000,
  "traceId": "…"
}
```

**例外：`DELETE /mobile/devices/{deviceId}` 成功返回 HTTP `204`，空 body，无包络。**

### 3.3 时间

- 一律毫秒时间戳（`serverTime`、`lastSeenAt`、`expiresAt`、`leaseExpiresAt`）。
- 只有 JWS **内部**的 `iat`/`exp` 用秒（与桌面验签代码一致，见 §6）。
- 每个成功响应必须带 `serverTime`；`register`、`heartbeat` 的 `data` 里还要再带一份 `serverTime`（桌面从这里读取并校正本机时钟，用于票校验）。`GET /mobile/devices` 的 `data` 里也带 `serverTime`。
- 在线判定：`online = 后端当前时间 - last_seen_at < 90_000`（90 秒）。不要改成更短，桌面心跳间隔 30 秒±20%。

### 3.4 鉴权与隔离

- `Authorization: Bearer <accessToken>`，复用现有鉴权中间件与用户体系。
- 查询/更新/删除必须带 `user_id`；访问他人设备一律 `404 dev/not-found`（不要用 403，避免泄露设备存在性）。
- 两个 `GET /mobile/*-key` 免鉴权。
- 账号处于不可用状态（禁用、欠费等）时返回 `403 dev/account-inactive`，对所有已鉴权的 `/mobile/*` 生效。
- 客户端请求头：桌面带 `x-client: mauwork-desktop` 与 `x-device-id: <deviceId>`；手机带 `x-client: mauwork-mobile` 与 `x-device-id`。用于审计、限流、风控，后端可读取但不应依赖它做鉴权。

### 3.5 幂等

- `register`：按 `(user_id, device_id)` upsert，重复调用安全；`name` 以最后一次为准。
- `heartbeat`：只更新状态，不创建新设备；未知设备返回 `known:false`。
- `pair-tickets`：不幂等，每次一张新票，受限流约束。

### 3.6 日志与隐私

- 只允许记录：`userId`、`deviceId`、`ticketId`、路由、结果码、耗时、traceId。
- **禁止**记录：access token、票原文、租约原文、手机号明文、聊天内容、任何私钥/凭据材料。TLS 指纹不是秘密，可以记录。
- 私钥不得出现在代码库、配置明文、日志；放 KMS 或加密环境变量。
- `GET /mobile/devices` 不返回任何私钥、内部地址、账号 token、租约。

---

## 4. 数据表与子域名规则

### 4.1 `mobile_host_device`（电脑设备）

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | bigint PK | 自增 |
| `user_id` | bigint | 账号 ID |
| `device_id` | varchar(64) | 电脑本地生成的 UUID，`(user_id, device_id)` 唯一 |
| `name` | varchar(128) | 电脑名，用户可改，中文必须正常存取 |
| `platform` | varchar(16) | `win32` / `darwin` / `linux` |
| `client_version` | varchar(32) | 桌面版本，如 `0.1.9` |
| `origins` | json | `[{"url","kind":"lan"\|"public","stable":bool}]`，最多 8 条 |
| `tls_fingerprint` | varchar(128) | 电脑对外 TLS 证书的 SHA-256，原样存取（见 §5.2） |
| `relay_subdomain` | varchar(64) | 分配的子域名前缀，如 `dev-a1b2c3d4`，全局唯一 |
| `relay_public_key` | varchar(512) | 电脑的中继公钥，base64url SPKI（Ed25519） |
| `last_seen_at` | bigint | 最后心跳毫秒时间戳 |
| `created_at` / `updated_at` | bigint | 毫秒时间戳 |

索引：`UNIQUE (user_id, device_id)`、`UNIQUE (relay_subdomain)`、`INDEX (user_id, last_seen_at)`。

设备**不自动删除**：离线也要在手机列表可见，直到用户主动删除。

### 4.2 `mobile_pair_ticket`（配对票记录）

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | bigint PK | 自增 |
| `ticket_id` | varchar(64) | JWS 里的 `tid`，唯一 |
| `user_id` | bigint | 账号 ID |
| `host_device_id` | varchar(64) | 目标电脑 deviceId |
| `phone_device_id` | varchar(64) | 手机 deviceId |
| `phone_public_key` | varchar(512) | base64url SPKI（P-256） |
| `expires_at` | bigint | 毫秒时间戳，签发时 +120 秒 |
| `created_at` | bigint | 毫秒时间戳 |

索引：`UNIQUE (ticket_id)`、`INDEX (user_id, host_device_id, created_at)`。

这张表用于限流与审计，不用于「一次性」控制——票是否已被使用由电脑端强制（一次性）。定时任务删除 1 天前的行。

### 4.3 子域名规则

```
前缀 = "dev-" + base32(sha256(deviceId + 固定盐)) 的前 8 个字符（小写）
冲突时取同一摘要的前 10 个字符；仍冲突再加数字后缀（2、3…）
```

- 盐由后端首次启动生成并持久化（如 16 字节随机 hex），**不对外暴露**。
- 同一 `deviceId` 永远得到同样的子域名；设备重装、重新注册都不变；与姓名、手机号、邮箱无关。
- `publicUrl = https://<前缀>.<中继域名>`，中继域名由部署确定（如 `relay.mauwork.com`）。
- 子域名会进 DNS 和 JWS，只能用小写字母 `a-z`、数字 `2-7`、`-`（base32 小写字母表天然满足）。

### 4.4 参考 DDL（MySQL 8，字段名可按现有规范调整）

```sql
CREATE TABLE mobile_host_device (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  device_id VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  platform VARCHAR(16) NOT NULL,
  client_version VARCHAR(32) NOT NULL DEFAULT '',
  origins JSON NOT NULL,
  tls_fingerprint VARCHAR(128) NOT NULL DEFAULT '',
  relay_subdomain VARCHAR(64) NOT NULL,
  relay_public_key VARCHAR(512) NOT NULL,
  last_seen_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE KEY uk_user_device (user_id, device_id),
  UNIQUE KEY uk_subdomain (relay_subdomain),
  KEY idx_user_seen (user_id, last_seen_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE mobile_pair_ticket (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ticket_id VARCHAR(64) NOT NULL,
  user_id BIGINT NOT NULL,
  host_device_id VARCHAR(64) NOT NULL,
  phone_device_id VARCHAR(64) NOT NULL,
  phone_public_key VARCHAR(512) NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  UNIQUE KEY uk_ticket (ticket_id),
  KEY idx_user_host_created (user_id, host_device_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

---

## 5. 接口规格

接口总表：

| # | 方法与路径（相对 `/mio/client/v1`） | 鉴权 | 调用方 |
|---|---|---|---|
| 5.1 | `POST /mobile/devices/register` | Bearer | 电脑 |
| 5.2 | `POST /mobile/devices/heartbeat` | Bearer | 电脑 |
| 5.3 | `GET /mobile/devices` | Bearer | 手机 |
| 5.4 | `DELETE /mobile/devices/{deviceId}` | Bearer | 电脑（退出账号/从账号移除） |
| 5.5 | `POST /mobile/pair-tickets` | Bearer | 手机 |
| 5.6 | `GET /mobile/pair-key` | 免鉴权 | 电脑、（可公开） |
| 5.7 | `GET /mobile/relay-key` | 免鉴权 | 中继验签 sidecar |
| 5.8 | `GET /mobile/relay-endpoint-token` | Bearer | 电脑（启动中继时取 frps client token） |

### 5.1 `POST /mobile/devices/register`

按 `(user_id, device_id)` upsert 并返回中继信息与一份新租约。

请求：

```json
{
  "deviceId": "0b0d6c2e-8f4a-4b3c-9d1e-2f3a4b5c6d7e",
  "name": "张三的 MacBook",
  "platform": "darwin",
  "clientVersion": "0.1.9",
  "origins": [
    { "url": "https://192.168.1.23:3443", "kind": "lan", "stable": false }
  ],
  "tlsFingerprint": "e43863ba0f5c1d2e3f4a5b6c7d8e9f00112233445566778899aabbccddeeff00",
  "relayPublicKey": "MCowBQYDK2VwAyEA…base64url…"
}
```

成功响应（HTTP 200）：

```json
{
  "code": 200,
  "msg": "",
  "data": {
    "deviceId": "0b0d6c2e-8f4a-4b3c-9d1e-2f3a4b5c6d7e",
    "serverTime": 1764115200000,
    "relay": {
      "subdomain": "dev-a1b2c3d4",
      "publicUrl": "https://dev-a1b2c3d4.relay.mauwork.com",
      "endpoint": "relay.mauwork.com:7000",
      "lease": "eyJhbGciOiJFZERTQSIsImtpZCI6InIxIiwidHlwIjoicmVsYXktbGVhc2UifQ.eyJ2IjoxLCJkaWQiOiIwYjBk…",
      "leaseExpiresAt": 1764115800000
    }
  },
  "serverTime": 1764115200000,
  "traceId": "…"
}
```

校验顺序（与假后端一致）：

1. `deviceId`：非空字符串，长度 ≤64，否则 `400 dev/invalid-request`。
2. `platform`：只能是 `win32` / `darwin` / `linux`，否则 `400 dev/invalid-request`。
3. `relayPublicKey`：必须是合法 base64url Ed25519 SPKI，否则 `400 dev/invalid-public-key`。
4. `origins`：缺省视为 `[]`；非数组、超过 8 条、任一条格式不对 → `400 dev/invalid-request`。每条必须 `url` 以 `http://` 或 `https://` 开头、`kind ∈ {lan, public}`、`stable` 为布尔。
5. 已存在同 `deviceId` 但 `platform` 不同 → `409 dev/duplicate-device`。
6. upsert：新设备分配子域名；`name` 为空则保留旧值或默认「我的电脑」；`clientVersion`、`origins`、`tlsFingerprint`、`relayPublicKey` 覆盖；`lastSeenAt = now`。
7. 签发新租约（§6.2），返回 `relay`。

限流：每设备每分钟 10 次。

注意：首次注册时电脑的 HTTPS 监听或证书可能还没就绪，`origins` 允许空数组、`tlsFingerprint` 允许空字符串、`clientVersion` 允许为空，后端必须照常注册成功；下一次心跳会把真实值补上。不要把「空地址/空指纹」当成错误。

### 5.2 `POST /mobile/devices/heartbeat`

续报在线状态并续发租约。电脑每 30 秒（±20% 抖动）调用一次。

请求：

```json
{
  "deviceId": "0b0d6c2e-8f4a-4b3c-9d1e-2f3a4b5c6d7e",
  "origins": [
    { "url": "https://192.168.1.23:3443", "kind": "lan", "stable": false },
    { "url": "https://dev-a1b2c3d4.relay.mauwork.com", "kind": "public", "stable": true }
  ],
  "clientVersion": "0.1.9",
  "tlsFingerprint": "e43863ba0f5c1d2e3f4a5b6c7d8e9f00112233445566778899aabbccddeeff00"
}
```

设备存在时（HTTP 200）：

```json
{
  "code": 200,
  "msg": "",
  "data": {
    "known": true,
    "serverTime": 1764115200000,
    "account": "READY",
    "relay": {
      "subdomain": "dev-a1b2c3d4",
      "publicUrl": "https://dev-a1b2c3d4.relay.mauwork.com",
      "endpoint": "relay.mauwork.com:7000",
      "lease": "…",
      "leaseExpiresAt": 1764115800000
    },
    "pendingActions": []
  },
  "serverTime": 1764115200000,
  "traceId": "…"
}
```

设备不存在时（HTTP 200，**不是 404**）：

```json
{
  "code": 200,
  "msg": "",
  "data": { "known": false, "serverTime": 1764115200000, "pendingActions": [] },
  "serverTime": 1764115200000,
  "traceId": "…"
}
```

行为：

- `origins` 校验规则同 5.1；缺省不覆盖旧值。
- 更新 `lastSeenAt`、`updatedAt`；`clientVersion`/`origins`/`tlsFingerprint` 存在则覆盖。
- 每次都续发新租约；**电脑只能用最新租约重连/续期**。
- `account`：返回该账号当前状态字符串（与 `/users/me` 里 `accountStatus` 一致）。桌面把 `READY`、`active` 视为可用；其他值会进入暂停上报状态。请后端确认生产取值（见 §8.3）。
- `pendingActions`：v1 固定 `[]`，客户端当前忽略内容，保留给以后。

客户端对失败的反应（桌面已实现，后端按此约定即可）：

| 后端行为 | 桌面反应 |
|---|---|
| `401` | 进入 `waiting-account`，每 15 秒重试；token 续期由登录层负责 |
| `403`（如 `dev/account-inactive`） | 进入 `blocked`，停止心跳和租约续期，直到账号状态变化 |
| `known:false` | 标记「已从账号移除」，停止心跳、停止中继，等待用户在设置里重新加入 |
| 其他 4xx/5xx/网络错误 | 30s → 60s → 120s → 300s 退避 |

限流：每设备每分钟 4 次（桌面正常约 2–2.5 次/分钟，需留抖动余量）。

### 5.3 `GET /mobile/devices`

手机「我的电脑」列表。

成功响应：

```json
{
  "code": 200,
  "msg": "",
  "data": {
    "serverTime": 1764115200000,
    "devices": [
      {
        "deviceId": "0b0d6c2e-8f4a-4b3c-9d1e-2f3a4b5c6d7e",
        "name": "张三的 MacBook",
        "platform": "darwin",
        "online": true,
        "lastSeenAt": 1764115190000,
        "clientVersion": "0.1.9",
        "tlsFingerprint": "e43863ba0f5c1d2e3f4a5b6c7d8e9f00112233445566778899aabbccddeeff00",
        "relay": {
          "publicUrl": "https://dev-a1b2c3d4.relay.mauwork.com",
          "subdomain": "dev-a1b2c3d4"
        },
        "origins": [
          { "url": "https://192.168.1.23:3443", "kind": "lan", "stable": false },
          { "url": "https://dev-a1b2c3d4.relay.mauwork.com", "kind": "public", "stable": true }
        ]
      }
    ]
  },
  "serverTime": 1764115200000,
  "traceId": "…"
}
```

规则：

- 只返回当前用户的设备；`online = now - lastSeenAt < 90_000`。
- 排序：`online` 降序，再 `lastSeenAt` 降序。
- **不返回**密钥、租约、内部地址、token。
- `relay` 里只有 `publicUrl` 和 `subdomain`，没有 `lease`/`leaseExpiresAt`/`endpoint`。
- `origins` 原样返回最近一次 register/heartbeat 上报的值（手机按它逐地址尝试）。
- 手机当前只使用 `origins` 连接；`relay.publicUrl` 目前仅作展示和兜底信息保留。

### 5.4 `DELETE /mobile/devices/{deviceId}`

电脑在用户「退出账号 / 从账号移除本机」时调用。

- 成功：HTTP `204`，空 body。
- 同时删除该设备所有未过期配对票（`mobile_pair_ticket` 中 `host_device_id` 匹配的行）。
- 不存在或不属于当前用户：`404 dev/not-found`。
- 不软删；直接删设备行。删完后该设备的旧心跳会收到 `known:false`。

### 5.5 `POST /mobile/pair-tickets`

手机点击某台电脑、准备直连时申请一张配对票。

请求：

```json
{
  "hostDeviceId": "0b0d6c2e-8f4a-4b3c-9d1e-2f3a4b5c6d7e",
  "phoneDeviceId": "8a7b6c5d-4e3f-4a2b-9c8d-7e6f5a4b3c2d",
  "phoneName": "Pixel 9",
  "phonePublicKey": "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE…base64url…"
}
```

说明：计划文档里还列了 `phonePlatform`，但**当前 Android 客户端不发送它**，后端不要把它设为必填；收到时可按需记录。

成功响应：

```json
{
  "code": 200,
  "msg": "",
  "data": {
    "ticket": "eyJhbGciOiJFZERTQSIsImtpZCI6ImsxIiwidHlwIjoiSldUIn0.eyJ2IjoxLCJ0aWQiOiI…",
    "expiresAt": 1764115320000,
    "serverTime": 1764115200000
  },
  "serverTime": 1764115200000,
  "traceId": "…"
}
```

校验顺序与错误：

| 情况 | HTTP | errorCode |
|---|---|---|
| `hostDeviceId`/`phoneDeviceId`/`phoneName` 缺失或类型不对 | 400 | `dev/invalid-request` |
| `phonePublicKey` 不是合法 base64url P-256 SPKI | 400 | `dev/invalid-public-key` |
| 电脑不存在或不属于当前用户 | 404 | `dev/not-found` |
| 电脑离线（`now - lastSeenAt >= 90_000`） | 409 | `dev/offline` |
| 超过限流（每用户 10 次/分钟，或每电脑 5 次/分钟） | 429 | `dev/rate-limited` |

行为：

- 生成 128-bit 随机 `tid`，写 `mobile_pair_ticket`，用 `k1` 私钥签一张 2 分钟有效的 JWS（§6.1）。
- 票绑定：`uid`、`hid`、`pid`、`pk`。后端不需要记录「已使用」；一次性由电脑端强制。
- `expiresAt` 用毫秒返回；JWS 内部 `exp` 用秒。

### 5.6 `GET /mobile/pair-key`（免鉴权）

给电脑验配对票用的公钥列表。

```json
{
  "code": 200,
  "msg": "",
  "data": {
    "keys": [
      { "kid": "k1", "alg": "EdDSA", "publicKey": "MCowBQYDK2VwAyEA…base64url…" }
    ]
  },
  "serverTime": 1764115200000,
  "traceId": "…"
}
```

- `Cache-Control: public, max-age=86400`。
- 轮换时新旧密钥同时返回至少 30 天；电脑按 `kid` 选钥。

### 5.7 `GET /mobile/relay-key`（免鉴权）

给中继验租约用的公钥列表，格式同上，`kid` 用 `r1`（可有多个）。

- 同样 `Cache-Control: public, max-age=86400`，新旧并存至少 30 天。
- **中继验签 sidecar 直接读 `data.keys`**（包络里的 `data`），不能返回裸数组。
- 中继启动时拉取、每 24 小时刷新、遇到未知 `kid` 立即刷新。

### 5.8 `GET /mobile/relay-endpoint-token`（Bearer）

给已登录电脑下发共用 frps 的 client token，电脑把它写进 frpc 配置的 `[auth]`。

- 成功：HTTP 200，`data = { "token": "<frps client token>" }`。
- 后端关闭中继 token 认证时返回 404（电脑据此不写 `[auth]`，照常连中继）。
- token 等同中继管理凭据：不写日志、不进 `GET /mobile/devices` 等任何列表响应、不回显给手机。
- 电脑按登录会话缓存：同一 access token 只取一次，换会话重取。

---

## 6. JWS 格式（后端签名，客户端验签）

两种票都是 JWS Compact，`alg=EdDSA`（Ed25519），签名输入为 `base64url(header) + "." + base64url(payload)`，签名值 base64url 无填充。**密钥轮换只加 `kid`，不要改算法。**

### 6.1 配对票（`k1`）

Header：

```json
{ "alg": "EdDSA", "kid": "k1", "typ": "JWT" }
```

Payload：

```json
{
  "v": 1,
  "tid": "随机 128-bit（hex）",
  "uid": 123,
  "hid": "目标电脑 deviceId",
  "pid": "手机 deviceId",
  "pk": "手机公钥 base64url(SPKI P-256)",
  "iat": 1764115200,
  "exp": 1764115320
}
```

电脑端校验顺序（任一失败统一拒绝，不向手机泄露原因）：

1. header 的 `alg`/`kid` 已知（从 `/mobile/pair-key` 取）。
2. 签名有效。
3. `v === 1`。
4. `exp > now` 且 `iat <= now + 120s`（允许时钟偏差）。
5. `hid === 本机 deviceId`。
6. `uid === 本机当前登录 userId`。
7. 手机这次直连请求体里的 `phoneDeviceId`、`phonePublicKey` 与票内 `pid`、`pk` 完全一致。

### 6.2 中继租约（`r1`）

Header：

```json
{ "alg": "EdDSA", "kid": "r1", "typ": "relay-lease" }
```

Payload：

```json
{
  "v": 1,
  "did": "电脑 deviceId",
  "sub": "dev-a1b2c3d4",
  "pk": "电脑中继公钥 base64url(SPKI Ed25519)",
  "iat": 1764115200,
  "exp": 1764115800
}
```

- 有效期 10 分钟；`register` 和每次 `heartbeat` 都续发。
- 中继本地验签，不回调后端；浏览器/手机不接触租约，租约只给电脑。
- 中继侧还会校验：`did` 等于 frpc 登录用户名、`sub` 等于 `custom_domains` 的前缀部分、域名后缀属于中继域名。

### 6.3 密钥管理

- `k1`、`r1` 两把私钥分开；建议 KMS 托管或加密环境变量，**不写进仓库/镜像明文**。
- 公钥格式：DER SPKI 的 base64url（无填充）。Ed25519 公钥约 59 字符，P-256 公钥约 124 字符。
- 轮换：先发新 `kid`（新旧同时可验），30 天后下线旧钥。中继遇到未知 `kid` 会自动刷新，但 30 天窗口已足够保守。

---

## 7. 错误码、限流与运维

### 7.1 错误码表

| HTTP | `errorCode` | 场景 | 客户端反应 |
|---|---|---|---|
| 400 | `dev/invalid-request` | 字段缺失/格式错误/`origins` 超限 | 桌面退避重试；手机提示参数错误 |
| 400 | `dev/invalid-public-key` | 公钥不是合法 SPKI | 同上 |
| 401 | `TOKEN_INVALID`（沿用现有） | token 失效 | 桌面等待登录层续期并重试；手机回登录页 |
| 403 | `dev/account-inactive` | 账号不可用 | 桌面暂停上报；手机提示账号状态异常 |
| 404 | `dev/not-found` | 设备/票不存在或不属于当前用户 | 手机重新拉列表；桌面退避 |
| 409 | `dev/duplicate-device` | 同 deviceId 平台不一致 | 桌面退避（属异常情况，需人工排查） |
| 409 | `dev/offline` | 电脑不在线，不能发票 | 手机提示「电脑不在线」，可稍后重试 |
| 429 | `dev/rate-limited` | 限流 | 手机提示稍后再试；桌面退避 |
| 500 | `dev/internal` | 未预期错误 | 客户端记录 `traceId`，按普通失败退避 |

约定：**不要用 HTTP 200 表达失败**。桌面把 `code !== 200` 一律当失败；手机按 HTTP 状态码分类。

### 7.2 限流表

| 操作 | 限流键 | 阈值 |
|---|---|---|
| `pair-tickets` | 用户 | 10 次/分钟 |
| `pair-tickets` | 用户 + 目标电脑 | 5 次/分钟 |
| `register` | 设备（user + deviceId） | 10 次/分钟 |
| `heartbeat` | 设备（user + deviceId） | 4 次/分钟 |

可用 Redis 或现有网关限流实现，键里带 `user_id`、`device_id` 即可。超限返回 `429 dev/rate-limited`。

### 7.3 清理与运维

- 定时删除 1 天前的 `mobile_pair_ticket` 行；设备行不自动删。
- 指标建议：注册设备数、心跳成功率、票签发数、按 `errorCode` 分类失败数、在线设备数、两个公钥端点的可用性（中继依赖它刷新密钥）。
- 告警建议：`/mobile/relay-key` 连续 5xx（会导致中继无法刷新密钥）、5xx 比例突增、429 突增（可能被刷）。
- 后端不做「离线清理」；手机端自行把长期离线的电脑显示为离线。

---

## 8. 与现有登录体系的关系

### 8.1 复用现有接口（不需要新增）

手机与桌面共用同一套账号接口，请求/响应/错误码保持不变：

| 用途 | 接口 | 手机实际发送的字段 |
|---|---|---|
| 发短信验证码 | `POST /auth/sms/code` | `{countryCode:"+86", mobile, scene:"LOGIN"}`；返回 `data.smsRequestId`、`data.retryAfterSeconds` |
| 短信登录 | `POST /auth/login/sms` | `{countryCode, mobile, smsRequestId, smsCode}`；返回 `data.accessToken`、`data.user` |
| 密码登录 | `POST /auth/login/password` | `{countryCode, mobile, password}` |
| 注册 | `POST /auth/register` | 同现有桌面 |
| 重置密码 | `POST /auth/password/reset` | 同现有桌面 |
| 登出 | `POST /auth/logout` | 空 body + Bearer；只应撤销当前 token（见 §8.3） |
| 当前用户 | `GET /users/me` | Bearer |

手机请求头额外带 `x-client: mauwork-mobile` 与 `x-device-id`，用于审计、限流、风控；不影响现有接口语义。

### 8.2 当前联调采用的默认语义

假后端已经按下面三条实现，桌面与 Android 都在这个语义下联调通过：

1. 同一账号**多 token 并存**：手机登录不会把桌面踢下线。
2. `/auth/logout` **只撤销当前 token**。
3. 密码重置会撤销该账号**全部 token**（沿用现有行为）；手机端完成重置后会提示「电脑端会退出登录，需要重新登录」。

生产后端如果与这三条不一致，手机端需要改代码，请在开发前确认（§8.3 第 1、2 条）。

### 8.3 必须由后端确认的事项

| # | 问题 | 请后端回答 | 不满足时的客户端预案 |
|---|---|---|---|
| 1 | 多端 token 并存 | 同一账号是否允许多个 access token 同时有效？桌面已登录时，手机登录会不会踢掉桌面？ | 若会互踢，手机端必须加「勿扰登录」流程或后端改多 token；否则手机一登录桌面就掉线，不可接受 |
| 2 | 单 token 登出 | `POST /auth/logout` 是否只撤销当前 token？ | 若只能全局撤销，手机端**不调用** logout，只清本地 token，设置页文案改为「退出本机登录」 |
| 3 | 受限 token（可选） | 能否给手机签发只允许 `/mobile/*`、`/users/me`、`/auth/logout` 的受限 token？ | 不能则 v1 复用同款 token，并在安全风险表记录；后续再升级 |
| 4 | 短信风控 | 现有验证码按手机号/IP 的限流阈值是多少？手机放量后会增加短信量，需要防刷策略 | 若暂无限流，上线前必须补，否则短信会被刷 |
| 5 | 账号状态取值 | `heartbeat` 的 `account` 字段应返回什么？生产环境只用 `READY` 表示可用吗？除 `READY` 外还有哪些状态？ | 客户端目前放行 `READY` 和 `active`；如果生产用别的值，桌面会误判为不可用并停止上报 |

建议优先级：#1、#2、#5 必须在开工前回复；#3、#4 可以并行确认。

---

## 9. 联调与验收

### 9.1 假后端：现成的对照实现

位置：`E:\work\code\mauwork\fake-backend\`（`server.mjs`、`smoke.mjs`、`README.md`）。

```sh
node E:/work/code/mauwork/fake-backend/server.mjs   # 默认 127.0.0.1:8080
node E:/work/code/mauwork/fake-backend/smoke.mjs    # 14 项契约核对
```

- 短信验证码固定 `123456`；未注册手机号短信登录会自动建号。
- 状态存 `state/state.json`；密钥首次启动生成并持久化，`kid` 稳定。
- 环境变量：`PORT`、`STATE_FILE`、`RELAY_DOMAIN`、`RELAY_ENDPOINT`、`DEVICE_ONLINE_MS`、`DELAY_MS`（用于观察瞬态）。
- 桌面侧集成测试（拉假后端 + 假 frpc，走完注册→心跳→审批→退出）：

```sh
cd E:/work/code/mauwork/mauwork-mobile
npx vitest run tests/directory-integration.test.ts
```

smoke 覆盖的 14 项：注册/双端登录、`/users/me`、注册设备、租约验签、心跳续租、设备列表、配对票验签与字段绑定、跨账号隔离、`known:false`、单 token 登出、删除 204/404。

### 9.2 客户端如何指向后端

- 桌面：插件配置 `directory.businessBaseUrl`（默认 `http://localhost:8080`），客户端自己拼 `/mio/client/v1`。
- Android debug 包：构建参数 `ACCOUNT_BASE_URL`，默认 `http://10.0.2.2:8080`（模拟器访问宿主机）；release 包默认是当前生产地址，具体值由客户端构建时指定，后端只需保证路径与契约一致。

### 9.3 后端交付验收清单

| # | 验收项 | 通过标准 |
|---|---|---|
| 1 | 注册幂等 | 同 deviceId 连续 register 两次：同一子域名、两次租约不同、库里一行 |
| 2 | 子域名确定性 | 删除设备后重新注册，得到同一子域名 |
| 3 | 心跳续租 | 两次心跳的 `lease` 不同、`leaseExpiresAt` 递增、`lastSeenAt` 更新 |
| 4 | 在线窗口 | 停止心跳 91 秒后，列表 `online=false` |
| 5 | 账号隔离 | 账号 B 看不到账号 A 的设备；用 A 的设备 ID 在 B 下操作返回 404 |
| 6 | 删除语义 | `DELETE` 返回 204 空 body；之后该设备心跳返回 `known:false`；未过期票同时删除 |
| 7 | 票真实性 | 用 `/mobile/pair-key` 能验签；`v/tid/uid/hid/pid/pk/iat/exp` 与请求一致 |
| 8 | 票错误码 | 离线 409 `dev/offline`；他人设备 404；非法公钥 400 `dev/invalid-public-key` |
| 9 | 限流 | 第 11 次/分钟取票返回 429；同一电脑第 6 次返回 429 |
| 10 | 账号停用 | 停用账号发起任意已鉴权 mobile 请求返回 403 `dev/account-inactive` |
| 11 | 包络一致 | 所有 JSON 响应（含失败、含两个公钥端点）都有 `code/msg/data/serverTime/traceId` |
| 12 | 公钥端点 | 免鉴权、`Cache-Control: public, max-age=86400`、`data.keys[]` 里 `kid/alg/publicKey` 齐全 |
| 13 | origins 校验 | 超过 8 条、`kind` 非法、`url` 不以 http(s) 开头，均返回 400 |
| 14 | 中文与指纹 | 中文设备名正常存取；指纹原样返回（无冒号小写 hex） |
| 15 | token 失效 | 失效 token 请求返回现有 401 语义 |
| 16 | 换址端到端 | 电脑换 IP 后，下一次心跳把新 `origins` 和新 `tlsFingerprint` 上报；手机列表随之更新并经新地址连上 |

客户端侧已有的自动化安全用例（票重放、伪造、跨账号、过期、时钟偏差、租约盗用等）在 `mauwork-mobile/tests/` 下，切生产后可直接复用。

### 9.4 联调步骤（后端部署到测试环境后）

1. 桌面插件 `businessBaseUrl` 指向测试环境，登录账号，确认设置页显示 `online`、拿到子域名。
2. Android debug 包 `ACCOUNT_BASE_URL` 指向同一环境，登录后进入「我的电脑」看到该电脑在线。
3. 手机点电脑 → 桌面弹审批 → 允许 → 进入会话列表（局域网直连）。
4. 中继就绪后，手机关 Wi-Fi 用流量重连 → 走公网子域名，指纹固定校验生效。
5. 电脑换网络（切 Wi-Fi/热点）→ 手机点重试，自动走新地址，无需重新扫码或审批。
6. 后端看指标：心跳成功率、取票成功率、错误码分布、在线设备数。

---

## 10. 中继服务器（阿里云 B，独立交付）

### 10.1 职责

只做四件事：

1. 接受电脑主动连入的长连接，用后端签发的租约鉴权。
2. 按 TLS SNI 把手机请求分流到对应电脑的连接。
3. 双向转发原始字节（带背压、超时、连接数上限、字节限速）。
4. 输出连接级指标与元数据日志（不含内容）。

绝不做：终止 TLS、解密、解析 HTTP、存内容、存账号/设备数据、主动回调后端（只拉验签公钥）。

### 10.2 部署要求

| 项 | 要求 |
|---|---|
| 机器 | 阿里云轻量/ECS，2 核 4G 起，固定公网 IP |
| 带宽 | 起步 10 Mbps 或按流量计费 |
| DNS | 一条通配符 A 记录 `*.relay.<域名>` → 中继 IP；`relay.<域名>` 本身也解析（桌面显示的 endpoint） |
| 端口 | 443（手机 HTTPS 透传）、7000（电脑 frpc 接入）；管理/指标端口只开内网或白名单 |
| 安全组 | 只放 443、7000、运维白名单；不开数据库/Redis 等内部端口 |
| 证书 | **数据面不需要证书**（TLS 透传）；仅管理端点可配普通证书 |
| 系统 | 最小安装、自动安全更新、非 root 专用用户、systemd 托管、日志滚动 7 天 |

### 10.3 已验证的技术结论（frp v0.72.0，2026-11-26）

1. **frps 的 HTTPS vhost 按 SNI 透传、不终止 TLS**：正确 SNI 拿到的证书指纹与源站逐字节一致；错误 SNI 直接 `no peer certificate`，不回退成中继自己的证书。
2. **`NewProxy` 插件能拿到 `custom_domains` 与客户端自报的 `metas`**（frpc 配置字段名为 `metadatas`），租约放 `metadatas.lease` 即可在校验阶段与域名比对。
3. **租约验签 sidecar 全链路通过**：假后端签真实 EdDSA 租约 → frpc 提交 → sidecar 从 `/mobile/relay-key` 取公钥本地验签 → 校验 `did`/`sub`/`exp`/`iat` → 篡改签名的租约在 `NewProxy` 被拒。
4. **客户端 frpc 守护全链路通过**：心跳换新租约 → 写回配置 → frpc 管理接口 `GET /api/reload` 热更新 → 再次通过 `NewProxy`；坏租约导致 `start error` 时守护杀进程并按 1→30 秒退避重起。

PoC 脚本与 sidecar 参考实现在本机 `E:\work\code\mauwork\relay-poc\`（`lease-sidecar.mjs` 约 200 行、`lease-e2e.mjs`、`local-test.sh`），需要时向项目负责人索取。

### 10.4 配置要点

frps（示意）：

```toml
bindPort = 7000
vhostHTTPSPort = 443

[[httpPlugins]]
name = "lease-auth"
addr = "127.0.0.1"
port = 9200
path = "/handler"
ops = ["NewProxy"]
```

sidecar（示意，可按现有技术栈重写）：

- 启动时从 `{业务后端}/mio/client/v1/mobile/relay-key` 拉取公钥，24 小时刷新，遇未知 `kid` 立即刷新。
- 验签：`alg=EdDSA`、`typ=relay-lease`、签名有效、`v=1`、`exp>now`、`iat` 偏差 ≤120 秒。
- 绑定：`did` = frpc 登录用户名；`sub` = `custom_domains` 去掉 `.<中继域名>` 后的前缀；两个域名都必须属于中继域名。
- 不通过时拒绝 `NewProxy` 并计数，不向客户端暴露具体原因。
- 日志只记 `deviceId`、`subdomain`、源 IP、结果码。

电脑侧（客户端已内置，不需要后端开发）：frpc 以 `type=https`、`customDomains=["<子域名>.<中继域名>"]`、`metadatas.lease=<最新租约>` 连接；每次心跳热更新。

### 10.5 中继验收

1. 手机用流量连公网子域名，能进入会话；证书指纹与后端列表一致。
2. 用伪造/过期租约连接，`NewProxy` 被拒，域名不可用。
3. 未登记子域名（如 `random.relay.<域名>`）连接无可用证书。
4. 中继重启：电脑 frpc 自动重连，手机页面自动恢复；期间局域网路径不受影响。
5. 中继看不到内容：抓包只能看到 SNI、字节数、IP，无 HTTP 明文、无 token。

### 10.6 v1 限额建议

- 每子域名并发连接上限 20；每 IP 新建连接 10/秒。
- 空闲超时 10 分钟；每设备字节限速 2–5 Mbps。
- 未登记子域名一律拒绝并计数；连续探测 IP 拉黑 10 分钟。
- 开启阿里云免费 Anti-DDoS Basic；不引入 WAF（透传模式无法解析）。

---

## 11. 交付与协作清单

| 事项 | 负责方 | 备注 |
|---|---|---|
| 8 个接口 + 2 张表 + 限流 + 审计 | 账号后端 | 按本文件 §3–§7 |
| `k1`/`r1` 密钥生成、托管、轮换 | 账号后端/安全 | 不得进代码库 |
| 5 个确认项回复（§8.3） | 账号后端 | #1、#2、#5 开工前必须答复 |
| 中继机器、DNS 通配符、443/7000 | 运维 | 固定 IP |
| frps + 租约验签 sidecar | 后端 | 可参考 PoC |
| 生产 `businessBaseUrl` 与中继域名 | 运维/后端 | 桌面插件和 Android 构建都要填 |
| 测试环境联调窗口 | 双方 | 按 §9.4 走一遍 |

---

## 附录 A：客户端实际解析的字段（严格程度不同）

**桌面（zod 严格校验，缺字段直接判失败）：**

- 包络：`code` 数字、`data` 存在、`msg` 可为空、`traceId` 可选。
- `register` 的 `data`：`deviceId`（非空 string）、`serverTime`（number）、`relay`（必须含 `subdomain`、`publicUrl`、`endpoint`、`lease`、`leaseExpiresAt`）。
- `heartbeat` 的 `data`：`known`（boolean）、`serverTime`（number）；`relay` 若出现必须是完整五项；`account` 可选 string；`pendingActions` 可选数组。
- `relay.subdomain` ≤256、`publicUrl` ≤2048、`endpoint` ≤2048。

**Android（宽松解析，缺字段给默认值）：**

- `GET /mobile/devices` 的 `data.devices` 必须是数组；每项 `deviceId` 非空；其余字段（`name`、`platform`、`online`、`lastSeenAt`、`clientVersion`、`tlsFingerprint`、`relay`、`origins`）缺失时用默认值。
- `origins` 每项 `url` 非空才采用；`kind`、`stable` 缺失时按空/`false`。
- `pair-tickets` 的 `data.ticket` 非空且 ≤8192 字符；`expiresAt` 毫秒（兼容秒级输入）。

**两端共同的硬要求：** 包络不能少 `code` 和 `data`；失败必须是 JSON；`serverTime` 必须真实（桌面用它校正票校验时钟）。

---

## 附录 B：与旧计划文档的差异（按本文件实现，别按旧示例）

| 旧计划写法 | 实际联调契约 |
|---|---|
| §8.3 各接口示例是裸 JSON | 全部包在 `{code,msg,data,serverTime,traceId}` 里，失败也带 `errorCode` |
| `register` 示例带 `app: "mauwork-desktop"` | 桌面实际不发 `app`，后端不要强制 |
| `pair-tickets` 示例带 `phonePlatform` | Android 实际不发，后端不要强制 |
| 账号不可用只在部分接口说明 403 | 403 对所有已鉴权 `/mobile/*` 生效 |
| `DELETE` 未强调响应体 | 成功是 HTTP 204 空 body，无包络 |
| 指纹格式未强调 | 后端原样存取：无冒号、小写 hex、无 `sha256:` 前缀；手机端自己容错 |
| `data.serverTime` 未强调 | `register`/`heartbeat` 的 `data` 必须带 `serverTime`，桌面从 `data` 读取 |

---

（完）
