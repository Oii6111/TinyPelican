# 独立恋爱版

当前项目只提供恋爱版（romance），不再提供基础版入口或版本切换。

## 启动

```powershell
npm install
npm start
```

`npm run start:romance` 与 `npm start` 启动相同产品。
仅启动后台服务使用 `npm run daemon`，访问 http://127.0.0.1:18791。
根目录的 `npm install` 自动安装桌面端、Electron、DSH 和运行时插件，并执行 DSH 依赖补丁。首次安装需要联网。
开发模式自动发现本地 DSH，无需手动设置环境变量。模型配置仍按部署文档准备。

## 数据与打包

继续使用稳定数据目录下的 `editions/romance`，保留已有恋爱版数据路径。
旧版基础产品数据不会自动迁入恋爱版。
安装包应用标识为 `com.xiaotihu.romance`。

## 检查

`npm test` 执行测试，`npm run check` 执行语法检查。
