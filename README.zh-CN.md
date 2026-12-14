<p align="center">
  <img src="./assets/readme/gemux.png" width="92" height="92" alt="gemux">
</p>

<h1 align="center">gemux</h1>

<p align="center"><strong>Gemini Multiplexer</strong></p>

<p align="center">
  <a href="./LICENSE"><img alt="GPL-3.0-only" src="https://img.shields.io/badge/license-GPL--3.0--only-blue?style=flat-square"></a>
  <a href="./package.json"><img alt="Node.js 22.5.0 或更高" src="https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/blob/v0.1.0/src/mcp/contracts.ts"><img alt="MCP 2025-11-25" src="https://img.shields.io/badge/MCP-2025--11--25-6754bf?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/actions/workflows/ci.yml"><img alt="持续集成" src="https://github.com/tiezbro/gemux/actions/workflows/ci.yml/badge.svg?branch=main"></a>
</p>

<p align="center"><a href="./README.md">English</a> · <strong>简体中文</strong>　｜　<a href="#install">安装</a> · <a href="#how">核心亮点</a> · <a href="#architecture">架构图</a> · <a href="#sessions">会话唤醒</a> · <a href="#features">全能力列表</a> · <a href="#setup">本机配置</a> · <a href="#install-prompt">一键安装提示词</a></p>

我们做 gemux，就是想让 Gemini 网页版成为你常用 Agent 的**全能力开发子代理（Subagent）**。

**谁委派，Gemini 就跟谁走。** 主控还在 `main`，修登录的子 Agent 已经切到了 `fix/login`。我们希望子 Agent 一发出委派，Gemini 就能在它的工作树里接着干，连刚改完、还没提交的两个文件都能看见。

<sub>感谢 <a href="https://github.com/DicSeek/gemlatch">GemLatch</a> 团队。使用这个项目的经历给了我们最初的灵感。</sub>

> **本版范围**　v0.1.0 交付可安装的 CLI、本地执行内核、Pi 接入示例和 Ego Lite 驱动。真实 Gemini 连接器尚未通过逐请求来源核验，真实项目读写保持关闭。下面的架构图展示完整设计，Web 后台截图来自 V3 原型。

<a name="install"></a>

## 安装 v0.1.0，跑通第一份本地委派

准备 Git、Node.js 22.5.0 或更高版本和 npm。安装后无需 pnpm、Google 账号或公网入口即可自检。

```sh
npm install --global gemux@0.1.0
gemux --version
gemux --help
gemux --self-test
```

自检创建临时 Git 工作树，启动两个本机 MCP 端点，由模拟执行者领取任务、读取文件并交回原文，随后核对 SQLite WAL。它不读取你正在开发的项目，也不调用模型。想让 Agent 代装，可以[复制文末的提示词](#install-prompt)。

也可以直接从 [GitHub Release](https://github.com/tiezbro/gemux/releases/tag/v0.1.0) 下载 `gemux-0.1.0.tgz` 和 `SHA256SUMS`，放在同一目录。校验通过后再安装。

```sh
shasum -a 256 -c SHA256SUMS &&
npm install --global ./gemux-0.1.0.tgz &&
gemux --self-test
```

[配置本机监听器](#setup) · [Pi 接入说明](./examples/pi/README.md)

<a name="how"></a>

## 核心亮点

| 能力 | 用起来有什么不同 | v0.1.0 验证范围 |
| --- | --- | --- |
| **Gemini 优先开发** | 只差一步真机验证，原 Agent 就只接那一步。 | 合成执行者 |
| **一次配置，跨项目复用** | 授权范围内定位项目和关联工作树。 | 内核支持，自动接入待完善 |
| **多 Agent 并发，独立上下文** | 写同一棵树时轮流写，其他工作树可以并行。 | 本机双路隔离测试 |
| **权限继承** | 上游只读时 Gemini 也只能读。 | 宿主授权与工具逐次核验 |
| **原会话按需唤醒** | 结果和问题沿原调用链返回。 | Pi 原生扩展与本地协议 |
| **验收不通过，原地自修** | 可修问题直接返回原执行者，最多自修 3 次。 | 受信测试项目 |
| **断点接力** | 先确认旧端停写与文件版本，再交回原调用者。 | 内核与 Pi 只读交接测试 |
| **长期会话绑定** | 按需关页，恢复时续用原对话。 | 页面管理和宿主事件接口 |
| **原文直交，零额外推理** | 宿主直接显示安全正文，省去模型转述。 | Pi 手动命令 |
| **浏览器静默运行** | 一个专属浏览器实例承载多个独占标签页。 | Ego Lite 离线合成页面 |

[**复制安装提示词给 Agent**](#install-prompt)　·　[连接本机 MCP](#setup)　·　[Web 后台设计预览](#console)

## 让上游 agent最大化限度0token消耗

在 Pi 手动命令的本机验收中，5 条命令对应 4 次派发，有一次直接取回了已有结果。另一次只读接手测试中，3 条命令只触发了 1 次开发派发。两组都使用模拟执行者，Pi 没有为展示结果再发起模型调用。

假设 Gemini 连改两轮，第三次验收才通过。前两次的报错都由 gemux 直接交回 Gemini。验收通过后，支持原文直交的宿主把结果直接显示在原会话里。

**从派单结束到原文送达，支持直交的上游 Agent 可以额外消耗 0 Token。** 这只计算为轮询、重试和复述而额外触发的上游推理。初始委派、独立审计、结果整合、人工补答和剩余开发各有自己的成本。

### 协作设计 · 如果只差最后一步真机验证

[![协作原理图。Gemini 在同一棵工作树开发，独立完成时原文直交，需要接手时由发起者继续。](./assets/readme/delegation.zh-CN.svg)](./assets/readme/delegation.zh-CN.svg)

> 修好登录后的页面跳转，补个回归测试，最后在连着电脑的那台手机上试一下。

手机只有原 Agent 能操作。为了最后这一步，让它从头包办代码和测试，太可惜了。

Gemini 可以先查出跳转地址在哪儿丢了，补上能复现问题的用例，修好回调，再跑完项目检查。剩下的真机验证交回原 Agent。它打开的就是 Gemini 已经改过的工作树，不用收补丁、切分支，也不用重新跑一遍开发流程。

**正式交接只有一次，余下的开发由原调用者做到底。** 哪怕它本身就是一个子 Agent，任务也不会落到父会话或另一个恰好在线的 Agent 手里。需要独立复核时，仍可让 Gemini 只读审计。

![交接详情示例。已完成三步并保留两个文件的修改，原 Codex 会话从第四步接手。](./assets/readme/handoff.png)

*V3 原型示例，使用合成数据。右侧保留三步进度和两份修改，演示原 Codex 会话如何接手。*

### 我们故意在写完第一个文件后断开了连接

在促成 gemux 设计的早期实验中，Pi 把一个解析器的 bug 交给了 Gemini。计划只有两步，先补回归测试，再修解析器。测试文件刚写进工作树，还没来得及回报进度，我们就断开了连接。

**Pi 没收到交接说明，却知道该接着改哪个文件。**

确认 Gemini 停写后，Pi 检查了工作树。新测试已经在了，解析器还没动。跑一遍，7 项通过、7 项失败。Pi 只改了解析器，14 项全部通过。随后，另一条 Gemini 对话只读复验了改动。中间没人再发一句“继续”。

我们又让另一个 Agent 抢先改了同一行。复测依然是 7 项通过、7 项失败。这次 Pi 保留了同伴的实现，复验给出了 `CHANGES_REQUESTED`。

同样是 7 项失败，一次该接着写，一次得停手。**进度表上的勾只能告诉你做过什么，文件版本才能告诉你眼前这份代码还能不能接着改。**

<a name="architecture"></a>

## 三条对话，两棵工作树，一个 `@gemux`

下图是完整架构的设计。v0.1.0 已用独立测试通道验证两条委派可以读取各自的同名文件，交换任务凭据后两次调用均被拒绝。图中的多宿主组合和共享 Gemini 连接器属于目标接入方式。

[![多路复用架构图。上游 Agent 将任务交给 gemux，独立的 Gemini 对话通过共享连接器使用各自工作树的工具。](./assets/readme/architecture.zh-CN.svg)](./assets/readme/architecture.zh-CN.svg)

图里的 A 和 B 都在改登录模块。A 排查回调地址，B 研究错误文案。如果整个项目只开一条聊天，两边的讨论很快就混在了一起。每次派单都新开一条，A 明天再来补测试，又得把今天的事解释一遍。

**工作树决定改哪份代码，会话决定续哪段对话，授权决定这一轮能做什么。**

| 问题 | 依据 |
| --- | --- |
| **改哪份代码？** | 跟随直接委派者的实际 Git 工作树、分支和获准子目录。A、B 共用文件，C 在另一棵树改缓存，不必等它们。 |
| **接着哪段对话聊？** | 按调用者、原生会话、会话分叉和工作现场长期绑定。A、B 分别续聊。切回原工作树时，核对后可以继续用原对话。 |
| **这次能做什么？** | 每轮重新核对来源、角色和可委派权限。昨天能写，今天改成只读，旧对话不会把昨天的写权带回来。 |

这就是 **Gemini Multiplexer** 这个名字的来历。上游通过北向 MCP 交代任务。Gemini 通过同一个 `@gemux` 入口调用南向 MCP 工具。每次读写前，gemux 都要确认是哪条对话在调用、该去哪个工作树、这轮是否仍然获准。

gemux 独立运行。首个原生接入示例是 Pi。Codex、Claude Code、Antigravity，以及通过 Paseo、Orca、T3 Code 等编排环境接入，都属于后续适配范围。

<a name="sessions"></a>

## 你已经切到另一个项目了，谁来收结果？

以支持原会话回传的宿主为例。当前 Pi 示例可以直接显示结果并按原单恢复。自动唤醒、归档和故障通知取决于宿主提供的事件。

比如你在 Pi 里委派了导出功能，转身去另一个窗口看 API。Gemini 碰到一个小问题，空结果的 CSV 要不要保留表头？

问题会回到派单的 Pi 会话。你答一句“保留”，Gemini 就沿用原计划继续。你不必去找它在哪个标签页，也不用重发整份需求。

**唤醒原会话，和让上游模型再推理一次，是两件事。**

- **还能自己修**，固定检查把失败位置发回原来的 Gemini 对话，上游安静等着。
- **可以直接交付**，宿主把通过安全检查的正文显示在原会话里。单份成品直接送达，目标是零额外推理。
- **需要你决定**，原会话带回具体问题或授权提示。Google 登录和授权由你在官方页面完成。
- **确实需要接手**，原 Agent 收到计划、已确认的改动、冲突和剩余步骤，把精力花在真正没做完的部分。

如果会话暂时断开，可以凭原委派号取回结果。gemux 不会把消息投到最近打开的窗口，也不会为找回一份回执再派一次任务。

### 周五归档，周一接着写

[![会话唤醒时序图。首次委派建立绑定，结果返回原会话，归档释放页面，下次委派才重新打开原对话。](./assets/readme/session.zh-CN.svg)](./assets/readme/session.zh-CN.svg)

宿主在周五发来归档事件，gemux 等在途操作收尾，关闭对应标签页。周一取消归档，只是翻翻历史，浏览器不用跟着启动。

直到你说“给上次那个回跳问题再补个过期会话的用例”，gemux 才重新打开原对话，核对账号和工作树，签发新一轮权限。你改过的文件还在，上次为什么这么改，Gemini 也能接着聊。

如果原对话已被删除，gemux 确认后会用上游保留的必要上下文重新绑定。临时掉线或登录过期时，原绑定继续保留。

<a name="features"></a>

## 全能力列表

以下是本版的协议工具和策略。只有对应角色、工作树与权限均通过核验，工具才会执行。文件修改、命令执行和固定验收已在受信测试项目中验证。真实宿主缺少可独立约束项目脚本的运行器时，执行和依赖这些检查的写入保持关闭。

### 上游 Agent 的 3 个 MCP 工具

| 工具 | 用途 |
| --- | --- |
| `delegate_turn` | 发起委派，按原单恢复、补答，或提交原 Agent 接手后的结果。 |
| `cross_review` | 让独立的只读会话按指定文件、Git 差异或已完成的委派复核。 |
| `reset_session` | 显式换一条新的 Gemini 对话。已排在前面的任务按原顺序收尾。 |

### 执行端的 9 个 MCP 工具

Gemini 领取任务时能看到本轮实际可用的能力。你只授权阅读，它就只能读。你允许修改 `src/`，同时限定检查程序，它可以改代码、提交验收，gemux 按预设运行检查。无需给它任意执行命令的权限。

| 工具 | 能做什么 |
| --- | --- |
| `claim_turn` | 领取任务目标、限制、已有计划、进度、项目快照和验收要求。 |
| `code_search` | 按文本或正则搜索代码，带出匹配位置和上下文。 |
| `code_outline` | 查看文件中的类、函数、签名和层级，先定位再读正文。 |
| `batch_read` | 一次读多个文件或行段。内容脱敏，版本指纹按原始字节计算。 |
| `git_diff` | 核对工作区、暂存区、指定基准或仅本轮产生的改动。 |
| `safe_patch` | 按计划和版本精确修改文件，写前留快照。文件被别人改过时拒绝旧补丁。 |
| `rollback_turn` | 按快照或整轮恢复，保留后来出现的第三方改动。 |
| `scoped_exec` | 在获准的工作树和范围里运行预设，可限定测试文件、包和执行时间。 |
| `submit_turn` | 提交计划、发起澄清、请求验收、交回余项、交付结果或报告失败。 |

### 自动化与运行策略

| 能力 | 具体行为 |
| --- | --- |
| 委派开关 | 默认 `manual`，由上游明确委派。授权范围内可启用 `auto`。切换到 `off` 保留接入配置，也可以只让当前任务跳过 Gemini。 |
| 权限继承 | 取上游持有的权限、允许转交的范围和本机可执行能力的交集。收回权限立即生效，放宽权限不追溯旧任务。 |
| 工作树路由 | 核对真实目录、分支、关联工作树和会话分叉。无法确定目标时停止操作，不猜项目根目录。 |
| 并发与排队 | 同一开发会话串行。同树单写，跨树并行。排队不占执行名额，不因等得久就抢走写权。 |
| 持续会话 | 同一工作现场复用对话。归档释放页面，恢复按需唤醒，确认原对话已删除才重建。 |
| 模型与思考等级 | 默认 Task + Neon。明确要求 High 时使用能核实的 Chat + Neon High。只在确认未发送时考虑降级，避免重复派发。 |
| 偏好继承 | 每个字段按本次任务、会话、Agent、项目、全局的顺序查找，再校验组合。 |
| 文本附件 | 仅使用获准路径。上传前核对版本并脱敏，单批最多 8 份 UTF-8 文本、合计 8 MiB。 |
| 固定验收与自修 | 首次验收加最多 3 次自修，共 4 轮。可修的错误回到原对话。已通过验收只缺正文时，只补正文。 |
| 独立审计 | `off` 默认关闭，`advisory` 提供意见，`required` 要求明确批准。审计与开发分开，已交接的开发不会回派。 |
| 版本与恢复 | 写入前比对指纹，重复请求复用已确认结果。多文件修改失败时按记录逆序恢复，遇到新改动先保护现场。 |
| 后台浏览器 | 专属配置档保留登录。按负载分别调整常驻标签页和实际并发数，保护正在运行、等待确认或带草稿的页面。 |
| 配置与记录 | 静态参数只写入 `gemux.yaml`。SQLite 保存会话绑定、任务、快照和操作记录。配置管理器在编辑前保留备份。 |

[工具参数定义](https://github.com/tiezbro/gemux/blob/v0.1.0/src/mcp/contracts.ts) · [配置示例](./gemux.example.yaml) · [安全边界](./SECURITY.md)

<a name="console"></a>

## 本机 Web 后台 · V3 设计预览

下面是我们希望实现的使用方式。Ego Lite 在后台运行 Gemini 网页版，你在浏览器中查看任务和调整参数。v0.1.0 的 8788 端口提供上游 MCP 和管理 API，根地址还没有网页。

![本机 Web 后台概览。按项目、分支和委派方查看执行进度与资源占用。](./assets/readme/overview.png)

*界面使用示例数据。点击下方图片可放大。*

| 接入 · 查看上游 Agent 和 Gemini 的关联 | 概览 · 查出谁在等同一棵工作树 |
| :---: | :---: |
| [![Agent 接入与 Gemini 应用](./assets/readme/connections.png)](./assets/readme/connections.png) | [![并发时间轴与同树排队](./assets/readme/timeline.png)](./assets/readme/timeline.png) |
| **设置 · 调整常驻标签页和并发数** | **设置 · 分开管理自修与独立审计** |
| [![浏览器与资源](./assets/readme/preferences.png)](./assets/readme/preferences.png) | [![验收与审计](./assets/readme/checks.png)](./assets/readme/checks.png) |

如果登记十个项目，今天只在其中两个项目开工，另外八个就没必要常驻。反过来，一个项目也可能同时有三条对话。保留几个标签页、现在能跑几份任务、谁能写文件，分别由会话状态、机器负载和工作树占用决定。

<a name="setup"></a>

## 配置本机监听器

`gemux --self-test` 会自行退出。要让本机客户端发现工具，可用下方示例在一个临时空项目上启动监听器。需要 macOS 或 Linux、Git 和 OpenSSL。每次执行都创建独立目录和凭据，按 Ctrl+C 停止。

```sh
(
  set -eu
  umask 077
  demo="$(mktemp -d)"
  git init -q "$demo/project"
  cp "$(npm root -g)/gemux/gemux.example.yaml" "$demo/gemux.yaml"
  export GEMUX_WORKSPACE_ROOT="$demo/project"
  export GEMUX_MCP_SECRET="$(openssl rand -hex 32)"
  export GEMUX_ADMIN_TOKEN="$(openssl rand -hex 32)"
  export GEMUX_AGENT_TOKEN="$(openssl rand -hex 32)"
  printf 'gemux %s\n' "$demo"
  gemux --config "$demo/gemux.yaml" --state-dir "$demo/state"
)
```

这里使用全局安装包内的只读模板。状态目录只供这个实例使用，退出后留在打印出的临时目录里。独立启动显示 `NOT_CONNECTED` 表示监听器已就绪，尚无执行者。它允许发现工具，不会自行启动网页派单。

| 示例地址 | 谁使用 |
| --- | --- |
| `http://127.0.0.1:8788/upstream/mcp` | 可信宿主通过 Streamable HTTP 委派。每个宿主有独立的 Bearer 凭据，调用者、会话和实际工作目录由适配器提供。 |
| `http://127.0.0.1:8788/api/health` | 管理员在本机用独立凭据检查进程。健康检查不能证明执行者已连接。 |
| `http://127.0.0.1:8787/mcp/<secret>` | 本机测试执行者入口。路径密钥之外，仍需独立的执行者身份证据。 |

把私有配置、凭据、状态目录和专属浏览器配置档放在项目之外。保留示例中的回环监听地址，不要公开转发这些端口或把完整工具地址贴进聊天。模板默认关闭浏览器和隧道。

### 接入可信宿主

[Pi 原生扩展](./examples/pi/README.md) 注册四条手动命令，使用已落盘的可信 Pi 会话。`/gemux` 发起委派，`/gemux-resume` 找回原单，`/gemux-answer` 补答，`/gemux-finish` 只在明确交接后交回正文。扩展不会自动提供 Gemini 执行者。

需要完成委派时，可在受信应用中调用 `startDaemon`，注入宿主身份解析和受控执行者。源码中有[双端口示例](https://github.com/tiezbro/gemux/blob/v0.1.0/src/self-test.ts)和[真实 Pi SDK 对接示例](https://github.com/tiezbro/gemux/blob/v0.1.0/scripts/pi-smoke.mjs)，后者使用合成执行者。通用客户端能够列出 MCP 工具，不代表它能证明原会话和工作树身份。

### Ego Lite 的登录与检查

先停止占用相同状态目录的实例。在私有 `gemux.yaml` 中将 `egolite.launch` 设为 `start`，配置浏览器绝对路径 `executable`、环境变量引用 `account`、专属配置档名 `profile` 和[与页面匹配的选择器](https://github.com/tiezbro/gemux/blob/v0.1.0/src/browser/ego.ts)。登录仅由用户在专属窗口完成。以下两个操作会访问 Gemini 网站，均不发送模型请求。用实际私有路径设置 `CONFIG` 和 `STATE`。

```sh
gemux --config "$CONFIG" --state-dir "$STATE" --browser-login
gemux --config "$CONFIG" --state-dir "$STATE" --browser-check
```

页面就绪仅表示账号与页面状态符合检查条件。`source: unverified` 和 `dispatched: false` 表示调用来源未经确认、没有派单。网页执行还需受信宿主提供独立的 `PageSource`。单独启用浏览器启动选项无法满足这个条件。

<details>
<summary><strong>设计预览 · 将来如何关联一个 @gemux</strong></summary>

这张图展示目标接线。图中的管理网页、自动配置和公网 HTTPS 入口均不随 v0.1.0 启用，请勿据图开放端口。

[![规划中的管理页、上游 MCP 和 Gemini 工具入口](./assets/readme/connections.zh-CN.svg)](./assets/readme/connections.zh-CN.svg)

专属 Ego Lite 负责打开 [Gemini 网页版](https://gemini.google.com/app)。自定义应用关联在 [Gemini 关联应用](https://gemini.google.com/apps) 中完成。将来的设计由用户核对专用的 HTTPS 工具地址、授权范围和可用操作，确认应用名称为 `gemux`。之后不同项目复用这一个入口。管理地址和上游 MCP 均保留在本机。

</details>

<details>
<summary><strong>从源码验证本机协议和自修</strong></summary>

使用 Git、Node.js 22.5.0 及以上版本和 pnpm 10.34.10。这组命令使用临时目录与模拟执行者，无需 Google 账号。

```sh
git clone --branch v0.1.0 --depth 1 https://github.com/tiezbro/gemux.git
cd gemux
pnpm install --frozen-lockfile
pnpm test test/gatekeeper-loop.test.ts
pnpm typecheck
pnpm test
pnpm build
pnpm smoke
```

[自修测试](https://github.com/tiezbro/gemux/blob/v0.1.0/test/gatekeeper-loop.test.ts)把 `40` 故意改成错误的 `41`。测试报错后，原请求继续等待。拿旧指纹重试会被拒绝。执行者重读文件，修到 `42`，复验通过才交付。一条委派跑完两轮检查。

</details>

[持续集成](https://github.com/tiezbro/gemux/actions/workflows/ci.yml) · [GPL-3.0-only](./LICENSE) · [第三方声明](./NOTICE) · gemux 是独立开源项目，与 Google 无隶属关系。

<a name="install-prompt"></a>

## 一键安装配置提示词

把下面这段复制给能在本机执行操作的 Agent。它会安装固定版本，验证一次本地只读委派，并保留你现有的项目和 Agent 配置。

```text
请在当前开发机安装 gemux v0.1.0，完成本机只读自检。
官方仓库 https://github.com/tiezbro/gemux

1. 检查 Git、Node.js（至少 22.5.0）、npm、已有 gemux 和用户级安装权限。
   如果已经安装 0.1.0，核对来源后复用。其他版本不要直接覆盖。
2. 核对 npm 的 gemux@0.1.0 与官方仓库和发行记录一致。
   如果 npm 版本不可用，从官方 v0.1.0 Release 下载 gemux-0.1.0.tgz
   和 SHA256SUMS，在同一目录执行 shasum -a 256 -c SHA256SUMS。
   来源无法核实或校验失败时停止，不安装同名替代包。
3. 使用 npm install --global gemux@0.1.0 安装，不要自动提权。
   如使用已核实的发行包，改用 npm install --global ./gemux-0.1.0.tgz。
   依次执行 gemux --version、gemux --help 和 gemux --self-test。
4. 核对版本、退出状态和自检输出。报告本地双 MCP 和 SQLite 检查结果。
   自检通过只代表模拟执行者跑通了本机委派，不代表已接入真实 Gemini。

不读取现有项目内容，不修改 Agent 配置，不连接个人账号，不开公网入口。
不要索取或显示密钥、Cookie 和令牌。最后说明安装位置、验证结果和卸载方法。
```
