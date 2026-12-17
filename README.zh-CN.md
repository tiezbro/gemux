<p align="center">
  <img src="./assets/readme/gemux.png" width="92" height="92" alt="gemux">
</p>

<h1 align="center">gemux</h1>

<p align="center"><strong>Gemini Multiplexer</strong></p>

<p align="center">
  <a href="https://github.com/tiezbro/gemux/releases/tag/v0.3.4"><img alt="gemux v0.3.4" src="https://img.shields.io/badge/gemux-v0.3.4-0969da?style=flat-square"></a>
  <a href="./LICENSE"><img alt="GPL-3.0-only" src="https://img.shields.io/badge/license-GPL--3.0--only-blue?style=flat-square"></a>
  <a href="./package.json"><img alt="Node.js 22.5.0 或更高" src="https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/blob/v0.3.4/src/mcp/contracts.ts"><img alt="MCP 2025-11-25" src="https://img.shields.io/badge/MCP-2025--11--25-6754bf?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/actions/workflows/ci.yml"><img alt="持续集成" src="https://github.com/tiezbro/gemux/actions/workflows/ci.yml/badge.svg?branch=main"></a>
</p>

<p align="center"><a href="./README.md">English</a> · <strong>简体中文</strong> · <a href="./CHANGELOG.md">更新日志</a>　｜　<a href="#how">核心亮点</a> · <a href="#architecture">架构图</a> · <a href="#sessions">会话唤醒</a> · <a href="#features">全能力列表</a> · <a href="#console">管理后台</a> · <a href="#setup">部署指南</a> · <a href="#install-prompt">一键安装提示词</a></p>

我们做 gemux，就是想让 Gemini 网页版成为你常用 Agent 的**全能力开发子代理（Subagent）**。

**配一次 `@gemux`，以后谁委派，Gemini 就跟谁走。** 主控还在 `main`，修登录的子 Agent 已经切到了 `fix/login`。这时子 Agent 叫来 Gemini，刚改过、还没提交的那两个文件，Gemini 打开就能看见。

活交出去，你就可以切到另一个项目。Gemini 在后台改代码、补测试、跑验收。做完了，答案回到原会话。遇到确实做不了的事，原 Agent 从最后确认的那一步接着干。**已经做完的工作，谁都不用再做一遍。**

<sub>感谢 <a href="https://github.com/DicSeek/gemlatch">GemLatch</a> 团队。使用这个项目的经历给了我们最初的灵感。</sub>

**v0.3.4 · 把[安装 Prompt](#install-prompt) 交给 Agent，自动配置开发机与浏览器电脑。** Agent 检查环境、复用已有设置、配置适配器和获准的网络入口，最后交付后台链接与验证结果。首次远程安装先配对。需要登录时，你可以一次接管 Ego Lite，完成 Google 登录、应用关联和权限核对，交还后 Host 自动绑定并恢复。

新安装默认使用自动委派。支持的 Agent 会把普通新文本和授权范围内的任务内容交给 Gemini Web。升级保留已有委派行为。

例如，你在笔记本上远程使用 Linux 主机里的 OMP。把 gemux 装在 Linux 主机，把 gemux Host 装在笔记本，Gemini 就能继续用笔记本上的登录状态。代码、工具执行和原会话都留在开发机。

[**复制安装 Prompt 给 Agent**](#install-prompt)　·　[选择本机或远程配置](#setup)　·　[v0.3.4 发行包](https://github.com/tiezbro/gemux/releases/tag/v0.3.4)

[![连接页展示开发机、Tailscale 私网、浏览器设备、Gemini Web 和四张配置卡片](./assets/readme/connections.png)](./assets/readme/connections.png)

*远程配置示例。本文截图来自 v0.3.4 后台，使用隔离的演示数据，不能作为生产环境的验收记录。点击图片查看原图。*

<a name="how"></a>

## 核心亮点

| 能力 | 用起来有什么不同 |
| --- | --- |
| **自动化配置** | 把一份安装 Prompt 交给 Agent，它会检查两端环境、安装缺失组件、配置适配器和获准的网络映射，并在原会话交付后台链接与验证报告。你亲自完成登录、设备确认和应用授权。 |
| **双语后台** | 登录前即可选择简体中文或英文。浏览器会记住选择，退出后返回登录页。 |
| **同机直连，跨网自动发现** | 远程 Host 通过 Tailscale 发现开发机，确认设备后自动重连。只向公网开放 Gemini MCP，管理后台保留在私网。 |
| **换浏览器电脑，保留对话** | 新机激活后旧机失去领取资格。继续使用原 Google 账号和原应用，下一次委派前重新核对聊天。 |
| **Gemini 优先开发** | 从看代码、改文件到验收交付，Gemini 先做完自己能做的部分。只差一步真机验证，原 Agent 就只接那一步。 |
| **只用 Task** | 默认选择 Neon。可以明确指定其他模型，所选模型不可用时会在发送前停止。 |
| **一次配置，跨项目复用** | 一个 Google 账号、一个 Ego Lite 实例、一个 `@gemux`。启用宿主继承后，新工作树按需识别。业务测试仍由项目配置。 |
| **多 Agent 并发，独立上下文** | 各有各的 Gemini 对话。对同一棵工作树的写入依次进行，另一棵树上的任务照常跑。 |
| **权限继承** | Gemini 继承上游实际拥有且允许委派的权限。授权范围内的操作，无需每一步都来问你。 |
| **原会话按需唤醒** | 任务交出去就可以切换窗口。出结果、需要你回答或该接手时，消息只回到发起任务的会话。 |
| **验收不通过，原地自修** | Gemini 直接拿到具体的失败位置，最多自修 3 次。上游不用来回转发报错。 |
| **断点接力** | 先核对计划、文件版本和在途操作。确认可以安全接手后，原 Agent 从未完成的步骤继续。 |
| **长期会话绑定** | 归档时释放标签页，保留绑定。再次委派才恢复原对话，继续用上次的上下文。 |
| **原文直交** | 对支持直接显示的宿主，单份成果通过验收和安全检查后就能回到原会话，无需再调用模型复述。 |
| **浏览器静默运行** | Ego Lite 在后台工作，本机 Web 后台随用随开。管理页关着也能继续执行。 |

[**复制安装提示词给 Agent**](#install-prompt)　·　[手动接入 Gemini 网页版](#setup)　·　[本机 Web 后台](http://127.0.0.1:8788/)

## 把 agent 的推理交给 gemini web，尽可能0token 消耗

在已开启自动委派的 OMP 或 Hermes 本地交互会话中，可以直接输入「帮我定位登录跳转失败的原因」。适配器在上游模型推理前接收符合条件的输入。Gemini Web 负责分析和执行，支持原文直交的客户端可以直接展示结果。

这里的目标是尽量减少**上游模型**的 Token 消耗。Gemini Web 仍会运行推理。遇到需要上游判断、接管或汇总的任务，上游模型仍可能产生用量。

**一次只读实测 · Hydrogen，39 秒。** 在 OMP 的交互会话直接输入普通文本，让 Gemini Web 读取隔离工作树中的 `probe-h.txt`。随机首行没有写进提示词。原会话收到正确结果，终端只显示一次。该轮 OMP 请求观察器记录到 **0 次上游模型请求**。这只说明该次自动委派的观测结果，未核对供应商账单，Gemini Web 仍有推理用量。

**模型可用性会影响结果。** 同一测试账号的会员资格已失效，使用默认模型 Neon 时 Gemini 显示升级提示，随后 OMP 接手并消耗了上游 Token。请按账号实际可用模型显式选择，不能由这个案例推断其他账号的限制。

假设 Gemini 连改两轮，第三次验收才通过。前两次的报错都由 gemux 直接交回 Gemini。验收通过后，支持原文直交的宿主把结果直接显示在原会话里。

**这条直交通路无需上游模型再生成一遍答案。** 等到需要合并多份结果、判断冲突或接手剩余开发时，再把 Token 用在这些工作上。

[![协作原理图。Gemini 在同一棵工作树开发，独立完成时原文直交，需要接手时由发起者继续。](./assets/readme/delegation.zh-CN.svg)](./assets/readme/delegation.zh-CN.svg)

> 修好登录后的页面跳转，补个回归测试，最后在连着电脑的那台手机上试一下。

手机只有原 Agent 能操作。为了最后这一步，让它从头包办代码和测试，太可惜了。

Gemini 可以先查出跳转地址在哪儿丢了，补上能复现问题的用例，修好回调，再跑完项目检查。剩下的真机验证交回原 Agent。它打开的就是 Gemini 已经改过的工作树，不用收补丁、切分支，也不用重新跑一遍开发流程。

**正式交接只有一次，余下的开发由原调用者做到底。** 哪怕它本身就是一个子 Agent，任务也不会落到父会话或另一个恰好在线的 Agent 手里。需要独立复核时，仍可让 Gemini 只读审计。

[![OMP 接手前的任务详情，已完成四步中的三步，保留两份文件修改](./assets/readme/handoff.png)](./assets/readme/handoff.png)

*原 OMP 会话只需接手手机验证。*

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

图里的 A 和 B 都在改登录模块。A 排查回调地址，B 研究错误文案。如果整个项目只开一条聊天，两边的讨论很快就混在了一起。每次委派都新开一条，A 明天再来补测试，又得把今天的事解释一遍。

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

问题会回到发起委派的 OMP 会话。你答一句“保留”，Gemini 就沿用原计划继续。你不必去找它在哪个标签页，也不用重发整份需求。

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
| 委派开关 | 关闭（`off`）停止接收新委派，手动委派（`manual`）由用户指定，自动委派（`auto`）按客户端能力触发。 |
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

[工具参数定义](https://github.com/tiezbro/gemux/blob/v0.3.4/src/mcp/contracts.ts) · [配置示例](./gemux.example.yaml) · [安全边界](./SECURITY.md)

<a name="console"></a>

## 管理后台

打开[本机后台](http://127.0.0.1:8788/)，或使用开发机的私有 Serve 地址。登录页和「设置 → 常用设置 → 本机偏好 → 界面语言」都可以切换简体中文和英文。当前浏览器会记住选择，退出后直接返回登录页。

[![登录 gemux 并选择界面语言](./assets/readme/login.png)](./assets/readme/login.png)

「概览」按原会话显示任务、分支和进度。点击任务可以检查已完成步骤、文件修改及待接手事项。关闭管理页后，gemux 和 Host 仍可继续工作。

[![概览中的并发任务、工作树分支及原会话交付状态](./assets/readme/overview.png)](./assets/readme/overview.png)

顶部「委派」开关即时控制是否接收新委派。暂停后，在途任务继续执行，各 Agent 保留原有委派方式。标志旁单独显示服务运行状态。

在「设置 → 常用设置」直接选择 **Neon、Auto、Carbon 或 Hydrogen**，新发起且继承全局偏好的任务立即使用所选模型。任务、会话、Agent 或项目中明确指定的模型仍然优先。独立审计在「验收与审计」中设置，修改密码在「高级设置」中。

只有存在待应用的修改时，主导航下方才会显示「应用配置」。点击后先核对差异，再应用或放弃修改。切换委派开关和开发模型不会顺带应用其他修改。

外置 Host 最多提供 7 个业务标签，默认并发上限为 6。标签与并发上限在重启 gemux 后生效。浏览器驻留和后台运行开关仅控制内置驱动。

| 时间轴 · 并行任务与等待时间 | 浏览器与资源 · 标签与并发上限 |
| :---: | :---: |
| [![时间轴 · 并行任务与等待时间](./assets/readme/timeline.png)](./assets/readme/timeline.png) | [![浏览器与资源 · 标签与并发上限](./assets/readme/preferences.png)](./assets/readme/preferences.png) |

<details>
<summary>选择 Task 模型，设置自修次数和独立复核</summary>

| 常用设置 · 已选 Hydrogen，暂停新委派 | 验收与审计 · 自修和独立复核 |
| :---: | :---: |
| [![常用设置 · 已选 Hydrogen，暂停新委派](./assets/readme/model.png)](./assets/readme/model.png) | [![验收与审计 · 自修和独立复核](./assets/readme/checks.png)](./assets/readme/checks.png) |

</details>

<a name="setup"></a>

## 从安装到第一次委派

**最快的方式**是把[安装 Prompt](#install-prompt) 交给能操作开发机的 Agent。已经打开后台时，点击「连接 → 安装 Prompt」，选择「全自动」并复制。也可选「本机一体」「开发端」或「浏览器端」。「全自动」描述安装范围，「自动委派」决定日常输入如何处理。

安装 Agent 先展示执行计划，后台可访问后打开「连接」页。四个图标在安装和日常使用时都可查看。灰色表示未配置或离线，橙色表示部分就绪或待核实，绿色表示该组必要条件已满足。点击图标查看原因。只需核实一个目标 Agent 的接入。要逐步配置，请打开「Agent → 手动配置」。

「检查连接」与四个图标共用检查结果，支持「仅看异常」。可见页面中的只读诊断随约 8 秒一次的状态轮询刷新，编辑表单与已打开的部署报告保留当前内容。故障时可复制对应模块的修复 Prompt。

[![浏览器设备只读诊断，按 Host、浏览器与账号分组显示状态](./assets/readme/diagnostics.png)](./assets/readme/diagnostics.png)

| 使用场景 | 开发机 | 浏览器电脑 |
| --- | --- | --- |
| 本机一体 | Agent、gemux、gemux Host、Ego Lite 在同一台电脑，本机直连 | 无需另一台电脑 |
| 远程开发 | Agent、工作树、gemux 和 Tailscale | Ego Lite、gemux Host 和 Tailscale |

远程开发时，如果 Agent 无权操作另一端，把[浏览器端接续 Prompt](#browser-prompt) 交给那台电脑的 Agent。安装 Host 不依赖提前打开远端后台。

[![配置向导按安装范围生成可以复制给 Agent 的 Prompt](./assets/readme/wizard.png)](./assets/readme/wizard.png)

### 1. 在开发机安装 gemux

准备 Git、Node.js 22.5.0 或更高版本和一个可信的临时 Git 工作树。推荐使用 Node.js 24，尤其是使用 Hermes 或直接运行 Host 源码时。独立 Host 包自带 Node。

```sh
npm install --global @tiezbro/gemux@0.3.4
gemux --version
gemux --self-test
gemux --network-plan
```

本机自检使用模拟执行者。最后一条命令只读取 Tailscale 状态并给出入口建议。也可从 [GitHub Release](https://github.com/tiezbro/gemux/releases/tag/v0.3.4) 下载含运行依赖的便携包，解压前核对 `SHA256SUMS`。已有安装请先备份配置、凭据和状态目录，按[升级指南](./examples/operations.md#user-service)保留密码和配对。

### 2. 规划网络，再启动服务

如果已有可用的公网 HTTPS 入口，继续用它。没有时，可在开发机用 [Tailscale](https://tailscale.com/download) Funnel。远程开发还需两台设备登录同一个 Tailscale 账号，处于同一私网并能互通。安装或登录后重新运行 `gemux --network-plan`。

| 用途 | 本机 | 远程 |
| --- | --- | --- |
| Agent MCP | 开发机回环 8788 | 仍在开发机回环 |
| 管理后台 | http://127.0.0.1:8788/ | 开发机的私有 Serve 8443 |
| Host 通信 | 回环 8791 | 私有 Serve 8443 到网关 8792 |
| Gemini MCP | 复用 HTTPS 或 Funnel 443 | 同样只公开工具入口，默认转到 8787 |

**只向公网开放 Gemini MCP。** 在[开发端配置指南](./examples/operations.md#development-machine)中，`--public-origin` 填稳定的 HTTPS 来源，远程另加 `--private-origin`，填计划中的 `privateOrigin`。两个值都不含路径。运行服务后再按授权配置 `private`、`public` 或 `both`。

[![在 Tailscale 详情中分别核对开发机、私有后台 Serve、浏览器电脑和工具入口 Funnel](./assets/readme/network.png)](./assets/readme/network.png)

<details>
<summary>手动配置示例 · 在临时工作树启动 gemux</summary>

在开发机进入可信的临时 Git 工作树。下面以已安装 OMP、允许继承宿主权限的本机配置为例。先将 `PUBLIC_ORIGIN` 设为上面选定的公网 HTTPS 来源。远程开发要在预览和应用时都追加 `--private-origin "$PRIVATE_ORIGIN"`。Hermes 用户将 `omp` 换成 `hermes`。

```sh
GEMUX_HOME="$HOME/.gemux-local"
gemux --setup "$GEMUX_HOME" --project "$PWD" --agent omp --public-origin "$PUBLIC_ORIGIN"
```

核对预览，原命令末尾追加 `--apply REVISION`，用刚返回的 `revision` 替换占位符。应用后重载客户端，再在同一终端启动 gemux。

```sh
gemux --config "$GEMUX_HOME/gemux.yaml" --env-file "$GEMUX_HOME/credentials.env" \
  --state-dir "$GEMUX_HOME/state"
```

保持前台运行。若需要网络映射，在另一个终端按[网络配置示例](./examples/operations.md#development-machine)操作。只需生成配置时可使用 [`--init`](./examples/operations.md#first-run)。

如果先执行了 `--setup`，随后改用[用户服务](./examples/operations.md#user-service)，服务安装后请按原参数重新预览 `--setup`。当 `adapter` 为 `migrate`，核对并备份后仅用这次新返回的 `revision` 执行 `--apply REVISION`，再次预览确认 `adapter` 为 `reuse`，然后重载客户端。

</details>

### 3. 首登改密，连接 Agent

打开开发机的[本机后台](http://127.0.0.1:8788/)或使用私有 `privateOrigin`。新安装以 `admin` 和 `888888` 申请首次设置。核对当前浏览器的设备码，在开发机执行页面给出的 `gemux --approve-setup` 命令。**设置新密码后才能管理服务。** 已有用户沿用原密码。详见[首次登录](./examples/operations.md#first-sign-in-and-password-changes)。

点击「连接 → Agent → **嗅探**」，只读检查 Codex、Claude Code、Pi、Antigravity、OMP 和 Hermes。程序已发现、服务端已登记、客户端已配置分别核对。预览缺少的配置，应用后重载客户端。使用每行的「关闭 / 手动 / 自动」单独调整该 Agent，点击齿轮管理高级选项。 「本机通信」核对登记和适配器安装，「原会话收件」查看近期交付记录。

「设置 → 常用设置」中的**全局委派方式**默认只影响新接入的 Agent。已有 Agent 即使与旧默认值相同也保持原样。要统一调整，先勾选「应用到全部」，再点选模式（可再次点选当前模式），核对预览后应用。仅勾选不会改变任何配置。临时暂停新委派请用顶部「委派」开关。

[![常用设置 · 勾选「应用到全部」并修改模式后，主导航下方显示「应用配置」](./assets/readme/delegation-default.png)](./assets/readme/delegation-default.png)

OMP 和 Hermes 本地交互会话可自动处理普通新文本。命令、补答和接管按原流程处理。其他客户端的自动模式受适配器能力限制。

OMP 和 Hermes 可以设置 `policy_source: host` 继承当前 Git 工作树的权限，省去逐目录登记。已登记项目保留原有策略。工作树由调用方提供，后台无需另选项目。未登记工作树的默认检查只验证变更完整性。要运行项目测试，请在主机配置中定义可信的执行预设，再到「验收与审计」选择必跑项。

[已有配置如何补登记](./examples/operations.md#register-omp-or-hermes) · [OMP](./examples/omp/README.md) · [Hermes](./examples/hermes/README.md) · [Pi](./examples/pi/README.md) · [stdio](./examples/stdio/README.md)

### 4. 在浏览器电脑安装 Host

安装 [Ego Lite](https://lite.ego.app/)，完成首次引导并核实 `ego-browser` 可用。从 [v0.3.4 下载页](https://github.com/tiezbro/gemux/releases/tag/v0.3.4) 选择浏览器电脑对应的 `gemux-host-0.3.4-系统-架构.tar.gz`。macOS 选 `darwin`，Linux 选 `linux`，再按处理器选 `arm64` 或 `x64`。核对 `SHA256SUMS`，解压到长期保留的目录，进入该目录。

**本机直连**使用开发机已有的本机密钥。

```sh
bin/gemux-host --setup --space-name gemux \
  --key "$HOME/.gemux-local/state/bridge-key" --install-service
```

**远程开发**在浏览器电脑上使用独立的设备文件，首次用新文件名，后续沿用。

```sh
mkdir -p -m 700 "$HOME/.gemux-host"
bin/gemux-host --setup --space-name gemux \
  --key "$HOME/.gemux-host/device" --remote auto --install-service
```

**首次远程安装**。开发机与 Host 都支持延后账号绑定时，先配对并启动常驻 Host。远程发现限同一用户的在线、未打标签且能互通的设备。多个目标用 `--discover` 查看并选择。保持配对命令运行，五分钟内到「连接 → Ego Lite → gemux Host」核对请求号和设备指纹，在倒计时结束前点击「配对」并确认，再检查心跳。请求过期后不能批准，先核实设备状态，尚未配对时重新发起。Host 在线只表示设备通信正常。

已有 Google 登录时，Host 可自动核验。需要登录时，请在 Ego Lite 接管专用空间，亲自登录并继续第 5 步，核对权限后再交还一次。交还后常驻 Host 自动绑定账号并恢复，无需重跑安装命令。本机安装、旧服务端和已绑定账号换机可能要求先核验账号。此时以命令提示为准，仅在初始化命令已退出并提示时，处理登录并交还后复跑原命令。换机请使用原账号。

[![远程 Host 发来配对请求，管理员核对设备指纹后点击配对](./assets/readme/pair.png)](./assets/readme/pair.png)

「Ego Lite」卡片中，点击「gemux Host」管理配对，「浏览器」核对空间、控制权和资源，「Google 账号」查看账号核验结果。

**避免标签休眠。** 安装 Prompt 会让 Agent 检查 Host 使用的 Ego Lite 配置档。若有 Auto Tab Discard 等休眠插件，仅把 `gemini.google.com` 加入永久不休眠名单，保存后重新打开核实。已有规则不重复添加，未安装则跳过，其他站点和全局节能设置保持不变。手动安装时请在插件里完成这一步。

<details>
<summary>Host 离线、换机或切回本机</summary>

在安装目录执行 `bin/gemux-host-service status`。断网先恢复私网，保留原配对。一次只启用一台 Host。换机先核实在途任务，在新设备使用原 Google 账号申请配对。新设备保存凭据并激活后旧设备失效。切回本机使用后台生成的新凭据。交还控制权后 Host 会尝试补齐缺失的空白 Gemini 首页，保留已有聊天和草稿。只换管理终端，直接打开开发机后台即可。点击当前运行位置不会切换设备。选择远程时先看部署引导，实际激活后再核对位置。切回本机须确认远程设备将失去领取资格。详见[设备与升级指南](./examples/operations.md#browser-computer)。

</details>

### 5. 关联 Gemini 自定义应用并核对权限

已有可用的关联就继续用。首次关联时，在运行 Ego Lite 的电脑上关闭剪贴板历史和同步，打开私有后台并登录。在「连接 → Gemini MCP → HTTPS 入口」核对完整公开域名和端口。工具路径含密钥，不能公开。

「HTTPS 入口」「自定义应用」第 2 步和「手动配置」里的「复制 MCP 链接」都由当前管理浏览器写入本机剪贴板，无需 Host 在线或额外的设备审批。若按钮不可用，请先核对入口配置和浏览器剪贴板权限。复制成功后再粘贴。

| 第 2 步 · 复制 MCP 链接 | 当前浏览器 · 模拟复制成功回执 |
| :---: | :---: |
| [![自定义应用关联指引](./assets/readme/connector.png)](./assets/readme/connector.png) | [![管理浏览器模拟复制回执](./assets/readme/approve.png)](./assets/readme/approve.png) |

在 Ego Lite 的专用空间中，若尚未接管则接管一次，打开 [Gemini 关联应用](https://gemini.google.com/apps)，添加自定义应用，粘贴工具地址，核对域名和工具后亲自授权，随后清空剪贴板。完整地址含密钥，请勿发给 Agent。在新聊天输入 `@`，将实际提及名（如 `@gemux`）保存到「连接 → Gemini MCP → 自定义应用」。不同项目可共用这个应用。可用性以账号界面为准。gemux 提供 MCP 图标信息，Gemini 是否显示图标由客户端决定。

**单独核对操作权限**

在 Gemini 打开「关联应用 → Gemux → 可执行的操作 → 写入/删除」，核实域名和各项工具（当前 9 项，以实际列表为准）。你可以保留逐次确认。若信任该应用并希望减少提示，可亲自选择「始终允许」。此选择可能涵盖编辑和执行命令，gemux 仍逐次校验工作树及任务授权。权限偏好由你管理，安装 Agent 不得代为修改。完成后在 Ego Lite 点击「交还给 Agent」。

常驻 Host 在接管期间保持心跳，暂停领取网页任务。交还后先绑定或核验账号，再恢复调度。匿名 `tools/list` 只证明已响应工具发现。工具发现、应用关联和单次调用均不能证明 Google 权限偏好。安装 Agent 在报告中另列本次会话中本人确认的选择，已确认不重复询问，无证据标为「未核实」。

### 6. 让原会话收到正确答案

「检查连接」检查各段是否就绪。「测试委派」生成一份只读 Prompt，复制给原 Agent 执行。单击按钮不会发起任务。也可以手动验证。

上次 HTTPS 检查结果过期后，生成部署报告时会按需复查。单次超时表示暂时无法确认连通性。先点「检查连接」重新核实，避免误改网络配置。

「云端工具」和 Gemini MCP 卡片共用检查结果。HTTPS 连通后仍需核实原生领取。点击拓扑下方的回路查看最近一次只读网页委派的七项证据。发起、网页接收、原生领取、文件读取、提交、原会话收件和终端展示分别记录。缺少证据的步骤显示「未核实」。原会话确认收件后，终端展示可单独核验。历史记录见「Agent → 原会话收件」。

[![单次只读委派的验证回路。收件已确认，读取和展示仍需单独核实](./assets/readme/verification.png)](./assets/readme/verification.png)

**自动委派验证**。在仅授权只读的隔离工作树中准备一份随机内容的 `probe.txt`。用已开启自动委派的 OMP 或 Hermes 本地持久会话，直接提交以下普通文本。

```text
请仅读取当前工作树的 probe.txt，逐字返回第一行，不修改任何文件。
```

**手动委派验证**。若当前使用手动模式，可发送 `/gemux --readonly 请读取当前工作树的 probe.txt，逐字返回第一行。`。手动测试只能证明手动路径。

核对触发方式、原生领取、读取、提交和原会话收件。终端展示为可选核验项。再用另一棵临时工作树的同名文件写入不同文字，分别委派。每个终端都应只收到对应结果一次。上游推理调用和 Token 用量需要单独取证，取不到就标为「未核实」。

**安装交付**。安装 Agent 应在原会话贴出[部署报告](./examples/operations.md#deployment-report)，包括可点击的后台链接、访问条件、各 Agent 的委派方式、验证结果和待办事项。远程用户先连接对应 Tailscale 私网，打开开发机的私有 Serve 链接。也可以在「连接」页点击「查看报告」。图中地址仅供示例。

[![部署报告分别记录 HTTPS 可达、历史原生领取及原会话收件](./assets/readme/report.png)](./assets/readme/report.png)

<details>
<summary><strong>配置遇到问题，从哪一步查？</strong></summary>

| 现象 | 先检查 |
| --- | --- |
| 管理页打不开 | 确认服务运行在当前机器，8788 未被其他程序占用。远端机器的回环地址不会指向你的电脑。 |
| Gemini 无法访问服务器 | 检查公网域名、TLS、隧道和完整路径，确认目标为 8787。路径或密钥不匹配时会返回空白 404。 |
| Gemini 中找不到 `@gemux` | 核对专属配置档内登录的账号、应用开关和显示名，输入 `@` 后从列表选中应用。 |
| 上游能看见工具，任务却没开始 | 核对宿主凭据、真实调用目录、项目权限和委派开关。`NOT_CONNECTED` 表示没有执行者。 |
| 已经发出任务，没看到结果 | 按原委派号查进度。确认是否已落盘或已交付，避免重复提交。 |

在 Pi 原会话中使用 `/gemux-resume` 取回原单。补答与接手命令的参数请按对应客户端的接入说明填写。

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

[自修测试](https://github.com/tiezbro/gemux/blob/v0.3.4/test/gatekeeper-loop.test.ts)把 `40` 故意改成错误的 `41`。测试报错后，原请求继续等待。拿旧指纹重试会被拒绝。执行者重读文件，修到 `42`，复验通过才交付。一条委派跑完两轮检查。

</details>

[持续集成](https://github.com/tiezbro/gemux/actions/workflows/ci.yml) · [GPL-3.0-only](./LICENSE) · [第三方声明](./NOTICE) · gemux 是独立开源项目，与 Google 无隶属关系。

<a name="install-prompt"></a>

## 一键安装配置提示词

把整段复制给能操作开发机的 Agent。请指定获准的客户端和临时测试项目。若已授权宿主权限继承，可对 OMP 或 Hermes 使用自动配置。无需提供任何密钥。

```text
请判断我使用本机还是远程 Ego Lite，在开发机安装并配置 gemux v0.3.4，完成第一份只读委派。
官方仓库 https://github.com/tiezbro/gemux

先展示并持续更新执行计划，使用原生计划或 Markdown 清单。依次核对环境、安装、网络、
首登、Agent、Host、配对、关联、普通文本委派和部署报告。完成验证再勾选，遇到授权标记等待。
新安装默认自动委派，先说明符合条件的普通输入及授权任务内容会交给 Gemini Web。
升级保留已有委派配置，尊重用户指定的模式及授权范围。
请直接执行你有权完成的步骤。沿用已有配置，遇到中断从上次完成处继续。
不要在聊天里索要或输出密码、令牌、完整 MCP 密钥地址或 Cookie。

1. 检查系统架构、Git、Ego Lite、已有 gemux、端口和用户级 Agent 配置。
   从官方仓库核对发行版本、安装方式与校验值。只安装来源可验证的发行包。
   已有兼容版本就复用。没有可信发行包时说明情况，不安装同名第三方包。

2. 检查两端操作权限和 --help。无法操作另一端或版本不支持时，先完成本端准备，
   提供接续 Prompt。检查 Tailscale，必要时从官方安装并引导我登录。先运行
   gemux --network-plan，已有配置加 --config FILE --env-file FILE。保留既有 HTTPS 入口。

3. 自动识别获准工作树 ROOT 和树外私有目录 DIR。对授权宿主继承的 OMP 预览
   gemux --setup DIR --project ROOT --agent omp，Hermes 换为 --agent hermes。
   附 --public-origin HTTPS_ORIGIN，远程另加 --private-origin PRIVATE_ORIGIN。
   核实范围并备份，按原参数追加 --apply REVISION 应用。遇冲突不覆盖。
   其他客户端按指南登记。按需启用 Hermes 插件。测试只用隔离只读委派。

4. 复用或启动 gemux。若先执行 --setup 再安装用户服务，
   服务安装后用原参数重新预览 --setup。遇到 adapter=migrate，核对并备份后用新 revision
   应用，再预览确认 adapter=reuse，然后重载客户端。
   仅执行明确获准的网络变更。按需运行
   gemux --network-apply private --config FILE --state-dir DIR/state --env-file FILE。
   private 用于私有 Serve。只需 Funnel 时用 public，两者均需要且获准时用 both。
   核实映射，仅公开 Gemini MCP。可访问后在我的电脑上打开后台，引导我在登录页选择语言并完成首次登录和改密。
   用实际管理地址加 /?page=connect&setup=1&focus=agent，随后将 focus 切换到
   network、host、browser、gemini、verify。无法操作浏览器时给出可点击链接。

5. 检测并按需安装 Ego Lite 和匹配浏览器电脑系统与架构的独立 Host，核实 ego-browser。
   检查 Host 所用的 Ego Lite 配置档。发现 Auto Tab Discard 等标签页休眠插件时，
   仅将 gemini.google.com 自动加入永久不休眠名单，保留其他规则和全局节能设置。
   已有则不重复添加，未安装则跳过。保存后重新打开设置核实，无法核实时报告并继续。
   首登完成后，从 Host 安装目录执行
   bin/gemux-host --setup --space-name NAME --key FILE --remote auto --install-service。
   远程沿用浏览器电脑的私有设备文件，新设备用新文件。本机去掉 --remote auto，
   首次用 DIR/state/bridge-key。首次远程安装支持延后绑定时，先核对设备指纹、确认配对和心跳，
   再由我按需接管空间完成 Google 登录。已有登录就复用。本机、旧服务端或换机可能要求先验证账号，
   仅在初始化命令退出并提示时，处理登录并交还后复跑原命令。保留已有绑定及关联。
   如需新关联，先关闭剪贴板同步和历史，
   引导我在运行 Ego Lite 的电脑上打开已登录的私有后台，在「连接 → Gemini MCP →
   自定义应用」第 2 步点击「复制 MCP 链接」。由当前管理浏览器直接复制。
   等待复制成功。由我在专用空间的官方页面粘贴并授权，
   清空剪贴板。不要读取剪贴板。
   单独核对操作权限。本次会话中我已确认的选择不要重复询问。若未确认，请我在 Gemini
   「关联应用 → Gemux → 可执行的操作 → 写入/删除」核实域名与工具（当前 9 项，以实际为准）。
   我可以保留逐次确认，或对可信工具选择「始终允许」。不得代我操作或强制更改。
   报告中按本次会话单列我的确认，没有证据填未核实，不能从工具发现或调用成功推断。
   完成后由我在 Ego Lite 中交还一次，核实账号绑定、心跳和网页调度恢复。

6. 核实客户端加载与委派方式。若顶部「委派」开关已暂停，先征得我的同意再恢复。
   检查账号可用的 Task 模型，遇会员限制时先报告，由我选择可用模型。
   在隔离工作树生成随机 probe.txt，随后仅授予委派任务只读权限。
   先将后台定位到 /?page=overview&setup=1&focus=task，再在原会话直接输入
   “请仅读取 probe.txt 并逐字返回首行”。自动委派不加命令前缀。不可透露答案或由上游代读。
   核对触发方式、原生调用、文件比对和原会话收件。终端展示为可选项，可观测时核对是否仅展示一次，否则标为未核实。
   若只支持或只获准手动委派，用 /gemux --readonly 测试，标明自动委派未验证。
   只清理本次创建的临时数据。

7. 完成、失败或中断都在原会话主动输出部署报告。HTTPS 超时标记待核实，
   不因单次超时修改网络配置。能运行时在开发机执行
   gemux --report --config FILE --env-file FILE --state-dir DIR/state。
   打开 /?page=connect&focus=report，给出可点击的常规后台链接及访问条件。
   远程优先提供开发机 Tailscale 私有 Serve 地址，避免给远程用户本机回环地址。
   列出版本、管理员及首登说明、委派方式、实测结果、使用方法、阻塞原因和下一步。
   无法读取报告时按已有证据交付，未知项及缺少证据的上游 Token 用量均写“未核实”。
```

<a name="browser-prompt"></a>

**浏览器端接续 Prompt**（仅在开发端 Agent 无法操作另一台电脑时使用）

```text
请按 https://github.com/tiezbro/gemux 的 examples/operations.md 核对设备与正式版本，
仅配置这台浏览器电脑。先列出执行计划并逐步更新。有权限时同步打开并定位私有后台。复用 Tailscale、Ego Lite 和已有配对，缺项先备份再补齐。
核实 ego-browser 和独立 Host 的 --help。检测专用配置档中的 Auto Tab Discard 等休眠插件，
有则只将 gemini.google.com 加入永久不休眠名单并回读核实，已有则保留，无插件则跳过。
保留其他规则和节能设置。选择专用空间名和本机私有凭据文件，按授权执行
bin/gemux-host --setup --space-name NAME --key FILE --remote auto --install-service。
完整包可用 node scripts/ego-host.mjs 代替 bin/gemux-host。多目标时由我选择。
支持延后账号绑定的全新远程安装，先核对指纹、确认配对和心跳，再由我在专用空间按需登录 Google。
旧服务端或换机可能要求先验证原账号，若初始化命令已退出并提示，处理登录并交还后复跑原命令。
如需关联，先关闭剪贴板同步和历史。在本机打开已登录的私有后台，
引导我在自定义应用第 2 步点击「复制 MCP 链接」。
等待复制成功后，由我在专用空间的官方页面粘贴并清空剪贴板，不要读取剪贴板。
单独核对操作权限。本次会话中我已确认的选择不要重复询问。若未确认，请我在 Gemini
「关联应用 → Gemux → 可执行的操作 → 写入/删除」核实域名与工具（当前 9 项，以实际为准）。
我可以保留逐次确认，或对可信工具选择「始终允许」。不得代我操作或强制更改。
报告中按本次会话单列我的确认，没有证据填未核实，不能从工具发现或调用成功推断。
完成后由我在 Ego Lite 中交还一次，核实账号绑定、心跳和网页调度恢复。
不要在这台电脑启用 Funnel 或运行第二个 gemux 服务端。不要输出密钥或完整 MCP 地址。
交付本端部署报告，列出可访问的私有后台链接、实际连接及待办项，由开发机原会话完成隔离只读委派验证。
```
