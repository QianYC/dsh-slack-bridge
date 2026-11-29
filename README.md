# dsh-slack-bridge

[English](README.en.md) | 中文

在 Slack 里使用 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）：一个只听主人指挥的 Socket Mode Slack 机器人，背后由 DSH 的智能体干活。

## 功能

- **两种会话**
  - 频道和消息串：机器人用 `dsh --profile headless` 运行自己的会话。被 @ 时必回；频道里的其他消息由智能体判断要不要回（不需要时回答 `NO_REPLY`）。每个消息串一个会话，频道顶层消息共用一个滚动会话。
  - DSH 网页会话：`/ls` 列出 DSH 网页「默认工作区」的会话，`/ss <序号>` 把频道或私信接到某个网页会话上，`/ss new` 新建会话（默认全部权限，`/ss new safe` 用默认权限）。消息会出现在网页上，回复发回 Slack。
- **私信自动分配**：私信里的每条消息先交给一个轻量模型判断意图，发到最相关的网页会话；没有相关的就新开一个。回复开头标出 `【会话标题】`。`/ss move <序号>` 把发错的上一条消息撤回并改发，同时记为纠正样本；`/ss off` / `/ss auto` 关闭或打开自动分配。归档的会话不参与。
- **完全异步**：消息一到就送进会话，会话正忙时以 steer 方式插入正在进行的一轮，空闲时开始新的一轮。每个会话一个后台监视器，在会话停下时转发最新回答；重启后从保存的进度继续。
- **报错同步**：一轮出错（模型调用失败、会话过大、限流等）时把原因和建议发到 Slack；连不上 DSH 网页服务、进程级异常会提醒主人。
- **文件与图片**：回答里的本地图片或文件链接会上传到 Slack；Slack 里发来的图片和文件会下载给智能体。
- **本机 Slack 接口**：`POST http://127.0.0.1:3091/api`（`{method, params}`，请求头 `x-bridge-token` 取自 `state/http-token`）。DSH 会话（包括沙箱里的）通过它收发 Slack 消息，看不到机器人令牌。
- **外部钩子**：本机应用可以通过 `POST /hook` 注册，接管自己消息串里的主人消息、匹配触发词的顶层消息，以及 `action_id` 以 `hook:<名字>:` 开头的 Block Kit 交互。
- **常驻运行**：`run-bot.ps1` 守护 `slack run`（崩溃、退出自动重启，带退避），配合 Windows 计划任务开机运行。代码更新后创建 `state/restart-request`，机器人会在空闲时退出并被重新拉起。

## 工作方式

```
Slack ──Socket Mode── slack run ── node app.js ─┬─ dsh --profile headless …   （机器人自己的会话）
                                                ├─ DSH 网页服务 /api/*        （网页会话：提交、等待、列表）
                                                ├─ 路由模型 /v1/responses     （私信意图判断）
                                                └─ 127.0.0.1:3091/api         （供 DSH 会话调用的 Slack 接口）
```

- `app.js`：Slack 事件处理、队列、异步投递与监视器、命令、本机接口。
- `dsh-web.js`：DSH 网页服务的 RPC 客户端（会话列表、提交、等待、读取事件）。
- `router.js`：私信意图路由（候选会话标题 + 最近私信 + 纠正样本 → 选择会话或新建）。
- `util.js`：公用小工具。
- `run-bot.ps1`：Windows 守护脚本。
- `manifest.json`：Slack 应用清单（权限、事件、`/ls` `/ss` 命令）。

## 前置条件

- Node.js 22 或更新（DSH 0.2.3 需要 24.22.3+ 或 26.13.1+）。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：`npm install -g @deepseek-ai/dsh`，并能运行 `dsh --profile headless` 与 `dsh web`（网页会话功能需要后者在运行）。
- [Slack CLI](https://docs.slack.dev/tools/slack-cli/) 并已登录；一个可以安装应用的 Slack 工作区。
- 私信自动分配需要一个 OpenAI Responses 兼容的端点（默认 `http://127.0.0.1:4141/v1`，例如 [copilot-api](https://github.com/ericc-ch/copilot-api)）。

目前只在 Windows 上使用过：`run-bot.ps1`、默认的 DSH 安装路径（`%APPDATA%\npm`）和进程匹配都按 Windows 编写。`app.js` 本身可以在其他系统运行，需要自己设置 `dshBin` 并替换守护方式。

## 安装

```sh
git clone https://github.com/QianYC/dsh-slack-bridge.git
cd dsh-slack-bridge
npm install
slack run            # 第一次运行时按提示用 manifest.json 创建并安装应用，记下应用 id
```

复制 `bot.config.example.json` 为 `bot.config.json` 并填写：

| 字段 | 说明 |
|---|---|
| `owner` | **必填**。机器人只听这个 Slack 用户（`U…`），其他人和其他机器人一律忽略 |
| `slackAppId` | `run-bot.ps1` 用来运行 `slack run --app <id>` |
| `workdir` | 机器人自己会话的默认工作目录（默认用户目录） |
| `channelWorkdirs` | 按频道指定工作目录：`{ "<频道 id>": "<目录>" }` |
| `botSessionsRoot` | 机器人会话的存储目录（默认 `~/.dsh/slack-bot-sessions`，与网页服务分开，避免写锁冲突） |
| `dshBin` | DSH 入口 `lib/bin.js`（默认 `%APPDATA%\npm\node_modules\@deepseek-ai\dsh\lib\bin.js`） |
| `dshWebUrl` | DSH 网页服务地址（默认 `http://127.0.0.1:3080`） |
| `routerLlmUrl` / `routerModel` | 私信路由模型的端点与模型 |
| `permissionMode` | 机器人自己会话的权限（默认 `workspace-write`） |
| `maxConcurrent` / `timeoutMs` | 并发数与单轮超时 |

每个字段也可以用环境变量覆盖：`DSH_BOT_OWNER`、`DSH_BOT_SLACK_APP_ID`、`DSH_BOT_WORKDIR`、`DSH_BOT_CHANNEL_WORKDIRS`（JSON）、`DSH_BIN`、`DSH_WEB_URL`、`DSH_BOT_ROUTER_URL`、`DSH_BOT_ROUTER_MODEL` 等，见 `app.js` 开头的 `CONFIG`。路由模型的 API 密钥取自 `DSH_BOT_ROUTER_KEY` 或 `LOCAL_API_KEY`，都没有时读 copilot-api 自己的配置。

### 常驻运行（Windows）

创建一个登录时运行、并每 5 分钟检查一次的计划任务（`MultipleInstances` 设为 `IgnoreNew`），执行：

```
conhost.exe --headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <项目目录>\run-bot.ps1
```

`conhost --headless` 避免弹出空的终端窗口。日志在 `logs/`：`bot.log`（机器人事件）、`runner.log`（守护脚本）、`run-*.log`（每次 `slack run` 的控制台输出）。

## 命令

| 命令 | 作用 |
|---|---|
| `/ls` | 列出「默认工作区」的会话（置顶在前、已归档不显示） |
| `/ss <序号或 id>` | 把当前频道或私信接到该网页会话 |
| `/ss new` / `/ss new safe` | 新建网页会话（全部权限 / 默认权限）并接上 |
| `/ss move <序号>` | 把上一条自动分配的消息改发到该会话，并记为纠正 |
| `/ss auto` / `/ss off` | 打开 / 关闭私信自动分配（`off` 同时回到机器人自己的会话） |
| `新会话` / `reset` | 频道里重新开始机器人自己的会话；私信里等同 `/ss new` |

## 安全

- 只处理 `owner` 的消息；令牌由 Slack CLI 注入进程，不写入项目目录。
- `state/`（会话绑定、待处理消息、本机接口密钥）、`logs/`（含消息内容）、`attachments/` 和 `bot.config.json` 都在 `.gitignore` 里，不要提交。
- `/ss new` 默认给新会话**全部权限**（`danger-full-access`），其中的智能体可以不经审批执行任何操作。不需要时用 `/ss new safe`。
- 本机接口只监听 `127.0.0.1`，需要 `x-bridge-token`；本机上能读取 `state/http-token` 的程序都能用机器人身份调用 Slack。

## 许可

MIT，见 [LICENSE](LICENSE)。项目起始于 Slack 的 [Bolt for JavaScript blank template](https://github.com/slack-samples/bolt-js-blank-template)。
