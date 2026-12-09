# 同一台电脑重装后只保留一条「我的电脑」记录

日期：2026-12-09
状态：已实现（插件 0.8.27，待发布）

## 现象

同一台电脑卸载、重新安装后，Android App 的「我的电脑」里同一台电脑出现两条记录（旧的离线、新的在线），需要在 App 里手动删掉旧条目。

## 根因（大白话）

- 每台电脑在账号目录里有一张「身份证」`deviceId`，保存在 `~/.dsh/mobile-access/directory.json`。
- 后端按 `(账号, deviceId)` upsert：同一个 `deviceId` 反复注册只会更新同一条记录。
- 正常情况下卸载/重装不会删除 `~/.dsh`，身份证还在，所以不会多记录；当前安装器也明确「Harness home 永不删除」。
- 只有身份证文件丢了才会重新生成随机 `deviceId`，后端就当成一台新电脑：
  1. 卸载时勾选了「删除全部数据」，或手动清掉了 `~/.dsh`；
  2. `directory.json` 损坏（读取失败/解析失败）时 `DirectoryStore` 会重建并生成新的 `randomUUID()`。
- 2026-12-09 用本机登录态只读核对生产账号：当前只有一条「公司」记录（win32，0.8.26，中继子域名已隐藏）。说明这次环境没有重现，之前多出来的记录已被删除或来自被清空数据的安装。

## 方案对比

### 方案 A：插件端 deviceId 改为机器指纹派生（推荐）

- `deviceId = sha256("mauwork-mobile-device-id/1" + 平台 + 机器码 + 移动访问状态目录) 前 32 位十六进制`。
- 机器码来源：
  - Windows：注册表 `HKLM\SOFTWARE\Microsoft\Cryptography` 的 `MachineGuid`（`reg query`，正则取 GUID）；
  - macOS：`ioreg -rd1 -c IOPlatformExpertDevice` 的 `IOPlatformUUID`；
  - Linux：`/etc/machine-id`，退回 `/var/lib/dbus/machine-id`。
- 读不到机器码时退回 `randomUUID()`，行为与现状一致。
- 只在「需要新建身份证」时计算：首次安装、`directory.json` 丢失/损坏重建。已有正常安装继续使用已保存的 ID，升级不会让自己多出一条。
- 效果：把 `~/.dsh` 全删了重装，同一台电脑仍是同一个 `deviceId`，后端自动更新原记录；中继子域名也不变。
- 不用改后端、不用改 App。

坑：

- 克隆的系统镜像（同一 MachineGuid/IOPlatformUUID）会得到同一个 ID，同一账号下会合成一条。
- 已经产生的重复记录仍需在 App 里手动删一次；本方案只防止以后新增。
- Windows 会短暂拉起一个 `reg.exe`、macOS 拉起一个 `ioreg`（仅重建身份证时一次）；调用失败自动退回随机。
- `deviceId` 从随机 UUID 变成 32 位十六进制，后端契约允许（非空、≤64），App 按不透明字符串处理。

### 方案 B：后端按「账号 + 电脑名 + 平台」合并旧记录

- 需要后端同事实现；两台同名同平台的真实电脑会被误合并（macOS 默认名「张三的 MacBook Pro」很容易同名）。

### 方案 C：App 端自动隐藏同名同平台旧条目

- 不推荐：只是看起来一条，服务端数据还在；同名真机会被藏掉。

## 改动清单（方案 A）

- `mauwork-mobile/src/directory/device-identity.ts`（新增）：机器码读取 + 哈希派生，读者可注入便于测试。
- `mauwork-mobile/src/directory/store.ts`：`createDeviceId` 允许返回 Promise，`rebuild()` 等待结果。
- `mauwork-mobile/src/directory/runtime.ts`：给 `DirectoryStore` 传入派生工厂（状态目录 + `options.platform`）。
- `mauwork-mobile/tests/device-identity.test.ts`（新增）：三平台输出解析、稳定性、路径/平台差异、读不到时回退随机。
- `mauwork-mobile/tests/directory-store.test.ts` / `directory-runtime.test.ts`：补「删掉 `directory.json` 后重建得到同一 `deviceId`」。
- 文档与版本：README（说明重装/清数据后仍是同一设备）、CHANGELOG、插件版本 0.8.27。

## 验证

1. 单测覆盖三平台机器码解析与回退。
2. 假后端回归：注册 → 删除 `directory.json` → 重启 → 同一 `deviceId`、同一子域名、库里一行。
3. 注入不同机器码/路径/平台，确认派生 ID 不同。
4. 已有安装升级：保留原 `directory.json` 时 `deviceId` 不变（单测断言）。

实现结果：新增 `device-identity.ts`、store 异步工厂、runtime 注入；`npm run typecheck`、全量 `npm test`（2822 通过）、`npm run build`、`check:version/check:docs/check:readme-links/check:mobile-release` 均通过。

## 不做

- 不改后端契约，不改 Android App。
- 不自动删除已存在的重复记录（避免误删同名真机）。
