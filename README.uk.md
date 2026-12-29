<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="56">
  </picture>
</p>

<p align="center">
  Знайома вам IDE, переписана на Rust.
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a> · <a href="README.ar.md">العربية</a> · Українська
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><b>Завантажити</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">Сайт</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">Документація</a>
  &nbsp;·&nbsp;
  <a href="#порівняння-продуктивності">Продуктивність</a>
  &nbsp;·&nbsp;
  <a href="#плагіни">Плагіни</a>
  &nbsp;·&nbsp;
  <a href="#спільнота">Спільнота</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

Якщо ви працювали в IntelliJ IDEA, то в OpenIDEA швидко освоїтеся: тут звичні комбінації клавіш,
вікна інструментів і пошук по всьому. Тільки це нативний застосунок з ядром на Rust.

Усередині є редактор, аналіз коду, дебагер, Git, термінал, клієнти для баз даних і HTTP.
Підтримується понад 60 мов. Працює на macOS, Windows і Linux.

Є також OpenIDEA Mobile для iPhone, iPad та Android. Він підключається до вашого комп'ютера або сервера,
а як це налаштувати, описано [в документації](https://openidea.sh/en/guide/remote/mobile#install-the-app).

На macOS можна встановити через Homebrew:

```bash
brew install --cask l0ng-ai/tap/openidea
```

## Порівняння продуктивності

Відкривали проєкт [freqtrade](https://github.com/freqtrade/freqtrade) (Python, близько 770 файлів)
з прогрітим кешем. У таблиці медіана за 5 запусків:

|                                  | OpenIDEA            | IntelliJ IDEA 2026.2.3 |
| -------------------------------- | ------------------- | ---------------------- |
| Вікно з проєктом відкрито        | **0,9 с**           | 3,1 с                  |
| Готовність (CPU вже не зайнятий) | **1,1 с**           | 13,2 с                 |
| Пам'ять (USS, усі процеси)       | **169 МБ**          | 2011 МБ                |
| Час CPU до готовності            | **2,4 с**           | 47,9 с                 |
| Навантаження на CPU без роботи   | **4 %** одного ядра | 7 % одного ядра        |
| Закриття                         | **0,3 с**           | 5,9 с                  |

Для тесту взяли релізну збірку OpenIDEA з гілки `main` та IDEA зі стандартними налаштуваннями і плагінами.
Комп'ютер: Windows 11, 32-ядерний AMD, 62 ГБ RAM.
IDEA аналізує Python глибше, тож за час до готовності обидві IDE виконують різний обсяг роботи.
Обидві IDE вимірювали ззовні й однаково. Щоб повторити тест на своєму комп'ютері та своїх проєктах,
візьміть [`perf/compare`](perf/compare).

## Плагіни

Плагіни можуть додавати дії, автодоповнення, швидкі виправлення, вікна інструментів, власні редактори,
теми, іконки файлів і підтримку нових мов. Працюють вони в пісочниці як компоненти WebAssembly.
Для тем, наборів іконок і мов код писати взагалі не треба.

Готові плагіни встановлюються в Settings › Plugins. Щоб написати свій, почніть з команди
`openidea-plugin new` і [документації для розробників плагінів](https://openidea.sh/en/plugins/overview).
API плагінів поки що в статусі preview.

## Спільнота

- [Discord](https://discord.gg/AsZqMgxZm): питання, відгуки та новини про релізи.
- [@l0ng_ai у X](https://x.com/l0ng_ai) — нотатки про розробку OpenIDEA.
- Група QQ (ID `959996167`), вхід за QR-кодом:

  <img src=".github/assets/qq-group-qr.png" alt="QR-код групи OpenIDEA у QQ" width="200">

- Додайте нас у друзі за QR-кодом у WeChat, щоб отримати запрошення до групи.

  <img src=".github/assets/wechat-contact.png" alt="QR-код для додавання в друзі у WeChat" width="200">

- Хочете допомогти проєкту? Почніть з [CONTRIBUTING.md](CONTRIBUTING.md) і [документації для контриб'юторів](https://openidea.sh/en/contribute/setup).

## Ліцензія

[Apache 2.0](LICENSE). Список сторонніх ресурсів у складі проєкту є в [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md).

<sub>Проєкт не пов'язаний з JetBrains. IntelliJ IDEA є торговельною маркою JetBrains s.r.o.</sub>
