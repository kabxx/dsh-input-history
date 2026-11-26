# @kabxx/dsh-input-history

面向 DeepSeek Harness（`>= 0.2.0-rc.1`）Web 端的输入框历史导航插件，支持在对话输入框中使用 `↑` / `↓` 方向键快速翻阅历史输入。

- **方向键翻阅与多行兼容**：输入框为空时按 `↑` 调出最近一条历史记录，在首行继续按 `↑` 向上回溯、在末行按 `↓` 向前翻阅直至恢复空白草稿；多行及自动折行内容中上下键优先正常移动光标，切换到多行条目时按 `↑` 光标落于段首、按 `↓` 落于段尾，编辑内容即退出翻阅，并自动避让 `/` 命令菜单、`@` 文件引用、输入法组合态与修饰键组合。
- **可配置作用域与实时同步**：在「插件管理 → `dsh-input-history`」中可随时切换历史作用域（全局跨会话共享、按工作区隔离、仅当前会话独立）、调整保留条数上限（默认 `100` 条，支持 `10–2000` 条）以及一键清空本地记录，设置修改后实时生效并在多标签页间同步。
- **本地持久化与冷启动回填**：按文本去重并原子写入宿主插件目录（`ctx.dshHomePath('plugins', '@kabxx', 'dsh-input-history', 'v<版本>', 'history.json')`），支持跨进程文件锁与跨版本迁移；首次启用时自动从最近非子智能体会话回填历史输入。

## 安装

需要 Node.js `>= 24.9.0`：

```bash
dsh plugin --profile web add @kabxx/dsh-input-history
```

也可在 DSH 插件管理器中选择「添加插件」并输入 `@kabxx/dsh-input-history`（若使用其他配置档案，将 `--profile web` 替换为对应档案名）。本地调试源码时，先执行 `npm run build` 生成前端产物，再在插件管理器中填入克隆后的目录绝对路径或执行 `dsh plugin --profile web add .` 即可。

## 开发

构建前端产物并运行语法检查与测试（运行完整测试需将 `DSH_INSTALL_DIR` 指向本机 `@deepseek-ai/dsh` 安装目录）：

```bash
export DSH_INSTALL_DIR="$(npm root -g)/@deepseek-ai/dsh"
npm run build
npm run check
npm test
npm pack --dry-run
```

## 项目结构

| 路径 | 内容 |
| --- | --- |
| [`src/host/index.js`](src/host/index.js) | Host 入口，监听会话事件捕获用户输入并注册 `/api/dsh-input-history` 读写与配置接口 |
| [`src/host/history-store.js`](src/host/history-store.js) | 原子持久化存储、跨进程文件锁、去重排序、多作用域检索、冷启动回填与清空擦除 |
| [`src/host/dsh-modules.js`](src/host/dsh-modules.js) | 从宿主环境解析 `@deepseek-ai/schemastery` 模块 |
| [`src/shared/history-nav.js`](src/shared/history-nav.js) | 输入框历史翻阅状态机与多行光标定位逻辑 |
| [`src/shared/constants.js`](src/shared/constants.js) | 共享常量、文本规范化与跨平台工作区路径规范化 |
| [`src/client/main.js`](src/client/main.js) | Web 端输入框键盘监听、折行光标检测、多标签页同步与插件配置面板 |
| [`scripts/build-client.mjs`](scripts/build-client.mjs) | 零依赖前端构建脚本，生成 `dist/client.js` |
| [`locale/`](locale/) | 插件管理页与配置面板的中英文词条 |
| [`test/`](test/) | 导航状态机、持久化锁与宿主及客户端联调测试 |

插件入口与注入配置见 [package.json](package.json) 和 [cordis.patch.yml](cordis.patch.yml)。
