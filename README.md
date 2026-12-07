# 小督 WhaleGirl

Windows 桌面提醒、番茄钟和专注统计应用，基于 Electron。

使用 Node.js 24 安装依赖并启动。开发时可通过 --no-popup 关闭提醒弹窗，并用 --db 指定已有的小督 SQLite 测试库。

    npm ci
    npm start -- --no-popup --db ./development.sqlite

打包入口为 scripts/build-app.js。仓库包含打包所需的 Windows 窗口监视组件及其 C# 源码。


## 许可证

项目源码按 [PolyForm Noncommercial 1.0.0](LICENSE) 提供。许可范围以许可证原文为准。商业用途须另行取得版权方授权。第三方依赖各自遵循其原许可证。
