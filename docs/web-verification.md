# 签到助手验证说明

本文件保留 **v1.0.8** 的历史本地与 GitHub CI 验证结果，并说明当前代码的可复现流程与覆盖范围。自动回归使用临时安装、独立浏览器上下文和本地模拟站点，不读取日常浏览器凭据，也不对真实站点执行签到。经用户授权的真实账号验证单独记录，不属于自动回归。

## 2026-11-11 历史验证记录

验证日期为 **2026-11-11**，本地环境为 **macOS arm64、Node.js v24.13.1**。

| 检查 | 结果 |
|---|---|
| 应用构建 | 通过 |
| 前端 JavaScript 语法检查 | 通过 |
| 源码与测试严格类型检查 | 通过 |
| 后端回归 | 181 / 181 通过 |
| 可选浏览器扩展回归 | 20 / 20 通过 |
| 基础网页 UI / API 回归 | 22 项通过，生成 21 张截图 |
| 账号导入导出专项 | 11 项通过，生成 9 张截图 |

两套网页回归记录的 JavaScript 错误和外站异常均为 **0**。README 的桌面概览、手机概览与首次设置图片已更新为本次 v1.0.8 的模拟账号截图。

最终本地网页报告位于 `build/test-queue-after/report.json`，账号专项报告位于 `build/test-queue-accounts/report.json`。后端与扩展结果沿用同日已完成的回归；本次焦点修复未修改业务逻辑。

Docker 最终源码镜像与 Linux x64 GitHub CI 的验收结果见下文。

## AnyRouter 标准签到与内置站点密码流程

当前代码的新增检查范围包括：

- AnyRouter 与 AgentRouter 新建表单使用本站用户名或邮箱和密码，用户无需提供 Session Cookie 或站内用户 ID；自定义站点与 Sub2API 保留 Session / Token 表单。
- 后台密码登录兼容站点 Session Cookie 和新版 New API 的 `data.user` / Bearer Token，先核对登录与 self 身份；新版 Bearer Token 仅留在任务内存中，旧 Session 账号和文件备份继续兼容。
- AnyRouter 使用标准 `/api/user/checkin`，按配置时区查询当前月份，严格读取 `data.stats.checked_in_today`；今日已签时不提交，未签时只提交一次。
- 状态查询失败或字段异常不能误记为今日未签；提交后的未知结果不自动重放请求。
- 覆盖明确的重复签到响应、身份不一致、签到后状态或余额读取失败，以及月份时区边界。

上文和下文标明 2026-11-11 的通过数量、截图、镜像及 CI 记录均为历史验收，不能代表这次逻辑改动已通过；本次结果以对应测试运行输出和新生成报告为准。

## 2026-12-01 本轮本地验证

本轮在 Windows x64、Node.js v24.22.2、系统 Chrome 下执行，基于主线加入 AnyRouter 标准接口和内置站点密码录入的改动，结果为：

| 检查 | 结果 |
|---|---|
| 后端构建 | 通过 |
| 源码与测试严格 TypeScript 检查、前端与 smoke JavaScript 语法 | 通过 |
| 后端回归 | 213 / 213 通过，0 失败、0 跳过 |
| 历史兼容扩展回归 | 20 / 20 通过 |
| 基础网页 UI / API | 23 项通过，23 张截图 |
| 账号迁移网页专项 | 11 项通过，9 张截图 |
| 两套网页的 JavaScript 错误与禁止请求 | 均为 0 |
| Docker 镜像回归 | 12 项容器检查、23 项基础网页、11 项账号专项全部通过 |

网页报告位于 `build/any-password-ui/report.json` 与 `build/any-password-transfer-ui/report.json`。浏览器引擎回归包含真实 Chrome 访问本地 WAF 模拟页的密码登录链路，验证无手填 Session / 用户 ID、旧内部 Session 不随登录 POST 发送、后续只使用新签发凭据；测试没有访问真实 AnyRouter 或 AgentRouter 账号。

本机 Docker Desktop Linux 引擎已启动，并从当前工作区构建 `checkin-assistant:any-password`。容器环境为 **Linux amd64、Node.js v24.23.0、Chromium 156.0.8078.114**。镜像 ID 为：

```text
sha256:e503d75d7c4b9e6009f6566f0bd635c087cd9f77ffa00f7128e5bfde1ccfd74c
```

容器验证报告位于 `build/any-password-docker/report.json`，两套网页报告位于同目录的 `ui/` 和 `account-transfer-ui/`，共生成 32 张截图。JavaScript 错误、禁止请求和临时容器清理错误均为 0。确认应用与 Chromium 使用 UID 1000、密钥和数据库权限为 0600，容器资源与本地构建字节一致。

重启后管理员登录、账号、密钥、日志和待导入状态全部保留。AnyRouter 模拟站点在完整容器流程中只收到 1 次签到 POST；重启后运行旧 Session 账号时，状态查询确认已签并跳过再次提交。Windows 工作区的 Shell 入口已规范为 LF，并由 `.gitattributes` 固定，避免 Linux 启动时受 CRLF 影响。

本地预览实例使用独立 Docker 数据卷 `checkin-assistant-any-preview-data`，仅监听 `http://127.0.0.1:8767`，首次使用在网页设置管理员账号。预览实例不写入项目的 `./data`，测试凭据与模拟账号只存在于已清理的隔离测试实例中。

## 2026-12-01 新版 Any 密码登录修复验收

本次继续处理正确账号密码被误报为登录失败或身份不一致的问题。新版登录成功响应把身份放在 `data.user`，并签发 `data.access_token` 与 Bearer 类型；旧实现只读取顶层 `data.id` 并要求 Session Cookie，因而不能完成后续身份校验。

修复后，Any 密码登录使用 `/api/user/login?turnstile=`，兼容嵌套身份与新版 Bearer，并先用 `/api/user/self` 核对身份和额度。Bearer 仅用于本次任务，验证成功后只保存确认的用户 ID、允许的 WAF Cookie 和旧 Session 清理结果；原有 Cookie 登录及 Sub2API 的独立 Token 刷新规则继续保留。防护页、HTTP 拒绝、业务拒绝、缺失身份与真正的身份冲突分别提示。

| 检查 | 结果 |
|---|---|
| 后端构建、源码与测试严格 TypeScript 检查 | 通过 |
| 前端与 smoke JavaScript 语法检查 | 通过 |
| 后端回归 | 238 / 238 通过，0 失败、0 跳过 |
| 浏览器扩展兼容回归 | 20 / 20 通过 |
| 新镜像容器检查 | 12 项通过 |
| 新镜像基础网页 / 账号迁移专项 | 23 / 11 项通过，共 32 张截图 |
| 两套网页 JavaScript 错误、禁止请求及临时容器清理错误 | 均为 0 |

本轮镜像为 `checkin-assistant:any-bearer`，Linux amd64、Node.js v24.23.0、Chromium 156.0.8078.114，镜像 ID：

```text
sha256:b58c54f581903f68b7ca40aaf057ac67bd6e9865a5aff93ac6d30f287190e8f3
```

回归报告位于 `build/any-bearer-final/docker/report.json`，完整后端输出位于 `build/any-bearer-final/backend.log`。新镜像中的应用、网页、扩展和部署脚本已与本地构建逐文件核对 SHA-256。

在 **2026-12-01 15:26（Asia/Shanghai）**，另用用户已保存的 Any 密码账号通过生产应用调度器执行了一次验证。真实站点登录、self 与今日签到状态查询均返回 HTTP 200，新版嵌套身份和 Bearer 已确认，最终状态为 `already_checked`。本次没有发送签到 POST，余额已同步，仅新增一条运行记录；临时 Bearer 没有写入账号凭据，旧 Cookie Session 已清理。报告仅含请求路径、状态和验证结论，不含账号密码、用户 ID 或 Token，位于 `build/any-bearer-final/live-verification.json`。

本地 `127.0.0.1:8767` 预览容器已更新并恢复为 `healthy`。升级前后确认管理员哈希、原密钥、账号和加密凭据、历史日志、定时设置完全一致；真实验证后保留原账号及启用状态，新增本次结果与正常的下次执行时间。原容器和停止服务时复制的完整数据卷快照均已保留，镜像、备份容器和备份卷的定位记录在 `build/any-bearer-final/preview-upgrade.json`。

## 环境

- Node.js 24.13 或更新的 24.x 版本。
- 系统 Chrome / Chromium，用于网页测试和需要浏览器的本地模拟流程。
- Docker，用于实际镜像、权限、健康检查与重启持久化验证。

可用 `CHECKIN_BROWSER_PATH` 指定浏览器可执行文件。Windows 的网页测试应显式设置此变量，例如 PowerShell 中执行 `$env:CHECKIN_BROWSER_PATH = 'C:\Program Files\Google\Chrome\Application\chrome.exe'`。后端浏览器测试也会读取该配置，镜像包含自己的系统 Chromium。

## 构建与后端

```bash
npm ci
npm run build
node --check web/app.js
node --check web/providers.js
npx --no-install tsc --noEmit --target ES2023 --module NodeNext \
  --moduleResolution NodeNext --strict --esModuleInterop --skipLibCheck \
  server/*.ts tests-node/*.test.ts
npm test
node --test browser-extension/tests/*.test.mjs
```

后端测试覆盖管理员首次设置与登录、密码哈希、会话和来源校验；站点模板、凭据校验与任务结果；AnyRouter 的标准签到状态与本站密码登录；账号导入导出、代理、加密存储与调度。存储测试会先关闭该临时安装的全部 SQLite 句柄，再清理目录，以适配 Windows 的文件占用规则。

后端测试最多同时运行两个测试文件，控制系统浏览器启动时的资源占用；全部用例、断言和应用校验时限保持一致。

首次设置重点检查：

1. 无管理员的数据库允许设置自选账号和密码，不生成或要求初始化令牌。
2. 成功设置自动登录，退出后仅正确的已保存凭据可以登录。
3. 重复或并发设置只能创建一次管理员，不能覆盖已有账号或额外签发会话。
4. 管理员、密码与会话在重启后保留，可选环境变量不能覆盖已保存的管理员。

## 网页 UI / API

```bash
npm run test:ui -- --output build/test-queue-after
npm run test:ui:accounts -- --output build/test-queue-accounts
```

基础网页检查覆盖首次空白表单、字段与密码确认校验、创建后进入控制台、过时创建页返回普通登录，以及错误账号和密码拒绝。继续检查账号及站点管理、额度单位、概览分布、快捷操作、定时设置、日志与 CSV，包含桌面和手机布局、键盘导航及弹窗取消。

弹窗打开期间，工作区真实 DOM 刷新不会夺走弹窗内的焦点；关闭弹窗后再次刷新，仍保留已恢复的控件焦点。

连接轮询状态不变时，取消控件的 DOM 节点与焦点保持不变。

账号文件专项覆盖密码加密和普通 JSON 下载、当前筛选范围、错误密码与文件格式、重复和无效预览、丢失响应后的安全重试、取消与迟到响应处理，以及手机长预览和操作按钮。该专项不请求原站登录、余额或签到。

报告和演示截图写入指定的 `build/` 子目录，测试结束后清理临时数据。README 中的界面图片仅使用模拟账号。

## Docker 镜像

**2026-11-11** 的最终源码镜像验收通过。容器运行环境为 **Linux arm64、Node.js v24.22.2、Chromium 156.0.8078.79**，验收镜像为 `checkin-assistant:queue-final`，本次构建的镜像 ID 为：

```text
sha256:56f485247ab58c3cd2fa53432a3aeb82dc9a449f6498ca83c4c3709b26295b0b
```

| 检查 | 结果 |
|---|---|
| 容器与持久化验收 | 12 项通过 |
| 容器基础网页 UI / API 回归 | 22 项通过，生成 21 张截图 |
| 容器账号导入导出专项 | 11 项通过，生成 9 张截图 |
| 两套网页回归的 JavaScript 错误与外站异常 | 均为 0 |
| 账号专项的外部业务请求 | 0 |
| 临时容器与数据清理 | `cleanup_errors: []` |

本次报告位于 `build/test-queue-docker/report.json`，网页和账号专项截图分别位于同目录的 `ui/` 与 `account-transfer-ui/`。这些报告和截图是本地验证产物，不随源码部署包分发。

复现命令：

```bash
docker build -t checkin-assistant:test .
node tests-node/docker-smoke.mjs \
  --image checkin-assistant:test \
  --output build/test-queue-docker
```

镜像验收检查生产入口、Node.js 健康检查、非 root 应用与 Chromium、私有数据文件权限及运行时资源一致性。在空数据卷验证无管理员的首次设置，并在容器重启后核对账号、管理员、密码、会话、密钥、记录和待导入状态。重复设置应返回 `409`，不覆盖凭据或签发会话。

同一镜像另运行基础网页和账号文件专项；生产配置检查使用隔离实例，确认测试站点覆盖不会进入生产配置。临时容器与数据由测试脚本清理，完成后检查报告中的 `cleanup_errors`。

## 源码部署包

打包需要系统提供 `tar` 与 `unzip`，用于生成归档和解包核对。

```bash
npm run package:web -- ./release
```

打包脚本生成 ZIP、tar.gz 和 `SHA256SUMS`，解包后逐文件核对字节、源码清单与入口权限。部署包包含运行和构建源码，不包含 `.env`、数据库、密钥、依赖目录或测试生成的数据。

## GitHub CI

**2026-11-11**，[GitHub CI 运行 42972396633](https://github.com/txy1042348976/checkin-assistant/actions/runs/42972396633) 对应源码提交 `8ada716`，`verify`、`docker` 与 `package` 三个任务均通过。Runner 为 **Ubuntu 26.04.1、Linux amd64（x64）**；源码测试与 CI 镜像均使用 **Node.js v24.22.2**，Runner Chrome 和镜像 Chromium 均为 **156.0.8078.79**。

| 任务 | 结果 |
|---|---|
| `verify` | 后端 181 项、扩展 20 项、UI 22 项与账号专项 11 项全部通过；网页分别生成 21 与 9 张截图 |
| `docker` | 12 项容器检查通过；UI 22 项与账号专项 11 项全部通过，合计生成 30 张截图 |
| `package` | 116 个源码文件，ZIP 与 tar.gz 的解包、逐文件核对和 SHA-256 校验通过 |

## 验证边界

本地模拟测试验证应用的校验、保存、任务、取消和持久化行为。实际站点的网络、WAF、凭据有效期和人工验证码可能改变运行结果；应用以当次站点响应记录成功、同步、失败或奖励未知。

2026-11-11 的历史结果覆盖 macOS arm64 本地安装、Linux arm64 容器与 Linux x64 GitHub CI；2026-12-01 的本轮结果覆盖 Windows x64 本地安装与 Chrome，以及 Docker Desktop 中的 Linux amd64 镜像。各次验证的环境、版本和通过数量以对应报告为准。
