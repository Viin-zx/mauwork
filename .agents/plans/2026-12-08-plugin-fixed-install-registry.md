# 插件固定安装地址 + 自动发现新版本（OSS 上的 npm 目录）

> 状态：已交付（2026-12-08）：目录上线、插件 0.8.25 发布、`.npmrc` 自动写入已进 zr 分支；本机 desktop/web profile 已迁移。
> 背景：npm 账号被冻结，`@mauwork/mobile-access` 只能从 OSS 的带版本号 tarball 链接安装；每发一版就要换一次安装命令，桌面插件页的「检查更新」也看不到 OSS 上的新版本。

## 一、目标（用户视角）

1. 安装命令固定，不用再换版本号：
   `dsh plugin --profile desktop add @mauwork/mobile-access`
2. 发新版后，插件的「检查更新」能看到并一键更新到最新版；命令行也能固定命令升级。
3. npm 继续冻结也能照常发版；将来 npm 解冻可以两套并存，不返工。

## 二、原理（大白话）

npm 不是魔法：pnpm 装包时先问「这个包有哪些版本、最新是哪个、安装包在哪」，再下载对应的 tgz 并校验。这个「版本目录」不一定在 npmjs 上——可以把一份 JSON 放在 OSS，然后告诉 pnpm：`@mauwork` 开头的包去这个地址查目录。pnpm 就会像用 npm 一样工作：读目录 → 取 latest → 下载 tgz → 校验。

所以要做三件事：OSS 上维护这份目录；每个 profile 里加一行配置，指名 `@mauwork` 去 OSS 查；每次发版由 workflow 自动更新目录。

## 三、方案对比

| 方案 | 体验 | 成本 | 坑 |
| --- | --- | --- | --- |
| A. OSS 静态 npm 目录（推荐） | 与 npm 完全一致：固定包名安装、检查更新、历史版本可回退 | 改 1 个发布 workflow、主仓库 profile 初始化一行、一次插件发版 + 文档 | 老用户要重装一次把依赖从 URL 换成包名；pnpm 元数据缓存有几分钟延迟 |
| B. GitHub Release + 固定「latest」文件名 | 安装命令可固定 | 只改上传方式 | pnpm 对「同 URL 换内容」的缓存不可靠（完整性校验会撞旧值）；没有版本列表，桌面「检查更新」仍不可用 |
| C. 自建 npm 仓库（Verdaccio 等）/ 等 npm 解冻 | 体验最好 | 多一台常驻服务 + 运维；npm 解冻不可控 | 服务器成本、备份、证书、可用性都要自己扛 |

**推荐 A**：不新增常驻服务，pnpm 原生能力，和 npm 行为一致；成本最低。

## 四、方案 A 落地清单

### 1. OSS 版本目录（主仓库 workflow）

- 路径：对象 `updates/npm/@mauwork/mobile-access`（`@` 和 `%2F` 均已被 OSS 正确解析，已实测）。
- 内容：npm packument 的最小集合——`name`、`dist-tags.latest`、`versions[版本]`（直接使用 tarball 内的 package.json 全文，附加 `dist.tarball/integrity/shasum`）、`time`。
- 生成：扩展 `Publish Plugin · OSS`（`.github/workflows/plugin-oss.yml`）。先上传新 tgz，再扫描 `updates/plugins/*.tgz` 全量重建目录：解包读 package.json、算 sha512/sha1、取 OSS LastModified 作发布时间、按 semver 选 latest；目录最后写，失败不破坏旧目录。
- 响应头：`application/json`、`Cache-Control: no-store`（刚发版立即生效）。

### 2. 每个 profile 自动写好这一行（主仓库代码）

- 内容：`@mauwork:registry=https://mauwork-dl.zrshuiwu.com/updates/npm/`
- 位置：profile 目录的 `.npmrc`（pnpm 会读；已用真实 0.8.24 tarball + 82 个依赖实测通过）。
- 写入策略：只在文件里没有 `@mauwork:registry` 这一键时追加，不覆盖用户已有配置；用户自己改过的值不覆盖。
- 落点：
  - `initProfile`（新 profile 创建时写入）；
  - `loadProfile` / profile 启动（老 profile 补齐）；
  - `runProfilePnpm` / `viewProfilePackage`（CLI 与插件页真正跑 pnpm 前兜底补齐，防止「profile 从没被 App 启动过」）。
- 生效范围：只影响 `@mauwork` 前缀；其它插件仍走原来的 registry（npmmirror/npmjs）。
- 随下一次桌面版（`zr-*`）发布；在那之前可在自己机器上手动加这一行先行验证。

### 3. 插件 0.8.25

- 内容：`apps/mobile/release.json` 已指向 App 0.0.5（插件内 App 下载/版本信息随包更新）；文档改为固定安装命令。
- 顺手修插件自带的更新卡片：现在它查的是上游 npm 包 `dsh-mobile`（Mauwork 不用这个包名），属于失效逻辑；改成查 `@mauwork/mobile-access` 的 OSS 目录（`dist-tags.latest`），更新动作也从装 `dsh-mobile` 改为装 `@mauwork/mobile-access@<版本>`。
- 发 GitHub Release：当前 `Release` workflow 卡在 npm publish 一失败就整条中断（0.8.23/0.8.24 都是手动补的 Release）；改成 npm 任务失败不再挡 GitHub Release（保留 npm 任务，解冻后可用）。
- 跑 `Publish Plugin · OSS`，目录 latest 指向 0.8.25。

### 4. 文档与迁移

- 安装：`dsh plugin --profile desktop add @mauwork/mobile-access`
- 更新：桌面插件页「检查更新」；或 `dsh plugin --profile desktop add @mauwork/mobile-access@latest`
- 老用户（包括你现在的 desktop profile，依赖是 `https://…0.8.22.tgz`）：需要重装一次把依赖从 URL 换成包名，之后才能被「检查更新」识别（插件页对 URL 安装的包显示不可更新）：
  `dsh plugin --profile desktop add @mauwork/mobile-access@latest`

### 5. 验证计划（本地，零成本）

1. 用真实 0.8.24 tarball 在临时目录起静态目录服务：`pnpm view`（版本列表）、`pnpm add`（含 82 个依赖）已通过。
2. 新增一版模拟包 → `pnpm view` 立即看到新版本 → `pnpm update` 升上去（已通过）。
3. 主仓库改完后：临时 profile 里跑 `dsh plugin add`、`listVersions` 等价命令；确认别的插件仍能从原 registry 安装。
4. 上线后：用公开 URL 复核目录、tgz 可下载、`pnpm view` 返回 0.8.25；再在你机器上迁移并实测「检查更新」。

## 五、影响与风险

- 已装用户：不迁移就享受不到「检查更新」；迁移是一条命令，插件数据不受影响。
- pnpm 元数据缓存：刚发版立刻查可能还显示旧版本，几分钟后正常；桌面检查更新有缓存窗口，可接受。
- pnpm 11 的 `minimumReleaseAge`：新版本发布后的默认观察期内，`add @mauwork/mobile-access`（不带版本）会装到上一版；显式 `@<版本>` 不受限（更新卡片就是这么装的），pnpm 还会自动把该版本写进 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude`。新用户命令保持固定，装到旧版后下一次「检查更新」即升到最新。
- OSS 对象路径含 `@` 和 `%2F`：已实测阿里云 OSS 正确解析；目录对象很小，下载无压力。
- 安全：目录与 tgz 同域公开只读；pnpm 会用 integrity 校验，目录被篡改也装不上不一致的包。

## 六、待拍板

1. 是否允许自动往 profile 的 `.npmrc` 写这一行？（推荐：允许；只加 `@mauwork` 前缀，不改其它配置）
2. 「插件也发布下」是否现在就发 0.8.25（含 App 0.0.5 信息 + 新安装方式 + 更新卡片修复），还是等目录方案一起发？
3. 桌面版是否要为这一行 `.npmrc` 单独出一版（否则先手动加一行，等下次常规桌面发版再带上）。
