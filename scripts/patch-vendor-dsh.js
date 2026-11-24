// 已废弃 —— 保留文件只为让旧的构建文档 / 外部脚本不会因为「文件突然消失」而报错。
//
// 随包市场插件（dshmarket）不再以离线副本的方式塞进内置 DSH 的依赖图：
// 现在改由 DSH 自己的插件安装在首次启动时从 npm 拉取
// （`dsh plugin --profile web add dshmarket@…`，见 core/agent/dsh-bundled-plugins.js）。
// 所以这里不再需要往 @deepseek-ai/dsh/package.json 里写 dependencies。
'use strict';

console.log('patch-vendor-dsh: deprecated — dshmarket is installed by `dsh plugin add` at first launch');
