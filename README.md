# @kabxx/dsh-input-history

面向 DeepSeek Harness（`>= 0.2.0-rc.1`）Web 端的会话输入历史导航插件，支持在对话输入框中使用 `↑` / `↓` 方向键快速翻阅当前会话的历史输入。

- **方向键翻阅与多行兼容**：输入框为空时按 `↑` 调出最近一条历史输入，在首行继续按 `↑` 向上回溯、在末行按 `↓` 向前翻阅直至恢复空白草稿；多行及自动折行内容中上下键优先正常移动光标，切换到多行条目时按 `↑` 光标落于段首、按 `↓` 落于段尾（或避开末尾 `@` / `/` 词元），编辑内容即退出翻阅，并自动避让 `/` 命令菜单、`@` 引用菜单、输入法组合态、附件与引用；切会话或刷新页面时自动清理未编辑的回显文本。
- **原生会话投影与按需加载**：基于 DSH `ctx.sessionProjections` 在宿主侧按会话原生折叠与持久化最近 `100` 条去重历史，随会话日志的删除、迁移或重开自动同步；前端仅对当前打开的会话按需拉取，随会话信号推进自动刷新。
- **排队消息与斜杠命令支持**：准确跟踪排队发送与插队消息（`steer`）顺序并即时剔除已取消的排队项；在当前标签页内，通过键盘、发送按钮或 `/` 菜单提交的客户端斜杠命令同样按时间顺序参与翻阅。

## 安装

需要 Node.js `>= 24.9.0`：

```bash
dsh plugin --profile web add @kabxx/dsh-input-history
```

也可在 DSH 插件管理器中选择「添加插件」并输入 `@kabxx/dsh-input-history`（若使用其他配置档案，将 `--profile web` 替换为对应档案名）。本地调试源码时，先执行 `npm run build` 生成前端产物，再在插件管理器中填入克隆后的目录绝对路径或执行 `dsh plugin --profile web add .` 即可。

## 开发

无外部依赖，直接运行构建、语法检查与测试：

```bash
npm run build
npm run check
npm test
npm pack --dry-run
```

## 项目结构

| 路径 | 内容 |
| --- | --- |
| [`src/host/index.js`](src/host/index.js) | Host 入口，注册原生会话投影单元与 `POST /api/dsh-input-history` 按需查询接口 |
| [`src/host/projection.js`](src/host/projection.js) | 单会话输入历史投影折叠逻辑、去重裁剪与排队消息取消跟踪 |
| [`src/shared/history-nav.js`](src/shared/history-nav.js) | 输入框历史翻阅状态机、多行光标定位与单会话历史合并逻辑 |
| [`src/shared/constants.js`](src/shared/constants.js) | 共享常量、文本规范化与队列摘要工具 |
| [`src/client/main.js`](src/client/main.js) | Web 端 `conversation.input.overlay` 控制器、键盘与折行检测、按需拉取与斜杠命令记录 |
| [`scripts/build-client.mjs`](scripts/build-client.mjs) | 零依赖前端构建脚本，生成 `dist/client.js` |
| [`locale/`](locale/) | 插件管理页中英文词条 |
| [`test/`](test/) | 导航状态机、会话投影折叠与客户端控制器测试 |

插件入口与注入配置见 [package.json](package.json) 和 [cordis.patch.yml](cordis.patch.yml)。
