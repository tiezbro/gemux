# gemux releases

## v0.3.4 · 2026-12-17

### 中文

- 顶部「委派」开关可随时暂停或恢复新委派。在途任务继续运行，各 Agent 保留原有委派方式。标志旁显示运行状态，版本号移至页脚。
- 在「常用设置」直接选择 Neon、Auto、Carbon 或 Hydrogen。全局模型选择立即保存，供继承该偏好的新任务使用。只有存在待应用的修改时，主导航下方才显示「应用配置」。
- 工作树跟随上游 Agent，已有项目权限仍然有效。各 Agent 的委派方式统一在「连接」中管理，独立审计在「验收与审计」中设置，修改密码移至「高级设置」。
- 部署报告按需复查 HTTPS。单次超时显示待核实，避免误导用户重新配置网络。

### English

- Pause or resume new delegations from the header. Running tasks continue and each agent keeps its mode. Service status appears beside the logo and the version moves to the footer.
- Choose Neon, Auto, Carbon or Hydrogen in General. The global model choice is saved immediately for new tasks that inherit it. Apply changes appears below the navigation only for pending edits.
- The worktree follows the calling agent. Existing project permissions still apply. Manage individual agents in Connections, independent review in Checks & review and passwords in Advanced.
- Deployment reports check HTTPS on demand. A single timeout leaves reachability unconfirmed without suggesting a network change.

## v0.3.3 · 2026-12-17

### 中文

- 管理后台新增独立登录页。退出登录或登录过期后直接返回登录页。如果还有未应用的修改，退出前会提示确认。
- 在登录页或「设置 → 常用设置 → 本机偏好 → 界面语言」选择简体中文或 English。浏览器会记住选择，退出后依然有效。切换前请先应用或放弃未保存的修改。
- 中英文指南各更新了 17 张对应语言的界面截图，包括新登录页。任务原文和项目名称保持不变。

### English

- The console opens on a dedicated sign-in page. Signing out or reaching session expiry takes you back there. If you have pending edits, the console asks before discarding them on sign-out.
- Choose English or Simplified Chinese at sign-in or under **Settings → General → Local preferences → Language**. This browser remembers your choice after sign-out. Apply or discard pending edits before switching languages.
- Each guide now includes 17 console screenshots in its own language, including the sign-in page. Task text and project names stay in their original language.

## v0.3.2 · 2026-12-17

### 中文

- **自动化配置**。将安装 Prompt 交给 Agent，检查两端环境、接入客户端、复核服务安装后的适配器路径，再用普通文本验证委派。登录、设备确认和 Google 授权由本人完成。
- 连接页用四个状态灯汇总检查结果。点击图标查看异常，配对弹窗自动显示新请求及剩余时间，编辑中的表单保留现场。
- 首次远程安装可先配对，后绑定账号。用户接管 Ego Lite 时 Host 维持心跳，暂停领取新任务。交还后核实账号再恢复。修复同一账号的多个页面入口导致反复交还的问题。
- 在当前管理浏览器直接复制 MCP 链接。链接含密钥，请保护管理会话和剪贴板。工具发现、原生领取及 Google 操作权限分别核实。
- 验证回路区分原会话收件与终端展示。宿主未提供展示回执时标记未核实。模型不可用时，上游接管仍可能产生用量。
- 建议同时更新开发端和 Host。升级前备份两端的配置、凭据及状态，回退时恢复匹配的备份。

### English

- **Automated configuration.** Give your agent one prompt to check both computers, set up adapters, verify their paths after service installation and test delegation with plain text. You handle sign-in, device approval and Google permissions.
- Four indicators summarize connection checks. Open a component for details. Pairing requests and countdowns refresh while the dialog stays open, without interrupting edits.
- Pair a new remote device before signing in. Host stays online while you control Ego Lite and resumes work after verifying the account. Duplicate controls for the same Google account no longer trigger repeated handoffs.
- Copy the secret MCP link in the current management browser. Protect its session and clipboard. Tool discovery, native claims and Google permissions are separate checks.
- The verification loop distinguishes delivery to the original session from terminal display. Missing display evidence remains unverified. Upstream takeover can still consume tokens if the selected model is unavailable.
- Upgrade both components together. Back up configuration, credentials and state on both machines and restore matching backups if rolling back.

[中文配置指南](https://github.com/tiezbro/gemux/blob/v0.3.2/README.zh-CN.md#setup) · [Setup guide](https://github.com/tiezbro/gemux/tree/v0.3.2#setup)

## v0.3.1 · 2026-12-16

### 中文

- 安装 Agent 按计划逐步引导，结束时在原对话交付后台链接、访问条件、验证结果和待办。远程访问继续使用 Tailscale 私网。
- 初始化完成后自动隐藏引导，重启后仍保留完成状态。弹窗宽度统一为最大 750px，窄屏自适应。
- 新安装默认自动委派。支持的 Agent 会把符合条件的普通输入和授权范围内的任务内容交给 Gemini Web。已有用户升级保留原委派行为。
- 全局默认值仅用于新接入的 Agent。先勾选「应用到全部」再点选模式，可批量修改已有 Agent。也可以在「连接」中逐个选择关闭、手动或自动。
- 「连接」页将 HTTPS 连通和 Gemini 实际领取分开显示。关联时可直接将 MCP 链接复制到已配对的浏览器电脑，核对目标后再粘贴。关联后按指引检查全部操作权限。
- 用自然语言单独验证自动委派。交还浏览器后，Host 会尝试恢复缺失的 Gemini 首页。gemux 提供应用图标，实际展示取决于客户端支持。

### English

- Follow the installing agent’s plan and get the console link, access instructions, verified results and next steps in the original conversation. Remote management stays on the private Tailscale network.
- Setup indicators disappear after confirmed delivery and stay hidden across restarts. Dialogs adapt to narrow screens and share a 750px maximum width.
- New installations default to automatic delegation. Supported agents forward eligible text and authorized task context to Gemini Web. Upgrades preserve existing delegation behavior.
- The global default applies to newly connected agents. Check **Apply to all** before selecting a mode to update existing agents too. Choose Off, Manual or Automatic for individual agents in Connections.
- Connections distinguishes HTTPS reachability from an actual Gemini claim. Confirm the destination to copy the MCP link to your paired browser computer, then review all action permissions after linking.
- Verify automatic delegation with plain text. Host can restore a missing Gemini home tab after control returns. Clients that support MCP icons can display the gemux logo.

[中文配置指南](https://github.com/tiezbro/gemux/blob/v0.3.1/README.zh-CN.md#setup) · [Setup guide](https://github.com/tiezbro/gemux/tree/v0.3.1#setup)

## v0.3.0 · 2026-12-16

### 中文

- 让 Agent 帮你配置一台或两台电脑。开发工作和文件保留在开发机，Ego Lite 可以继续使用另一台电脑上的 Gemini 登录状态。
- 「连接」页现在展示完整委派路径。嗅探已安装的 Agent，查看哪一步需要处理，复制对应的安装或修复 Prompt。
- gemux Host 提供 macOS 和 Linux 的独立下载，支持 Apple 芯片、Intel Mac 和 ARM64、x64 Linux。跨网使用 Tailscale 自动发现开发机，核对设备后配对。Funnel 可为 Gemini MCP 提供公开 HTTPS 地址，后台保持私有。
- 首次登录确认浏览器后必须改密。已配对的电脑可在一分钟内获准领取一次 Gemini 关联地址。换机时，新设备激活后旧设备失效。
- 继续之前的聊天时会核对已完成的授权操作。安装提示词会指导 Agent 在已有休眠插件中为 Gemini 添加例外。用只读委派检验结果是否回到原会话。

### English

- Give your agent one setup prompt for one or two computers. Keep files and tools on the development machine while Ego Lite uses the Gemini sign-in on your other computer.
- Follow the delegation path in Connections. Detect installed agents and copy setup or repair instructions for the step that needs attention.
- Download standalone Host for Apple silicon, Intel Macs, ARM64 Linux or x64 Linux. Discover the development machine over Tailscale and verify the pairing. Funnel can expose Gemini MCP over HTTPS while the console stays private.
- Confirm your browser and set a password on first use. A paired computer can request a single transfer of the Gemini connector address within 60 seconds. Activating a replacement retires the previous device.
- Resume conversations after completed Gemini approvals. The setup prompt asks the agent to keep Gemini awake in existing tab discard extensions. Verify delivery with a read-only task from the original session.

[中文配置指南](https://github.com/tiezbro/gemux/blob/v0.3.0/README.zh-CN.md#setup) · [Setup guide](https://github.com/tiezbro/gemux/tree/v0.3.0#setup)

## v0.2.0 · 2026-12-15

### 中文

- OMP 和 Hermes 可以让 Gemini 网页版在当前 Git 工作树中读代码、修改文件并运行获准的检查。结果和待确认的问题回到发起任务的会话。
- Gemini 优先完成能做的部分。需要接手时，原调用者会核对已保存的修改，只补剩余工作。遇到同伴修改冲突时保留现场，停止交付。
- 开发任务只使用 Task，默认 Neon。可明确选择 Auto、Carbon 或 Hydrogen。无法确认所选模型时停止发送。升级前请移除旧 Chat 偏好、高思考选项和自动回退设置。
- 固定验收失败后可连续自修三次。独立审计默认关闭，设为强制时，需要另一条只读对话批准同一版本才能交付。
- V3 后台可以查看并发进度、接入状态和任务详情，预览、备份或回退设置。首次登录需确认设备并设置管理员密码，之后可以在设置页改密。
- 归档后安全释放网页，恢复会话后等下次委派再打开。Hermes 支持原生归档通知，OMP 19.4.8 请在原会话使用 gemux 的归档操作。

### English

- OMP and Hermes can delegate code changes and approved checks to Gemini on the web in the caller’s Git worktree. Questions and results return to the original session.
- Gemini finishes what it can. On handoff, the caller checks existing edits and completes the remaining steps. Conflicting edits by a teammate block delivery and stay intact.
- New tasks use Task mode with Neon by default. Select Auto, Carbon or Hydrogen explicitly. Dispatch stops if the choice cannot be verified. Remove legacy Chat, High and fallback preferences before upgrading.
- Failed checks can trigger up to three repairs. Independent review is off by default. Required review holds the answer until another read-only conversation approves the verified revision.
- The V3 console shows connected agents, concurrent tasks and handoffs. Preview, back up and restore settings. Confirm the device and set an administrator password on first use.
- Archiving closes idle tabs. A restored chat opens on the next delegation. Hermes supports native archive notifications. Use the gemux archive action in OMP 19.4.8.

[安装与升级 · Setup and upgrade](https://github.com/tiezbro/gemux/tree/v0.2.0#setup)

## v0.1.0 · 2026-12-14

### 中文

首次公开发行。安装后即可在临时项目中完成一次只读委派，核对返回的文件内容。整个自检不需要 Google 账号，也不会改动你的项目。

- 使用本机开发工具检查代码、核对文件版本，在受信测试环境中验证修改、自修和交接。
- 附带 Pi 接入示例和 Ego Lite 浏览器驱动。真实 Gemini 连接器的项目读写仍保持关闭，管理网页为设计预览。
- 两种安装方式使用相同的发行包。下载附件时，请先核对随附的 SHA-256 校验值。

### English

This first release includes a local read-only delegation you can run without a Google account. The self-test creates a temporary project and verifies the file content that comes back.

- Inspect code and file versions locally. Exercise edits, repairs and handoffs with trusted fixtures.
- Try the Pi adapter example and Ego Lite driver. Project access through the live Gemini connector remains disabled. The web console is a design preview.
- The GitHub and npm distributions use the same archive. Verify downloaded assets against the accompanying SHA-256 checksum.

### Install

Use macOS or Linux with Git, Node.js 22.5.0 or newer and npm.

```sh
npm install --global @tiezbro/gemux@0.1.0
gemux --version
gemux --self-test
```

For a direct installation from the release assets, place both files in the same directory and run the following.

```sh
shasum -a 256 -c SHA256SUMS &&
npm install --global ./gemux-0.1.0.tgz &&
gemux --self-test
```
