# Oh My Pi 接入 gemux

在拥有工作树的主机运行 OMP。gemux 使用 OMP 本机扩展和独立的上游凭据，复用 Pi 兼容的命令与会话协议。在 OMP 19.4.8 中，默认加载目录是 `~/.omp/agent/extensions`。

## 登记

在 gemux 私有配置的 `upstream_agents` 中设置唯一的 `id: omp`、`type: native` 和 `adapter: pi`，通过环境文件引用 `GEMUX_OMP_TOKEN`。设为 `policy_source: host` 时可按原会话实际工作目录与已启用工具继承能力。已登记的项目仍沿用相应的模式与验收预设。不要与 Pi 或其他客户端共用上游凭据。

```sh
gemux --config "$HOME/.config/gemux/gemux.yaml" --env-file "$HOME/.config/gemux/.env" --onboard omp --agent omp
```

先核对预览，再按接入页面或 [宿主登记说明](../stdio/README.md) 应用对应版本。注册器在 `~/.omp/agent/extensions/gemux.ts` 写入安装路径和配置文件引用。安装或升级后，已有 OMP 会话需要重新加载扩展。OMP 19.4.8 的 `isProjectTrusted()` 始终返回真，且会自动加载项目扩展。请只在可信来源的工作树中使用。

## 自动委派与归档

默认使用 `manual` 手动委派。开启 OMP 的 `delegation: auto` 后，下一条普通文本输入由扩展直接委派，原消息和结果显示在同一会话。切回 `manual` 恢复手动模式，`off` 关闭委派。服务与项目的显式关闭仍有效。处于 OMP 计划模式时，只读权限优先。

自动委派处理 OMP 交互终端和 RPC 通过 `input` 事件提交的新文本任务。斜杠命令、Shell 或 Python 命令、队列与侧问快捷方式、图片、进行中任务的插话及扩展内部消息由宿主处理。OMP 19.4.8 的聚焦子会话、直接寻址和部分 SDK 调用会绕过这个事件。接管仍沿用原会话，不会把接管指令重新派发。

OMP 19.4.8 的扩展没有会话归档或取消归档事件。在原会话输入 `/gemux-archive` 通知服务归档，原任务安全结束后关闭专属标签。输入 `/gemux-unarchive` 取消归档，下次派单才唤醒页面。默认针对当前分叉最近的业务委派，也可在命令后指定本会话的委派 ID。切换会话、重载扩展和退出终端都不触发归档。

## 实际测试

在获准的工作树中打开 OMP 持久会话。先发送 `/gemux --readonly 阅读 README 并概括项目用途`。确认收到正文后，在允许写入和执行的项目中使用 `/gemux` 委派需要修改的任务。读写与执行上限取决于当前宿主启用的工具和 gemux 中该项目的授权。仅当原授权允许时，任务才可以执行相应预设。

会话必须保存在工作树外。命令会要求 OMP 先创建会话文件，再持久化委派引用。直接交付会以原生消息记录正文。回执丢失时，同一会话使用 `/gemux-resume <委派 ID>` 恢复，避免重复派单。需要回答问题时使用 `/gemux-answer <委派 ID> <答复>`。

确认交回后，有可用模型和 `gemux_takeover` 的原 OMP 会话可继续后续工作。接管工具会检查原会话和分支。若工作树配置了 `gatekeeper.upstream_presets`，固定验收通过后，原调用者依次执行待验项目并核对结果。收到过期、撤权或同伴冲突时先核对现状。其他命令包括 `/gemux-finish`、`/gemux-review`、`/gemux-reset`。

服务端收到宿主回执表示已核对持久记录。若要证明终端或远端界面真实展示，还需在对应客户端检查。
