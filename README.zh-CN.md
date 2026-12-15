<p align="center">
  <img src="./assets/readme/gemux.png" width="92" height="92" alt="gemux">
</p>

<h1 align="center">gemux</h1>

<p align="center"><strong>Gemini Multiplexer</strong></p>

<p align="center">
  <a href="https://github.com/tiezbro/gemux/releases/tag/v0.2.0"><img alt="gemux v0.2.0" src="https://img.shields.io/badge/gemux-v0.2.0-0969da?style=flat-square"></a>
  <a href="./LICENSE"><img alt="GPL-3.0-only" src="https://img.shields.io/badge/license-GPL--3.0--only-blue?style=flat-square"></a>
  <a href="./package.json"><img alt="Node.js 22.5.0 或更高" src="https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/blob/v0.2.0/src/mcp/contracts.ts"><img alt="MCP 2025-11-25" src="https://img.shields.io/badge/MCP-2025--11--25-6754bf?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/actions/workflows/ci.yml"><img alt="持续集成" src="https://github.com/tiezbro/gemux/actions/workflows/ci.yml/badge.svg?branch=main"></a>
</p>

<p align="center"><a href="./README.md">English</a> · <strong>简体中文</strong> · <a href="./CHANGELOG.md">更新日志</a>　｜　<a href="#how">核心亮点</a> · <a href="#architecture">架构图</a> · <a href="#sessions">会话唤醒</a> · <a href="#features">全能力列表</a> · <a href="#console">V3 后台</a> · <a href="#setup">部署指南</a> · <a href="#install-prompt">一键安装提示词</a></p>

我们做 gemux，就是想让 Gemini 网页版成为你常用 Agent 的**全能力开发子代理（Subagent）**。

**配一次 `@gemux`，以后谁委派，Gemini 就跟谁走。** 主控还在 `main`，修登录的子 Agent 已经切到了 `fix/login`。这时子 Agent 叫来 Gemini，刚改过、还没提交的那两个文件，Gemini 打开就能看见。

活交出去，你就可以切到另一个项目。Gemini 在后台改代码、补测试、跑验收。做完了，答案回到原会话。遇到确实做不了的事，原 Agent 从最后确认的那一步接着干。**已经做完的工作，谁都不用再做一遍。**

<sub>感谢 <a href="https://github.com/DicSeek/gemlatch">GemLatch</a> 团队。使用这个项目的经历给了我们最初的灵感。</sub>

<a name="how"></a>

## 核心亮点

| 能力 | 用起来有什么不同 |
| --- | --- |
| **Gemini 优先开发** | 从看代码、改文件到验收交付，Gemini 先做完自己能做的部分。只差一步真机验证，原 Agent 就只接那一步。 |
| **只用 Task** | 默认选择 Neon。可以明确指定其他模型，所选模型不可用时会在发送前停止。 |
| **一次配置，跨项目复用** | 一个 Google 账号、一个 Ego Lite 实例、一个 `@gemux`。启用宿主继承后，新工作树按需识别。业务测试仍由项目配置。 |
| **多 Agent 并发，独立上下文** | 各有各的 Gemini 对话。对同一棵工作树的写入依次进行，另一棵树上的任务照常跑。 |
| **权限继承** | Gemini 继承上游实际拥有且允许委派的权限。授权范围内的操作，无需每一步都来问你。 |
| **原会话按需唤醒** | 任务交出去就可以切换窗口。出结果、需要你回答或该接手时，消息只回到发起任务的会话。 |
| **验收不通过，原地自修** | Gemini 直接拿到具体的失败位置，最多自修 3 次。上游不用来回转发报错。 |
| **断点接力** | 先核对计划、文件版本和在途操作。确认可以安全接手后，原 Agent 从未完成的步骤继续。 |
| **长期会话绑定** | 归档时释放标签页，保留绑定。再次委派才恢复原对话，继续用上次的上下文。 |
| **原文直交，零额外推理** | 对支持直接显示的宿主，单份成果通过验收和安全检查后就能回到原会话，无需再调用模型复述。 |
| **浏览器静默运行** | Ego Lite 在后台工作，本机 Web 后台随用随开。管理页关着也能继续执行。 |

[**复制安装提示词给 Agent**](#install-prompt)　·　[手动接入 Gemini 网页版](#setup)　·　[本机 Web 后台](http://127.0.0.1:8788/)

## 原文直交，省去上游模型的重复推理

假设 Gemini 连改两轮，第三次验收才通过。前两次的报错都由 gemux 直接交回 Gemini。验收通过后，支持原文直交的宿主把结果直接显示在原会话里。

**这条直交通路无需上游模型再生成一遍答案。** 等到需要合并多份结果、判断冲突或接手剩余开发时，再把 Token 用在这些工作上。

[![协作原理图。Gemini 在同一棵工作树开发，独立完成时原文直交，需要接手时由发起者继续。](./assets/readme/delegation.zh-CN.svg)](./assets/readme/delegation.zh-CN.svg)

> 修好登录后的页面跳转，补个回归测试，最后在连着电脑的那台手机上试一下。

手机只有原 Agent 能操作。为了最后这一步，让它从头包办代码和测试，太可惜了。

Gemini 可以先查出跳转地址在哪儿丢了，补上能复现问题的用例，修好回调，再跑完项目检查。剩下的真机验证交回原 Agent。它打开的就是 Gemini 已经改过的工作树，不用收补丁、切分支，也不用重新跑一遍开发流程。

**正式交接只有一次，余下的开发由原调用者做到底。** 哪怕它本身就是一个子 Agent，任务也不会落到父会话或另一个恰好在线的 Agent 手里。需要独立复核时，仍可让 Gemini 只读审计。

[![OMP 接手前的任务详情，已完成四步中的三步，保留两份文件修改](./assets/readme/handoff.png)](./assets/readme/handoff.png)

*V3 控制台实拍，使用示例数据。原 OMP 会话只需接手手机验证。*

### 在 OMP 和 Hermes 中验证四种协作结果

我们在隔离的业务工作树中，通过 OMP 19.4.8 和 Hermes Agent 0.23.6 的交互终端委派给 Gemini 网页版。两个客户端分别跑过以下场景。丢回执和同伴冲突由实验主动触发。

| 场景 | 在原会话看到的结果 |
| --- | --- |
| Gemini 全部完成 | Gemini 修好代码、补测试并通过 14 项检查，原终端显示一次结果。 |
| 只交回剩余工作 | Gemini 改完两个文件，通过 14 项固定检查。原调用者只补 3 项专属检查，独立复跑 17 项全过。 |
| 首个文件落盘后回执丢失 | 撤销旧写权并确认在途操作结束后，原调用者核对现场，保留首个文件，只补第二个。 |
| 另一位同伴改了同一处 | 保留同伴修改，在原终端提示冲突并拒绝交付。 |

另一次 Hermes 委派中，同一个 Gemini 开发会话连续修复三次，第四轮 13 项检查全部通过。独立的只读会话复核同一版本，批准后交付。OMP 也完成了强制审计并通过 14 项检查。以上为分阶段实测，未覆盖每个可选模型或强制否决后再修复复审的全过程。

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

上游通过北向 MCP 交代任务。gemux 为每个执行阶段生成独立的随机 `turn_id`，通过 Ego Lite 只向目标聊天发送一次唤醒，确认投递后开放领取。Gemini 通过同一个自定义应用调用南向 MCP 工具，工具结果沿原请求返回。普通网页文字或 JSON 不会触发开发工具。

**请保护有效的 `turn_id` 和连接器地址。** gemux 根据票据找到当前工作树和权限，每次操作都检查范围与有效状态。持有有效票据和连接器地址的人能在该授权内操作。请勿转发唤醒消息。分支和工作树仍由上游管理。

<a name="sessions"></a>

## 你已经切到另一个项目了，谁来收结果？

比如你在 OMP 里委派了导出功能，转身去另一个窗口看 API。Gemini 碰到一个小问题，空结果的 CSV 要不要保留表头？

问题会回到派单的 OMP 会话。你答一句“保留”，Gemini 就沿用原计划继续。你不必去找它在哪个标签页，也不用重发整份需求。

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

Hermes 支持原生归档通知。OMP 19.4.8 请在原会话使用 `/gemux-archive` 和 `/gemux-unarchive`。退出终端或切换窗口不会触发归档。临时掉线或登录过期时保留绑定。原聊天无法访问时，请先核实账号和聊天状态，再决定是否显式重置。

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
| 持续会话 | 同一工作现场复用对话。归档释放页面，恢复后下次委派再唤醒。 |
| 模型 | 只用 Task 模式。可选 Neon、Auto、Carbon 或 Hydrogen。发送前核实所选模型。 |
| 偏好继承 | 每个字段按本次任务、会话、Agent、项目、全局的顺序查找，再校验组合。 |
| 文本附件 | 仅使用获准路径。上传前核对版本并脱敏，单批最多 8 份 UTF-8 文本、合计 8 MiB。 |
| 固定验收与自修 | 首次验收加最多 3 次自修，共 4 轮。可修的错误回到原对话。已通过验收只缺正文时，只补正文。 |
| 独立审计 | `off` 默认关闭，`advisory` 提供意见，`required` 要求明确批准。审计与开发分开，已交接的开发不会回派。 |
| 版本与恢复 | 写入前比对指纹，重复请求复用已确认结果。多文件修改失败时按记录逆序恢复，遇到新改动先保护现场。 |
| 后台浏览器 | 专属配置档保留登录。分别设置业务标签和并发上限，保护正在运行、等待确认或带草稿的页面。 |
| 配置与记录 | 静态参数只写入 `gemux.yaml`。SQLite 保存会话绑定、任务、快照和操作记录。配置变更可预览、备份和回退。 |

[工具参数定义](https://github.com/tiezbro/gemux/blob/v0.2.0/src/mcp/contracts.ts) · [配置示例](./gemux.example.yaml) · [安全边界](./SECURITY.md)

<a name="console"></a>

## V3 管理后台

打开 [本机控制台](http://127.0.0.1:8788/) 查看谁在工作、哪一单在等写入、哪些问题需要你回答。关掉管理页，已连接的浏览器宿主和正在执行的任务会继续运行。

[![V3 概览，查看任务状态、当前工作树、委派方和执行进度](./assets/readme/overview.png)](./assets/readme/overview.png)

*本页的后台截图均来自运行中的 v0.2.0，使用隔离的示例数据。点击图片可看原图。*

| 接入 · 核对上游、Ego Lite 和 Gemini | 概览 · 对照并发任务和等待时间 |
| :---: | :---: |
| [![接入页显示客户端与 Gemini 的连接状态](./assets/readme/connections.png)](./assets/readme/connections.png) | [![任务时间轴显示并发执行与排队](./assets/readme/timeline.png)](./assets/readme/timeline.png) |
| **模型与执行 · 选择 Task 模型** | **验收与审计 · 设置自修次数与独立复核** |
| [![模型与执行页的委派方式和模型优先级](./assets/readme/model.png)](./assets/readme/model.png) | [![验收与审计页的审计策略和自修上限](./assets/readme/checks.png)](./assets/readme/checks.png) |
| **浏览器与资源 · 调整标签与并发上限** | **任务详情 · 核对接手之前的进度** |
| [![浏览器资源设置和独立宿主的管理边界](./assets/readme/preferences.png)](./assets/readme/preferences.png) | [![一笔等待原调用者继续处理的委派](./assets/readme/handoff.png)](./assets/readme/handoff.png) |

**接入**中可以预览客户端改动，按需安装或恢复。在 OMP 或 Hermes 的接入管理里，将「Gemini Web 委派」从「手动」改为「自动」，预览后应用。此后适配器接收到的普通新文本任务可自动委派。命令、补答和接管沿用原流程。图片、部分 SDK 和绕过输入事件的子会话有各自的接入限制。

**设置**提供常用设置、项目范围、模型与执行、验收与审计、浏览器与资源、高级设置。预览会显示改动范围和重启要求。修改密码和用户服务自启动单独生效。重要通知显示在管理页面内。

**当前浏览器接入方式**支持一个活动的外置宿主。后台可以查看连接状态和槽位，调整业务标签及并发上限，重启 gemux 后生效。外置宿主最多提供 7 个业务标签，默认并发上限为 6。后台运行和浏览器驻留只控制内置驱动。外置宿主的配对、启动和换机仍需在相应电脑上操作。

<a name="setup"></a>

## 从安装到第一份委派

使用 Git 和 Node.js 22.5.0 或更高版本。命令行会按需启用 SQLite。外置浏览器宿主和 Hermes 需要能直接加载 `node:sqlite` 的运行环境，推荐 Node.js 24。已有安装请先备份私有配置、凭据和状态目录。升级前移除 Chat 模式、`thinking` 和 `allow_chat_fallback`，保留 `mode: task`。旧聊天记录仍可查看，原 Chat 绑定需要换成新的 Task 对话。

[![接入地址图。管理与上游在本机，Gemini 通过独立的 HTTPS 地址调用工具。](./assets/readme/connections.zh-CN.svg)](./assets/readme/connections.zh-CN.svg)

### 1. 安装并初始化

从可信的临时 Git 工作树根目录执行。以下命令会在工作树之外创建私有配置，最后一条以前台方式启动 gemux。

```sh
npm install --global @tiezbro/gemux@0.2.0
gemux --version
gemux --self-test
GEMUX_HOME="$HOME/.gemux-local"
gemux --init "$GEMUX_HOME" --project "$PWD"
gemux --config "$GEMUX_HOME/gemux.yaml" --env-file "$GEMUX_HOME/credentials.env" --state-dir "$GEMUX_HOME/state"
```

也可从 [GitHub Release](https://github.com/tiezbro/gemux/releases/tag/v0.2.0) 下载带运行依赖的便携包，核对 `SHA256SUMS` 后解压。参见[运行与升级指南](./examples/operations.md)。`--self-test` 在本地完成只读自检，不需要 Google 账号。

打开 [http://127.0.0.1:8788/](http://127.0.0.1:8788/)，以 `admin` 进入首次设置。按[首次登录说明](./examples/operations.md#first-sign-in-and-password-changes)在服务主机确认当前浏览器，或直接用本机私有初始登录码设密。初始密码只用于申请确认。以后可在设置页修改密码。局域网管理需要另配可信 HTTPS。

### 2. 配置 Gemini 的 HTTPS 工具入口

Gemini 从外部调用工具。准备自己控制的 HTTPS 域名和反向代理或固定隧道。初始化时可加 `--public-origin https://mcp.example.com`，也可以在私有配置中填写 `bridge.public_origin` 后重启。域名、证书和隧道要在服务主机或相应平台配置。

| 使用方 | 默认连接方式 |
| --- | --- |
| 本机管理页 | `http://127.0.0.1:8788/` |
| 上游适配器 | 本机认证连接，使用 `http://127.0.0.1:8788/upstream/mcp` |
| Gemini 自定义应用 | `https://mcp.example.com/mcp/<secret>`，保留路径转发至本机 8787 |
| 外置浏览器宿主 | 认证回环通道，默认 8791。跨机时需另建私有转发 |

只对外转发专用工具路径。不要把管理、上游、宿主桥或浏览器调试端口放进这条公开隧道。通过「接入 → HTTPS 入口」核对连通性。请在服务主机本机控制台复制真实地址，或使用受保护的凭据传递方式。完整地址含密钥，避免写入聊天、截图和仓库。

### 3. 关联 Gemini 和 Ego Lite

1. 安装 [Ego Lite](https://lite.ego.app/)，确认本机能运行 `ego-browser`。准备专属空间，由本人登录 [Gemini](https://gemini.google.com/app)。
2. 在 [Gemini 关联应用](https://gemini.google.com/apps) 中添加自定义应用，粘贴专用工具地址。核对域名及 `claim_turn`、`batch_read`、`submit_turn` 等工具，由本人确认授权。具体可用性以账号界面为准。
3. 在新对话输入 `@` 核实显示名。在 gemux「接入 → Gemini 自定义应用」保存完全一致的提及名，例如 `@gemux`。不同项目共用这个应用。
4. 按[外置宿主配对步骤](./examples/operations.md#browser-and-connector)选一张空白 Gemini 页面完成首次配对。常驻运行时使用同一专属空间名。在「接入 → Ego Lite」核对网页通道。无需额外浏览器插件。

### 4. 接入上游 Agent

`--init` 只生成初始配置，不会自动安装客户端扩展。使用 [OMP](./examples/omp/README.md) 或 [Hermes](./examples/hermes/README.md) 时，先按[登记示例](./examples/operations.md#register-omp-or-hermes)添加各自的配置和独立凭据，再到「接入」预览、应用并重载客户端。另见 [Pi 扩展](./examples/pi/README.md)和[其他本地适配器](./examples/stdio/README.md)。

OMP 和 Hermes 可以设置 `policy_source: host` 继承当前 Git 工作树的权限，省去逐目录登记。已登记项目保留原有策略。未登记工作树的默认检查只验证变更完整性。要运行项目测试，请在主机配置中定义可信的执行预设，再到「验收与审计」选择必跑项。

### 5. 验证一次真正的往返

在临时工作树里创建 `probe.txt`，写入只有你知道的随机文字。在对应的 OMP 或 Hermes 持久会话中发送下面的请求。

```text
/gemux --readonly 请读取当前工作树的 probe.txt，逐字返回第一行。
```

核对原终端显示的内容和实际 `claim_turn`、`batch_read`、`submit_turn` 记录。再用另一棵临时工作树的同名文件写入不同文字，分别派单。两份结果应各自回到原会话。入口在线、工具可见、宿主收件与原终端显示需要分别核实。

<details>
<summary><strong>配置遇到问题，从哪一步查？</strong></summary>

| 现象 | 先检查 |
| --- | --- |
| 管理页打不开 | 确认服务运行在当前机器，8788 未被其他程序占用。远端机器的回环地址不会指向你的电脑。 |
| Gemini 无法访问服务器 | 检查公网域名、TLS、隧道和完整路径，确认目标为 8787。路径或密钥不匹配时会返回空白 404。 |
| Gemini 中找不到 `@gemux` | 核对专属配置档内登录的账号、应用开关和显示名，输入 `@` 后从列表选中应用。 |
| 上游能看见工具，任务却没开始 | 核对宿主凭据、真实调用目录、项目范围和委派开关。`NOT_CONNECTED` 表示没有执行者。 |
| 已经发出任务，没看到结果 | 按原委派号查进度。确认是否已落盘或已交付，避免重复提交。 |

在原会话中使用 `/gemux-resume` 取回原单。补答与接手命令的参数请按对应客户端的接入说明填写。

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

[自修测试](https://github.com/tiezbro/gemux/blob/v0.2.0/test/gatekeeper-loop.test.ts)把 `40` 故意改成错误的 `41`。测试报错后，原请求继续等待。拿旧指纹重试会被拒绝。执行者重读文件，修到 `42`，复验通过才交付。一条委派跑完两轮检查。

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

4. 按发行包的运行指南，在专用 Ego Lite 空间打开 https://gemini.google.com/apps。
   登录、关联应用和批准权限由我本人完成。核对实际提及名，使用空白页配对独立宿主。
   若浏览器在另一台机器上，先核对私有通信通道。在接入页确认网页宿主在线。

5. 仅为获准的上游配置独立凭据及对应适配器。OMP 和 Hermes 需要单独登记。
   默认手动委派、只读、关闭独立审计。仅纳入已批准的临时项目，保持目录范围不变。
   预览并应用接入，重载客户端。没有适配器时报告缺项。

6. 用两个仅授权本次测试的临时 Git 工作树生成内容不同的同名文件，分别委派 Gemini 读取。
   不把答案放入提示词。核对原生工具调用、工作树、结果归属和原终端显示。
   不得用模拟执行者或上游代读冒充 Gemini 成功。核验失败时保持真实项目关闭。

只清理本次创建的临时测试数据。最后列出安装版本、后台地址、Agent 接入、Gemini 关联、实测结果、
未完成项和回退方法。区分服务启动、工具发现和真实委派成功。
```
