# gemux releases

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
