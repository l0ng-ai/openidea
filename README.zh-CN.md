# ueasy-idea

[English](README.md) · 简体中文 · [Türkçe](README.tr.md) · [Русский](README.ru.md)

**Use + Easy**，寓意简单好用，贴合中文“易用”。

Ueasy IDEA 是一款面向日常开发的跨平台桌面 IDE，集成代码编辑、语言支持、运行与调试、Git、终端、数据库工具和 HTTP 客户端。

本项目面向实际使用和持续迭代。

## 开发

需要 Node.js 22.22.2 或更高版本的 22.x、pnpm 和 Rust 工具链。

```sh
corepack pnpm install
corepack pnpm tauri dev
```

运行前端测试：`corepack pnpm test`。运行 Rust 测试：`cargo nextest run --workspace`。

## 许可证

本项目采用 Apache-2.0 许可证。详见 [LICENSE](LICENSE) 和 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
