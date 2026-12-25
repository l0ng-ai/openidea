<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="52">
  </picture>
</h1>

OpenIDEA IntelliJ IDEA-nın klaviatura qısayollarını və iş tərzini kodlaşdırma agentlərini paralel işlətmək üçün iş sahəsi ilə birləşdirən açıq mənbəli IDE-dir. Backend hissəsi Rust ilə yazılıb; macOS, Windows və Linux-da işləyir.

[Yüklə](https://github.com/l0ng-ai/openidea/releases/latest) | [Sənədlər](https://openidea.sh/en/introduction) | [Plaginlər](https://openidea.sh/plugins) | [Yol xəritəsi](https://openidea.sh/en/roadmap) | [Discord](https://discord.gg/AsZqMgxZm)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Русский](README.ru.md) | [Türkçe](README.tr.md) | Azərbaycanca | [العربية](README.ar.md)

- **Tam funksiyalı IDE.** Kod analizi, sazlayıcı, testlərin işə salınması, Git, verilənlər bazası və HTTP klientləri daxildir.
- **60-dan çox dil.** Java, Python, TypeScript, Go, Rust, C/C++, C#, PHP və başqaları bir tətbiqdə.
- **Paralel agentlər.** Claude Code, Codex, Antigravity və digərlərini hər biri öz Git worktree-sində olmaqla yanaşı işlədin.
- **Öz hesablarınız.** OpenIDEA quraşdırdığınız və daxil olduğunuz agent CLI-lərini işlədir. Model satmır.
- **Lokal və ya uzaqdan.** SSH ilə, WSL-də və ya dev container-də işləyin. Bağlantını kəsdikdən sonra agentlər uzaq hostda işləməyə davam edir.
- **Az resurs istifadəsi.** 770 fayllıq Python layihəsi açıq olanda 169 MB yaddaş, IntelliJ IDEA-da isə 2011 MB ([ətraflı](#performans)).

## Quraşdırma

```bash
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows (`.exe`, `.msi`, `.zip`), Linux (`.deb`, `.rpm`, `.AppImage`) və macOS `.dmg` paketləri [Releases](https://github.com/l0ng-ai/openidea/releases/latest) səhifəsindədir. Hamısı x64 və arm64 üçün mövcuddur.

## Dillər

| Dil                                                                                                                                                                                                                                   | Dil serveri                        | Sazlayıcı                 | Testlər                           | Əhatə | Profayler |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------- | --------------------------------- | :---: | :-------: |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/java_dark.svg"><img src="src/ui/expui/fileTypes/java.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;Java                               | java-analyzer, Eclipse JDT LS      | java-analyzer, java-debug | JUnit, TestNG                     |   ✓   |     ✓     |
| <img src="src/ui/brands/kotlin.svg" width="16" height="16" alt="">&nbsp;&nbsp;Kotlin                                                                                                                                                  | Kotlin LSP                         | kotlin-debug-adapter      | JUnit, TestNG                     |   ✓   |     ✓     |
| <img src="src/ui/brands/python.svg" width="16" height="16" alt="">&nbsp;&nbsp;Python                                                                                                                                                  | basedpyright, Pyright, ty, Pyrefly | debugpy                   | pytest, unittest                  |   ✓   |     ✓     |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/typeScript_dark.svg"><img src="src/ui/expui/fileTypes/typeScript.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;TypeScript, JavaScript | vtsls, typescript-language-server  | vscode-js-debug           | Jest, Vitest, Playwright, Cypress |   ✓   |     ✓     |
| <img src="src/ui/brands/go.svg" width="16" height="16" alt="">&nbsp;&nbsp;Go                                                                                                                                                          | gopls                              | Delve                     | `go test`, testify                |   ✓   |           |
| <img src="src/ui/brands/rust.svg" width="16" height="16" alt="">&nbsp;&nbsp;Rust                                                                                                                                                      | rust-analyzer                      | CodeLLDB                  | `cargo test`, nextest             |   ✓   |   Linux   |
| <img src="src/ui/brands/cpp.svg" width="16" height="16" alt="">&nbsp;&nbsp;C,&nbsp;C++                                                                                                                                                | clangd                             | lldb-dap, GDB             | CTest                             |       |   Linux   |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/brands/dotnet_dark.svg"><img src="src/ui/brands/dotnet.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;C#                                               | Roslyn, csharp-ls                  | netcoredbg                | xUnit, NUnit, MSTest              |   ✓   |     ✓     |
| <img src="src/ui/brands/php.svg" width="16" height="16" alt="">&nbsp;&nbsp;PHP                                                                                                                                                        | Intelephense, PHPantom, Phpactor   | Xdebug                    | PHPUnit, Pest                     |   ✓   |           |
| <img src="src/ui/brands/ruby.svg" width="16" height="16" alt="">&nbsp;&nbsp;Ruby                                                                                                                                                      | Ruby LSP, Solargraph               | rdbg                      | Minitest, RSpec                   |   ✓   |           |
| <img src="src/ui/brands/swift.svg" width="16" height="16" alt="">&nbsp;&nbsp;Swift                                                                                                                                                    | sourcekit-lsp                      | lldb-dap                  | XCTest, Swift Testing             |   ✓   |           |

Vue, Svelte, Astro, Dart, Scala, Elixir, Zig, Lua və SQL daxil olmaqla cəmi 60-dan çox dil: [tam siyahıya](https://openidea.sh/en/languages/index#support-matrix) baxın.

| Sahə        | Freymvorklar və platformalar                                 |
| ----------- | ------------------------------------------------------------ |
| JVM         | Spring, Micronaut, JAX-RS, MyBatis                           |
| Python      | Django, Flask, FastAPI, Jupyter                              |
| Veb         | React, Vue, Angular, Svelte, Astro, Express, NestJS, Fastify |
| PHP, Ruby   | Laravel, Symfony, Rails                                      |
| .NET        | ASP.NET Core, Aspire, EF Core                                |
| Mobil, oyun | Android (Compose önizləməsi ilə), Flutter, Unity, Godot      |

## Daxili alətlər

| Alət                | Əsas imkanlar                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Axtarış             | Hər yerdə axtarış (Search Everywhere), struktur üzrə axtarış və əvəzetmə, yola görə HTTP endpoint-lər                                      |
| Sazlayıcı           | Şərti dayanma nöqtələri, sətirdaxili qiymətlər, prosesə qoşulma; JVM üçün siniflərin yenidən yüklənməsi, Stream izləməsi və heap analizi   |
| Git                 | Qismən commit-lər, dəyişiklik siyahıları, rəf (shelf), interaktiv rebase, üçtərəfli birləşdirmə, lokal tarixçə                             |
| GitHub              | Pull request-lərin nəzərdən keçirilməsi, şərh edilməsi və yaradılması                                                                      |
| Verilənlər bazası   | PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, Snowflake, DuckDB; sorğu planları, ER diaqramları, fərqli bazalar arasında join |
| HTTP klienti        | IntelliJ formatlı `.http` fayllarını işlədir                                                                                               |
| Konteynerlər        | Docker və Docker Compose                                                                                                                   |
| Klaviatura sxemləri | IntelliJ IDEA, VS Code, Eclipse; `.ideavimrc` faylını oxuyan Vim rejimi                                                                    |
| Plaginlər           | [Mağazada](https://openidea.sh/plugins) 400-ə yaxın plagin; WebAssembly sandbox-da işləyir                                                 |

## Kodlaşdırma agentləri

<table>
  <tr>
    <td align="center" width="160"><img src="src/ui/openidea/agents/claude.svg" width="28" height="28" alt=""><br>Claude Code</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/codex_dark.svg"><img src="src/ui/openidea/agents/codex.svg" width="28" height="28" alt=""></picture><br>Codex</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/copilot_dark.svg"><img src="src/ui/openidea/agents/copilot.svg" width="28" height="28" alt=""></picture><br>GitHub Copilot</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/antigravity-acp_dark.svg"><img src="src/ui/openidea/agents/antigravity-acp.svg" width="28" height="28" alt=""></picture><br>Antigravity</td>
    <td align="center" width="160"><img src="src/ui/openidea/agents/gemini.svg" width="28" height="28" alt=""><br>Gemini CLI</td>
  </tr>
  <tr>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/cursor_dark.svg"><img src="src/ui/openidea/agents/cursor.svg" width="28" height="28" alt=""></picture><br>Cursor</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/opencode_dark.svg"><img src="src/ui/openidea/agents/opencode.svg" width="28" height="28" alt=""></picture><br>OpenCode</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/kimi_dark.svg"><img src="src/ui/openidea/agents/kimi.svg" width="28" height="28" alt=""></picture><br>Kimi CLI</td>
    <td align="center" width="160"><img src="src/ui/openidea/agents/qwen.svg" width="28" height="28" alt=""><br>Qwen Code</td>
    <td align="center" width="160"><img src="src/ui/openidea/agents/kiro.svg" width="28" height="28" alt=""><br>Kiro</td>
  </tr>
  <tr>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/qoder_dark.svg"><img src="src/ui/openidea/agents/qoder.svg" width="28" height="28" alt=""></picture><br>Qoder</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/codebuddy-code_dark.svg"><img src="src/ui/openidea/agents/codebuddy-code.svg" width="28" height="28" alt=""></picture><br>CodeBuddy</td>
    <td align="center" width="160"><img src="src/ui/openidea/agents/vibe.svg" width="28" height="28" alt=""><br>Mistral Vibe</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/goose_dark.svg"><img src="src/ui/openidea/agents/goose.svg" width="28" height="28" alt=""></picture><br>Goose</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/auggie_dark.svg"><img src="src/ui/openidea/agents/auggie.svg" width="28" height="28" alt=""></picture><br>Auggie</td>
  </tr>
</table>

Hermes Agent, Jcode, OMP və [Agent Client Protocol](https://agentclientprotocol.com) dəstəkləyən istənilən digər agent də işləyir. [Quraşdırma bələdçisinə](https://openidea.sh/en/guide/agents#supported-agents) baxın.

| İmkan                                                                    | Təsvir                                                                                             |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| Paralel tapşırıqlar                                                      | Hər tapşırığı yeni Git worktree-də və ya cari iş nüsxənizdə işlədin                                |
| Tapşırığın vəziyyəti                                                     | Hansı tapşırıqların işlədiyini, cavab gözlədiyini və ya yoxlamaya hazır olduğunu görün             |
| Diff yoxlaması                                                           | Bütün tapşırığın və ya son növbənin dəyişikliklərini yoxlayın, şərhlərinizi agentə göndərin        |
| Geri qaytarma                                                            | Əvvəlki mesaja qayıdın; agentin dəyişdiyi fayllar da bərpa olunur                                  |
| Modellərin müqayisəsi                                                    | Bir sorğunu ən çoxu səkkiz modelə göndərib nəticələri yan-yana müqayisə edin                       |
| Agentin dəyişdirilməsi                                                   | Söhbəti başqa agentlə davam etdirin                                                                |
| Sessiyanın idxalı                                                        | Terminalda başladığınız sessiyanı davam etdirin                                                    |
| [Swarm](https://openidea.sh/en/guide/agents#swarms)                      | Koordinator tapşırığı bu kompüterdə və ya SSH ilə digər maşınlarda işləyən agentlər arasında bölür |
| [Avtomatlaşdırma](https://openidea.sh/en/guide/agents#agent-automations) | Tapşırıqları bulud xidməti olmadan cron cədvəli ilə işlədin                                        |
| [Mobil](https://openidea.sh/en/guide/remote/mobile)                      | Tapşırıqları iOS və ya Android-dən izləyin və agentlərə cavab verin (ilkin baxış)                  |

## Uzaqdan işləmə

İndeksləmə, dil serverləri, yığmalar və agentlər kodun olduğu maşında işləyir.

| Qoşulma                                                             | Qeydlər                                                       |
| ------------------------------------------------------------------- | ------------------------------------------------------------- |
| [SSH](https://openidea.sh/en/guide/remote/ssh)                      | Linux, macOS və Windows hostları                              |
| WSL                                                                 | Distributivi SSH olmadan birbaşa açır                         |
| [Dev container-lər](https://openidea.sh/en/guide/remote/containers) | Layihənin `devcontainer.json` faylından istifadə edir         |
| [Peer-to-peer](https://openidea.sh/en/guide/remote/p2p)             | NAT arxasındakı Linux və macOS hostlarına VPN olmadan qoşulur |
| [Brauzer](https://openidea.sh/en/guide/web-server)                  | Öz maşınınızdan təqdim olunur                                 |
| [iOS və Android](https://openidea.sh/en/guide/remote/mobile)        | Agent tapşırıqlarını izləyin və cavablandırın; ilkin baxış    |

## Performans

[freqtrade](https://github.com/freqtrade/freqtrade) layihəsinin açılması (Python, təxminən 770 fayl):

|                               | OpenIDEA | IntelliJ IDEA 2026.2.3 |
| ----------------------------- | -------: | ---------------------: |
| Layihə pəncərəsinin görünməsi |    0.9 s |                  3.1 s |
| Hazır (CPU sakitləşib)        |    1.1 s |                 13.2 s |
| Yaddaş (bütün proseslər)      |   169 MB |                2011 MB |

Keşlər hazırdır, 5 ölçmənin medianı, standart ayarlar, Windows 11, 32 nüvəli AMD, 62 GB RAM. IDEA Python kodunu daha dərindən analiz edir, ona görə "hazır" olana qədər görülən iş fərqlidir. Metod və skriptlər: [`perf/compare`](perf/compare).

## Lisenziya

[Apache 2.0](LICENSE). JetBrains ilə əlaqəsi yoxdur; IntelliJ IDEA JetBrains s.r.o. şirkətinin ticarət nişanıdır.
