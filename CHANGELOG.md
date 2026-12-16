# gemux releases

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
