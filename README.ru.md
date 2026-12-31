<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="56">
  </picture>
</p>

<p align="center">
  Знакомая вам IDE, переписанная на Rust.
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · Русский · <a href="README.ja.md">日本語</a> · <a href="README.ar.md">العربية</a> · <a href="README.uk.md">Українська</a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><b>Скачать</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">Сайт</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">Документация</a>
  &nbsp;·&nbsp;
  <a href="#сравнение-производительности">Производительность</a>
  &nbsp;·&nbsp;
  <a href="#плагины">Плагины</a>
  &nbsp;·&nbsp;
  <a href="#сообщество">Сообщество</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

OpenIDEA переносит привычные для пользователей IntelliJ IDEA сочетания клавиш, окна инструментов
и глобальный поиск в нативное приложение с ядром на Rust.

Редактор, средства анализа кода, отладчик, Git, терминал, клиенты для работы с базами данных и HTTP.
Поддержка более 60 языков. Сборки для macOS, Windows и Linux.

На macOS IDE также можно установить через Homebrew:

```bash
brew install --cask l0ng-ai/tap/openidea
```

## Сравнение производительности

Открытие проекта [freqtrade](https://github.com/freqtrade/freqtrade) (Python, около 770 файлов)
с прогретыми кешами, медиана пяти запусков:

|                                                | OpenIDEA            | IntelliJ IDEA 2026.2.3 |
| ---------------------------------------------- | ------------------- | ---------------------- |
| Появление окна с проектом                      | **0,9 с**           | 3,1 с                  |
| Готовность (нагрузка на CPU стабилизировалась) | **1,1 с**           | 13,2 с                 |
| Память (USS, все процессы)                     | **169 МБ**          | 2011 МБ                |
| Процессорное время до готовности               | **2,4 с**           | 47,9 с                 |
| Загрузка CPU в простое                         | **4 %** одного ядра | 7 % одного ядра        |
| Завершение работы                              | **0,3 с**           | 5,9 с                  |

В тесте использовались релизная сборка OpenIDEA из ветки `main` и IDEA с настройками и плагинами по умолчанию.
Окружение: Windows 11, 32-ядерный процессор AMD, 62 ГБ оперативной памяти.
IDEA глубже анализирует Python-код, поэтому к моменту готовности обе IDE выполняют разный объём работы.
Измерения обеих IDE проводились извне по одной методике: с помощью
[`perf/compare`](perf/compare) можно повторить тест на своём компьютере со своими проектами.

## Плагины

Плагины добавляют действия, автодополнение кода, быстрые исправления, окна инструментов, пользовательские редакторы,
темы оформления, значки файлов и поддержку языков. Они работают как компоненты WebAssembly в изолированной среде;
для тем оформления, тем значков и языков писать код не нужно.

Плагины можно установить в разделе «Настройки › Плагины» (Settings › Plugins) или создать собственный командой
`openidea-plugin new`. См. [руководство по созданию плагинов OpenIDEA](https://openidea.sh/en/plugins/overview).
API плагинов пока доступен в предварительной версии.

## Сообщество

- [Discord](https://discord.gg/AsZqMgxZm): вопросы, обратная связь и новости о релизах.
- [@l0ng_ai в X](https://x.com/l0ng_ai) — заметки о разработке OpenIDEA.
- Группа QQ (номер `959996167`): отсканируйте QR-код, чтобы присоединиться.

  <img src=".github/assets/qq-group-qr.png" alt="QR-код группы OpenIDEA в QQ" width="200">

- Добавьте нас в друзья по QR-коду в WeChat, и мы пригласим вас в группу.

  <img src=".github/assets/wechat-contact.png" alt="QR-код для добавления в друзья в WeChat" width="200">

- Как внести вклад: см. [CONTRIBUTING.md](CONTRIBUTING.md) и [документацию для участников проекта](https://openidea.sh/en/contribute/setup).

## Лицензия

[Apache 2.0](LICENSE). Включённые в поставку сторонние ресурсы перечислены в [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md).

<sub>OpenIDEA не связан с JetBrains. IntelliJ IDEA — товарный знак JetBrains s.r.o.</sub>
