# ueasy-idea

[English](README.md) · [简体中文](README.zh-CN.md) · [Türkçe](README.tr.md) · Русский

**Use + Easy** — настольная IDE, призванная упростить повседневную разработку.

Ueasy IDEA объединяет редактирование кода, поддержку языков, запуск и отладку, Git, терминал, инструменты для баз данных и HTTP-клиент в одном кроссплатформенном приложении.

Проект развивается для повседневного использования.

## Разработка

Требуются Node.js 22.22.2 или новее в ветке 22.x, pnpm и инструментарий Rust.

```sh
corepack pnpm install
corepack pnpm tauri dev
```

Тесты интерфейса: `corepack pnpm test`. Тесты Rust: `cargo nextest run --workspace`.

## Лицензия

Лицензия Apache-2.0. См. [LICENSE](LICENSE) и [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
