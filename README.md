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

## 架构

### 总体结构

```mermaid
flowchart TB
  owner(["主人<br/>私信 · 频道 · 消息串"])
  subgraph bridge["dsh-slack-bridge（node app.js）"]
    entry["事件入口<br/>只认主人 · 去重"]
    dispatch{"分发器"}
    router["router.js<br/>私信意图路由"]
    runner["headless 运行器<br/>按会话排队 · 限并发"]
    submit["异步投递<br/>submitToWeb"]
    watch["会话监视器<br/>每个网页会话一个"]
    api["本机接口 127.0.0.1:3091<br/>/api · /hook"]
    store[("state/<br/>会话绑定 · 未完成消息<br/>监视进度 · 路由纠正")]
  end
  llm["路由模型<br/>OpenAI Responses 兼容端点"]
  headless["机器人自己的 DSH 会话<br/>dsh --profile headless"]
  web["DSH 网页服务<br/>「默认工作区」的会话"]
  apps["本机应用<br/>（外部钩子）"]

  owner <-->|"Socket Mode（slack run）"| entry
  entry --> dispatch
  dispatch -->|"顶层私信 · 自动分配开"| router
  dispatch -->|"已绑定网页会话"| submit
  dispatch -->|"其余消息"| runner
  router -.->|"/v1/responses"| llm
  router --> submit
  runner --> headless
  submit -->|"session/prompt"| web
  watch -->|"session/wait"| web
  web -.->|"收发 Slack，不接触机器人令牌"| api
  headless -.-> api
  api -->|"转发命中的消息与按钮"| apps
```

机器人本身不做任务，只负责“消息交给谁”和“结果送回哪里”：执行留在 DSH 会话里，路由模型只做一次轻量的分类。

### 一条消息怎么走

```mermaid
flowchart TD
  m["Slack 消息"] --> o{"来自主人？"}
  o -->|否| drop["忽略"]
  o -->|是| h{"命中外部钩子？<br/>已注册的消息串 · 触发词"}
  h -->|是| hook["转给本机应用"]
  h -->|否| c{"命令？<br/>/ls · /ss · 新会话"}
  c -->|是| cmd["执行命令并回复"]
  c -->|否| dm{"顶层私信<br/>且自动分配开？"}
  dm -->|是| route["意图路由<br/>选定或新建网页会话<br/>（出错时交给机器人自己的会话）"]
  dm -->|否| b{"已绑定网页会话？"}
  route --> sub["异步投递到网页会话"]
  b -->|是| sub
  b -->|否| bot["机器人自己的会话<br/>每个消息串一个 · 顶层共用滚动会话"]
  bot --> must{"私信或被 @？"}
  must -->|是| reply["一定回复"]
  must -->|否| judge["智能体自己判断<br/>不需要时回答 NO_REPLY"]
```

### 私信意图路由

```mermaid
flowchart TD
  corr[("纠正样本<br/>state/router.json")] -.-> ask
  start["顶层私信"] --> pin{"10 分钟内手动 /ss 过？"}
  pin -->|是| manual["留在手动选的会话"]
  pin -->|否| ask["路由模型<br/>候选会话标题（最多 12 个）· 当前会话<br/>最近私信 · 历史纠正样本"]
  ask -->|"current，或短消息且置信度低于 0.5"| cur["当前会话"]
  ask -->|route| pick["选中的会话"]
  ask -->|new| fresh["新建网页会话"]
  ask -.->|"重试一次仍失败"| fb{"消息里点名了某个会话？"}
  fb -->|是| named["点名的会话"]
  fb -->|否| cur
  cur --> tag["投递；回复开头标注【会话标题】"]
  pick --> tag
  fresh --> tag
  named --> tag
  manual --> tag
  tag -.->|"发错了：/ss move 序号"| move["撤回并改发到正确会话<br/>同时写入纠正样本"]
```

只给模型看会话标题：会话内容会随话题漂移，还会吸收发错的消息，实测反而降低准确率。

### 异步投递与回复

```mermaid
sequenceDiagram
  autonumber
  participant U as 主人（Slack）
  participant B as dsh-slack-bridge
  participant W as DSH 网页会话
  participant M as 会话监视器
  U->>B: 消息（可带文件、图片）
  B->>B: 下载附件，加 👀
  B->>W: session/prompt
  alt 会话正在运行
    W-->>B: steer：下一步就能看到
    B-->>U: “已经插进去了，做完一起回复”
  else 会话空闲
    W-->>B: 开始新一轮
  end
  B->>M: 登记等待者，游标写入 state/watchers.json
  Note over B: 分发器到此结束，不等回答
  loop 每次 session/wait 最多 25 秒
    M->>W: 从游标开始等
    alt 等审批或回答
      M-->>U: 提醒去网页处理（同一处只提醒一次）
    else 会话停下
      W-->>M: 最新回答 + 这段时间的 turn/end
    end
  end
  M-->>U: 【会话标题】失败原因与建议（如有）+ 回答 + 文件
```

### 常驻与恢复

```mermaid
flowchart LR
  task["Windows 计划任务<br/>登录时启动 · 每 5 分钟检查"] --> ps["run-bot.ps1<br/>单实例 · 看门狗 · 退避重启"]
  ps --> sr["slack run"] --> app["node app.js"]
  app <--> st[("state/<br/>pending.json 未完成消息<br/>watchers.json 监视进度<br/>sessions.json · web-bindings.json")]
  flag["state/restart-request"] -.->|"空闲时退出"| app
  app -.->|"退出后重新拉起<br/>重放消息 · 恢复监视器"| ps
```

### 设计思路

不少做法与 [DeepSeek Super-agent](https://github.com/deepseek-ai/dsh-superagent-prototype) 的设计相近：

| 本项目 | Super-agent 中的对应 |
|---|---|
| 路由模型只决定“交给谁”，执行留在各会话 | 主会话评估、派工，工单交给独立的执行器会话（Router / Worker） |
| 每个消息串一个会话，后续消息直接进入 | Thread 与 Subscription：后续讨论直接送到对应工单 |
| 会话忙时以 steer 插入 | Input 在执行器的下一步送达 |
| 未完成消息与监视进度持久化，重启后续传 | 先存储再执行，重启后恢复 |
| `NO_REPLY`：只在需要时说话 | 尽量少占用人的注意力 |
| 只听主人；会话通过本机接口收发，不接触令牌 | Policy 的准入名单；执行器通过包装命令访问外部，执行变量不含凭据 |

### 代码结构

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
| `promptNote` | 附在每条发进网页会话的消息标记里，例如 `请用简体中文回复`。每一轮都会带上；用户级 `AGENTS.md` 只在会话第一次请求时读取，之后的修改到不了已开着的会话 |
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
