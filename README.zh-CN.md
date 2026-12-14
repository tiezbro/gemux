<p align="center">
  <img src="./assets/readme/gemux.png" width="92" height="92" alt="gemux">
</p>

<h1 align="center">gemux</h1>

<p align="center"><strong>Gemini Multiplexer</strong></p>

<p align="center">
  <a href="./LICENSE"><img alt="GPL-3.0-only" src="https://img.shields.io/badge/license-GPL--3.0--only-blue?style=flat-square"></a>
  <a href="./package.json"><img alt="Node.js 22.5.0 或更高" src="https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?style=flat-square"></a>
  <a href="./src/mcp/contracts.ts"><img alt="MCP 2025-11-25" src="https://img.shields.io/badge/MCP-2025--11--25-6754bf?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/actions/workflows/ci.yml"><img alt="持续集成" src="https://github.com/tiezbro/gemux/actions/workflows/ci.yml/badge.svg?branch=main"></a>
</p>

<p align="center"><a href="./README.md">English</a> · <strong>简体中文</strong> · <a href="./CHANGELOG.md">更新日志</a>　｜　<a href="#how">核心亮点</a> · <a href="#architecture">架构图</a> · <a href="#sessions">会话唤醒</a> · <a href="#features">全能力列表</a> · <a href="#setup">部署指南</a> · <a href="#install-prompt">一键安装提示词</a></p>

我们做 gemux，就是想让 Gemini 网页版成为你常用 Agent 的**全能力开发子代理（Subagent）**。

**配一次 `@gemux`，以后谁委派，Gemini 就跟谁走。** 主控还在 `main`，修登录的子 Agent 已经切到了 `fix/login`。这时子 Agent 叫来 Gemini，刚改过、还没提交的那两个文件，Gemini 打开就能看见。

活交出去，你就可以切到另一个项目。Gemini 在后台改代码、补测试、跑验收。做完了，答案回到原会话。遇到确实做不了的事，原 Agent 从最后确认的那一步接着干。**已经做完的工作，谁都不用再做一遍。**

<sub>感谢 <a href="https://github.com/DicSeek/gemlatch">GemLatch</a> 团队。使用这个项目的经历给了我们最初的灵感。</sub>

<a name="how"></a>

## 核心亮点

| 能力 | 用起来有什么不同 |
| --- | --- |
| **Gemini 优先开发** | 从看代码、改文件到验收交付，Gemini 先做完自己能做的部分。只差一步真机验证，原 Agent 就只接那一步。 |
| **默认 Task，兼容 Chat** | 开发任务默认用 Gemini 的 `Task + Neon`。也可以指定 `Chat`，需要 High 时，gemux 会先确认网页支持 `Chat + Neon High` 再派单。 |
| **一次配置，跨项目复用** | 一个 Google 账号、一个 Ego Lite 实例、一个 `@gemux`。授权范围内的新项目和关联工作树按需识别，省去逐仓库配置。 |
| **多 Agent 并发，独立上下文** | 各有各的 Gemini 对话。对同一棵工作树的写入依次进行，另一棵树上的任务照常跑。 |
| **权限继承** | Gemini 继承上游实际拥有且允许委派的权限。授权范围内的操作，无需每一步都来问你。 |
| **原会话按需唤醒** | 任务交出去就可以切换窗口。出结果、需要你回答或该接手时，消息只回到发起任务的会话。 |
| **验收不通过，原地自修** | Gemini 直接拿到具体的失败位置，最多自修 3 次。上游不用来回转发报错。 |
| **断点接力** | 先核对计划、文件版本和在途操作。确认可以安全接手后，原 Agent 从未完成的步骤继续。 |
| **长期会话绑定** | 归档时释放标签页，保留绑定。再次委派才恢复原对话，继续用上次的上下文。 |
| **原文直交，零额外推理** | 对支持直接显示的宿主，单份成果通过验收和安全检查后就能回到原会话，无需再调用模型复述。 |
| **浏览器静默运行** | Ego Lite 在后台工作，本机 Web 后台随用随开。管理页关着也能继续执行。 |

[**复制安装提示词给 Agent**](#install-prompt)　·　[手动接入 Gemini 网页版](#setup)　·　[本机 Web 后台](http://127.0.0.1:8788/)

## 让上游 agent最大化限度0token消耗

假设 Gemini 连改两轮，第三次验收才通过。前两次的报错都由 gemux 直接交回 Gemini。验收通过后，支持原文直交的宿主把结果直接显示在原会话里。

**从派单结束到结果送达，上游 Agent 无需再次调用模型，额外消耗 0 Token。** 等到需要合并多份结果、判断冲突或接手剩余开发时，再把 Token 用在这些工作上。

[![协作原理图。Gemini 在同一棵工作树开发，独立完成时原文直交，需要接手时由发起者继续。](./assets/readme/delegation.zh-CN.svg)](./assets/readme/delegation.zh-CN.svg)

> 修好登录后的页面跳转，补个回归测试，最后在连着电脑的那台手机上试一下。

手机只有原 Agent 能操作。为了最后这一步，让它从头包办代码和测试，太可惜了。

Gemini 可以先查出跳转地址在哪儿丢了，补上能复现问题的用例，修好回调，再跑完项目检查。剩下的真机验证交回原 Agent。它打开的就是 Gemini 已经改过的工作树，不用收补丁、切分支，也不用重新跑一遍开发流程。

**正式交接只有一次，余下的开发由原调用者做到底。** 哪怕它本身就是一个子 Agent，任务也不会落到父会话或另一个恰好在线的 Agent 手里。需要独立复核时，仍可让 Gemini 只读审计。

![交接详情示例。已完成三步并保留两个文件的修改，原 Codex 会话从第四步接手。](./assets/readme/handoff.png)

*登录修复的另一种接法。右侧列出已完成的三步、保留的两份修改和剩下的两步。*

### 我们故意在写完第一个文件后断开了连接

早期验证这套分工时，Pi 把一个解析器的 bug 交给了 Gemini。计划只有两步，先补回归测试，再修解析器。测试文件刚写进工作树，还没来得及回报进度，我们就断开了连接。

**Pi 没收到交接说明，却知道该接着改哪个文件。**

确认 Gemini 停写后，Pi 检查了工作树。新测试已经在了，解析器还没动。跑一遍，7 项通过、7 项失败。Pi 只改了解析器，14 项全部通过。随后，另一条 Gemini 对话只读复验了改动。中间没人再发一句“继续”。

我们又让另一个 Agent 抢先改了同一行。复测依然是 7 项通过、7 项失败。这次 Pi 保留了同伴的实现，复验给出了 `CHANGES_REQUESTED`。

同样是 7 项失败，一次该接着写，一次得停手。**进度表上的勾只能告诉你做过什么，文件版本才能告诉你眼前这份代码还能不能接着改。**

<a name="architecture"></a>

## 三条对话，两棵工作树，一个 `@gemux`

[![多路复用架构图。上游 Agent 将任务交给 gemux，独立的 Gemini 对话通过共享连接器使用各自工作树的工具。](./assets/readme/architecture.zh-CN.svg)](./assets/readme/architecture.zh-CN.svg)

图里的 A 和 B 都在改登录模块。A 排查回调地址，B 研究错误文案。如果整个项目只开一条聊天，两边的讨论很快就混在了一起。每次派单都新开一条，A 明天再来补测试，又得把今天的事解释一遍。

**工作树决定改哪份代码，会话决定续哪段对话，授权决定这一轮能做什么。**

| 问题 | 依据 |
| --- | --- |
| **改哪份代码？** | 跟随直接委派者的实际 Git 工作树、分支和获准子目录。A、B 共用文件，C 在另一棵树改缓存，不必等它们。 |
| **接着哪段对话聊？** | 按调用者、原生会话、会话分叉和工作现场长期绑定。A、B 分别续聊。切回原工作树时，核对后可以继续用原对话。 |
| **这次能做什么？** | 每轮重新核对来源、角色和可委派权限。昨天能写，今天改成只读，旧对话不会把昨天的写权带回来。 |

这就是 **Gemini Multiplexer** 这个名字的来历。上游通过北向 MCP 交代任务。Gemini 通过同一个 `@gemux` 入口调用南向 MCP 工具。每次读写前，gemux 都要确认是哪条对话在调用、该去哪个工作树、这轮是否仍然获准。

你可以直接用编程 Agent，也可以让 Paseo、Orca、T3 Code 等编排环境分配工作。只要接入端能提供可信的实际调用者和工作目录，gemux 就跟着走。已有的分支和 Worktree 仍由你或上游管理。

<a name="sessions"></a>

## 你已经切到另一个项目了，谁来收结果？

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

周五归档登录修复会话，gemux 等在途操作收尾，关闭对应标签页。周一取消归档，只是翻翻历史，浏览器不用跟着启动。

直到你说“给上次那个回跳问题再补个过期会话的用例”，gemux 才重新打开原对话，核对账号和工作树，签发新一轮权限。你改过的文件还在，上次为什么这么改，Gemini 也能接着聊。

如果原对话已被删除，gemux 确认后会用上游保留的必要上下文重新绑定。临时掉线或登录过期时，原绑定继续保留。

<a name="features"></a>

## 全能力列表

### 上游 Agent 的 3 个 MCP 工具

| 工具 | 用途 |
| --- | --- |
| `delegate_turn` | 发起委派，按原单恢复、补答，或提交原 Agent 接手后的结果。 |
| `cross_review` | 让独立的只读会话按指定文件、Git 差异或已完成的委派复核。 |
| `reset_session` | 显式换一条新的 Gemini 对话。已排在前面的任务按原顺序收尾。 |

### Gemini 的 9 个 MCP 工具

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
| 配置与记录 | 静态参数只写入 `gemux.yaml`。SQLite 保存会话绑定、任务、快照和操作记录。配置变更可预览、备份和回退。 |

[工具参数定义](./src/mcp/contracts.ts) · [配置示例](./gemux.example.yaml) · [安全边界](./SECURITY.md)

<a name="console"></a>

## Web 后台，平时关着就好

Ego Lite 在后台运行 Gemini 网页版。你日常用的浏览器只在调整设置、接入新 Agent 或排查问题时才需要打开 **[http://127.0.0.1:8788/](http://127.0.0.1:8788/)**。关掉管理页，正在执行的任务照常继续。

![本机 Web 后台概览。按项目、分支和委派方查看执行进度与资源占用。](./assets/readme/overview.png)

*界面示意，使用示例数据。点击下方图片可放大。*

| 接入 · 查看上游 Agent 和 Gemini 的关联 | 概览 · 查出谁在等同一棵工作树 |
| :---: | :---: |
| [![Agent 接入与 Gemini 应用](./assets/readme/connections.png)](./assets/readme/connections.png) | [![并发时间轴与同树排队](./assets/readme/timeline.png)](./assets/readme/timeline.png) |
| **设置 · 调整常驻标签页和并发数** | **设置 · 分开管理自修与独立审计** |
| [![浏览器与资源](./assets/readme/preferences.png)](./assets/readme/preferences.png) | [![验收与审计](./assets/readme/checks.png)](./assets/readme/checks.png) |

登记了十个项目，今天只在其中两个项目开工，另外八个就没必要常驻。反过来，一个项目也可能同时有三条对话。保留几个标签页、现在能跑几份任务、谁能写文件，分别由会话状态、机器负载和工作树占用决定。

<a name="setup"></a>

## 从安装到第一份委派

想让 Agent 代装，直接跳到[文末的安装提示词](#install-prompt)。手动配置时，先记住三个地址各归谁用。以下按 gemux、上游 Agent 和 Ego Lite 位于同一台开发机说明。

[![接入地址图。浏览器访问 8788 根地址，上游 Agent 使用同机的 upstream/mcp，Gemini 网页版填写独立的公网 HTTPS 地址。](./assets/readme/connections.zh-CN.svg)](./assets/readme/connections.zh-CN.svg)

| 填在哪里 | 地址 |
| --- | --- |
| 你自己的浏览器地址栏 | **`http://127.0.0.1:8788/`** |
| 上游 Agent 的 MCP 服务器地址 | `http://127.0.0.1:8788/upstream/mcp` |
| Ego Lite 中的 Gemini 网页 → 自定义应用 | `https://mcp.example.com/mcp/<secret>`，请从后台复制完整实际值。 |

### 1. 安装并打开本机后台

1. 从 [gemux 官方发行页](https://github.com/tiezbro/gemux/releases) 选择与你的操作系统和处理器匹配的发行包，校验后安装并启动用户级服务。使用 npm 时，按同一版本发行说明核对包名、版本和安装命令。
2. 确认本机有 Git 和 [Ego Lite](https://lite.ego.app/)。打开 [gemux 本机后台](http://127.0.0.1:8788/)，按首次启动提示完成本机身份验证，进入 **接入**。
3. 配置文件、运行状态和浏览器配置档放在开发仓库之外。保管好管理员凭据、各 Agent 的凭据和 Gemini 入口密钥，三者分开使用。

### 2. 给 Gemini 准备一个稳定的 HTTPS 地址

Gemini 的工具请求从 Google 服务端发出。它需要能从外部到达的 HTTPS 地址。在 Gemini 里填写 `127.0.0.1`，请求到不了你的开发机。

在 **接入 → HTTPS 入口** 选择已有域名，或按向导配置[固定 Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/)。下面用示例域名说明转发关系。

```text
https://mcp.example.com/mcp/<secret>
                 ↓ 保留请求路径
http://127.0.0.1:8787/mcp/<secret>
```

只对外转发 MCP 工具路径，**不要转发 8788、管理 API 或浏览器调试端口**。在后台完成入口检查，复制生成的完整 MCP 地址，保留末尾的密钥段。`<secret>` 是占位符。完整 URL 含有密钥，请直接粘贴到 Gemini 的服务器地址栏，不要放进聊天、截图或仓库。

### 3. 在 Ego Lite 中打开 Gemini，关联一次 `@gemux`

**Ego Lite 负责运行网页，MCP 关联保存在 Gemini 账号中。** 无需给 Ego Lite 安装 MCP 插件，也不用给每个项目建一个应用。

1. 在 **接入 → Ego Lite** 选择浏览器可执行文件和 gemux 专属配置档。通过这个配置档打开 [Gemini 网页版](https://gemini.google.com/app)，本人登录准备用来开发的 Google 账号。
2. 在同一浏览器配置档打开 [Gemini 关联应用](https://gemini.google.com/apps)。也可从 **设置 → 关联应用** 进入。部分界面在 **个人智能 → 关联应用** 或 **自定义 → 连接器** 下。
3. 找到 **自定义应用（Custom apps）**，选择添加。在 **MCP Server URL** 中粘贴第 2 步复制的完整 HTTPS 地址，点击下一步。仅在你的部署明确要求 OAuth 时填写对应的 OAuth 客户端信息。
4. 核对域名、权限和可用操作。确认其中包含 `claim_turn`、`batch_read`、`submit_turn` 等工具。应用显示名填 `gemux`，由本人阅读授权说明并确认关联。
5. 在 Gemini 新对话输入 `@`，从列表中选中 **gemux**，确认它呈现为已选应用。回到 **接入**，核对应用提及名为 `@gemux`，运行连接检查。

如果没有添加入口，先确认使用个人账号，并核对 [Google 的账号、地区、语言和历史记录要求](https://support.google.com/gemini/answer/17209137)。界面位置以[当前关联应用设置](https://support.google.com/gemini/answer/13695044)为准。更换域名或轮换入口密钥后需要重新关联。普通重启和换项目沿用原连接。

**日常不用手动去 Gemini 点名。** 这里输入 `@` 只是核对是否关联成功。以后在上游会话派单，gemux 会在对应的 Gemini 标签页选中应用。

### 4. 接入上游 Agent，划定项目范围

在 **接入 → 上游 Agent** 选择常用 Agent，预览将要写入的用户级配置，备份后应用。手动配置时，使用下列值。

| 字段 | 填写内容 |
| --- | --- |
| 服务器名称 | `gemux` |
| 传输方式 | Streamable HTTP |
| 服务器 URL | `http://127.0.0.1:8788/upstream/mcp` |
| 身份验证 | 给当前宿主单独签发的 Bearer 凭据，使用宿主的安全凭据引用。 |
| 会话和工作目录 | 由宿主适配器提供，模型无需在提示词中填写。 |

[Codex](https://developers.openai.com/codex/mcp/)、[Claude Code](https://code.claude.com/docs/en/mcp) 和 [Antigravity](https://antigravity.google/docs/mcp/) 使用对应版本的 MCP 接入方式。[Pi](https://docs.pi.dev/latest/extensions) 使用原生扩展。能列出工具后，还要在当前会话里检查实际调用者和工作目录。

打开 **设置 → 项目范围**，选择项目或父目录，排除不希望外发的项目。先给一个临时项目只读权限。以后符合既有授权和唯一可信模板的新项目可以自动纳入，项目脚本仍需单独获准。

### 5. 验证一次真正的往返

在临时 Git 工作树里创建 `probe.txt`，写入一段只有你知道的随机文字。回到上游 Agent，发出下面这条委派。不要把文件内容放进提示词。

> 请委派 Gemini 只读打开当前工作树的 probe.txt，逐字返回第一行。不要修改文件，也不要由上游代读。

使用 Pi 时可以用 `/gemux` 发起。核对 **概览 → 任务详情** 中的发起者、工作树、Gemini 读取记录和返回结果。只有原会话收到正确文字，且确有对应的工具读取记录，才算这条链路通过。

再在另一棵临时工作树放一份同名文件，写入不同内容，同时派出两单。两边都应只看见自己的文字。在 **接入 → 检查连接** 核对每次调用的来源和跨会话拒绝结果。确认无误后，再回到 **设置 → 项目范围** 开放自己的项目，按需配置写入目录和必跑检查。

<details>
<summary><strong>配置遇到问题，从哪一步查？</strong></summary>

| 现象 | 先检查 |
| --- | --- |
| 管理页打不开 | 确认服务运行在当前机器，8788 未被其他程序占用。远端机器的回环地址不会指向你的电脑。 |
| Gemini 无法访问服务器 | 检查公网域名、TLS、隧道和完整路径，确认目标为 8787。路径或密钥不匹配时会返回空白 404。 |
| Gemini 中找不到 `@gemux` | 核对专属配置档内登录的账号、应用开关和显示名，输入 `@` 后从列表选中应用。 |
| 上游能看见工具，任务却没开始 | 核对宿主凭据、真实调用目录、项目范围和委派开关。`NOT_CONNECTED` 表示没有执行者。 |
| 已经发出任务，没看到结果 | 按原委派号查进度。确认是否已落盘或已交付，避免重复提交。 |

Pi 的 `/gemux-resume` 取回原单，`/gemux-answer` 回答待澄清的问题，`/gemux-finish` 仅在明确交接后提交接手结果。

</details>

<details>
<summary><strong>从源码验证本机协议和自修</strong></summary>

使用 Git、Node.js 22.5.0 及以上版本和 pnpm 10.34.10。这组命令使用临时目录与模拟执行者，无需 Google 账号。

```sh
git clone https://github.com/tiezbro/gemux.git
cd gemux
pnpm install --frozen-lockfile
pnpm test test/gatekeeper-loop.test.ts
pnpm typecheck
pnpm test
pnpm build
pnpm smoke
```

[自修测试](./test/gatekeeper-loop.test.ts)把 `40` 故意改成错误的 `41`。测试报错后，原请求继续等待。拿旧指纹重试会被拒绝。执行者重读文件，修到 `42`，复验通过才交付。一条委派跑完两轮检查。

</details>

[持续集成](https://github.com/tiezbro/gemux/actions/workflows/ci.yml) · [GPL-3.0-only](./LICENSE) · [第三方声明](./NOTICE) · gemux 是独立开源项目，与 Google 无隶属关系。

<a name="install-prompt"></a>

## 一键安装配置提示词

把整段复制给能操作开发机的 Agent。默认只接入当前 Agent 和临时测试项目。你也可以在末尾补上常用 Agent、允许接入的项目目录、排除项和已有的公网域名。无需提供任何密钥。

```text
请在这台开发机安装并配置 gemux，完成第一份只读委派。
官方仓库 https://github.com/tiezbro/gemux

请直接执行你有权完成的步骤。沿用已有配置，遇到中断从上次完成处继续。
不要在聊天里索要或输出密码、令牌、完整 MCP 密钥地址或 Cookie。

1. 检查系统架构、Git、Ego Lite、已有 gemux、端口和用户级 Agent 配置。
   从官方仓库核对发行版本、安装方式与校验值。只安装来源可验证的发行包。
   已有兼容版本就复用。没有可信发行包时说明情况，不安装同名第三方包。

2. 预览改动，备份要改的配置，保留原有 MCP 和用户改动。以当前用户启动服务，
   把配置、浏览器专属配置档、凭据和状态放在工作树外。
   为管理端、宿主和工具入口分别生成或复用独立凭据，安全存储。
   打开 http://127.0.0.1:8788/，确认管理端口仅本机可访问。

3. 优先复用已获准的稳定 HTTPS 入口。只把 /mcp/<secret> 路由到
   本机 127.0.0.1:8787，保留原路径。绝不转发 8788 或调试端口。
   若缺域名、固定隧道或新增公网授权，先完成其他准备，再一次列出缺项。

4. 通过 gemux 打开专属 Ego Lite，在其中打开 https://gemini.google.com/apps。
   如需登录、关联 gemux 或批准权限，停在正确页面，告诉我怎么操作。
   由我本人从后台复制完整 HTTPS 地址并确认。完成后继续核对 @gemux。

5. 将当前上游 Agent 接到 http://127.0.0.1:8788/upstream/mcp，
   使用 Streamable HTTP、宿主独立凭据和适配器。默认手动委派、只读、不启用独立审计。
   仅纳入我明确批准的项目，不自动扩大目录范围或执行项目脚本。

6. 用两个仅授权本次测试的临时 Git 工作树生成内容不同的同名文件，分别委派 Gemini 读取。
   不把答案放入提示词。核对真实工具调用和结果归属，用内置检查验证跨会话拒绝。
   不得用模拟执行者或上游代读冒充 Gemini 成功。核验失败时保持真实项目关闭。

只清理本次创建的临时测试数据。最后列出安装版本、后台地址、Agent 接入、Gemini 关联、实测结果、
未完成项和回退方法。区分服务启动、工具发现和真实委派成功。
```
