# 随包插件与插件安装

安装包里有两种「随包」：

1. **市场入口插件** `agent/dsh-plugins/tinypelican-market`：源码随包发出，复制进 `$DSH_HOME/profiles/web/plugins/`，以 `file:` 依赖登记进 profile，再用 DSH 自己的 `dsh plugin install` 建链接。
2. **市场本体 `dshmarket`**：**不随包带离线副本**。首次启动时由 DSH 自己的插件安装从 npm 拉取：

   ```
   dsh plugin --profile web add dshmarket@^1.84.1
   ```

   `dsh plugin` 就是 DSH 内置的插件安装方式：它会初始化 profile、调用 pnpm、对插件做 DSH 版本兼容性检查，并把带 `dsh.bundle` 的包自动登记成 profile 的一层。之后用户可以在「插件」页里正常升级 / 停用，小鹈鹕不会再覆盖用户的选择（profile 里已能解析就不再执行安装）。

## pnpm 为什么随包

`dsh plugin` 把参数转发给 PATH 上的 `pnpm`，而 DSH 自己不携带 pnpm。安装包因此在 `packaging/vendor` 里内置 `pnpm`（`packaging/vendor/node_modules/.bin/pnpm.cmd`），并由下面两处把它放进 DSH 子进程的 PATH 最前面：

- `core/agent/dsh-client.js` 的 `buildDshEnv()`（`withVendorBin`）——应用内拉起 DSH 时；
- `scripts/start-dsh.js` 的 `ownLaunch()`——手工排障启动时。

构建脚本 `scripts/build-installer.ps1` 会校验这份 pnpm 存在；缺失直接终止构建（`-SkipVendorInstall` 也一样）。

## 首次启动与离线

- 首次启动时 `ensureBundledPlugins()` 在拉起 DSH web 之前执行 `dsh plugin add`，需要一次 npm registry 访问；装好后 profile 里已有 `dshmarket`，后续启动直接跳过。
- 安装失败（离线、registry 被墙、代理错误）只记一条 `warn` 日志，核心和其它页面照常；下次启动会再试。
- 用户在「插件」页里自己装 / 升级 / 停用 `dshmarket` 的结果会被保留：只在 profile 的 `node_modules` 解析不到时才安装。

## 约定

- 本地插件复制时跳过 `node_modules` / `src` / `test(s)` 等开发期目录；只写真正变化的文件。
- 失败一律不影响启动，只打日志。
- 验证：
  - `node --test tests/dsh-bundled-plugins.test.js` 覆盖「缺就装、已有不动、安装失败不抛、本地插件复制」；
  - 端到端：全新 `DSH_HOME` 起一次内置 DSH，日志应出现 `dshmarket: 已通过 dsh plugin add 从 npm 安装`；再起一次应出现 `dshmarket: 已就绪`。
