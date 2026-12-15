# gemux releases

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
