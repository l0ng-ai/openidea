<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="52">
  </picture>
</h1>

OpenIDEA, IntelliJ IDEA'nın kısayol tuşlarını ve çalışma biçimini, kodlama ajanlarını paralel çalıştırmaya yönelik bir çalışma alanıyla birleştiren açık kaynaklı bir IDE'dir. Arka ucu Rust ile yazılmıştır; macOS, Windows ve Linux'ta çalışır.

[İndir](https://github.com/l0ng-ai/openidea/releases/latest) | [Belgeler](https://openidea.sh/en/introduction) | [Eklentiler](https://openidea.sh/plugins) | [Yol haritası](https://openidea.sh/en/roadmap) | [Discord](https://discord.gg/AsZqMgxZm)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Русский](README.ru.md) | Türkçe | [Azərbaycanca](README.az.md) | [العربية](README.ar.md)

- **Eksiksiz bir IDE.** Kod zekâsı, hata ayıklayıcı, test çalıştırıcı, Git, veritabanı ve HTTP istemcileri yerleşiktir.
- **60'tan fazla dil.** Java, Python, TypeScript, Go, Rust, C/C++, C#, PHP ve daha fazlası tek uygulamada.
- **Paralel ajanlar.** Claude Code, Codex, Antigravity ve diğerlerini, her biri kendi Git worktree'sinde olacak şekilde yan yana çalıştırın.
- **Kendi hesaplarınız.** OpenIDEA, kurup oturum açtığınız ajan CLI'larını çalıştırır. Model satmaz.
- **Yerel veya uzak.** SSH üzerinden, WSL'de veya bir dev container'da çalışın. Bağlantıyı kestikten sonra ajanlar uzak makinede çalışmaya devam eder.
- **Düşük kaynak kullanımı.** 770 dosyalık bir Python projesi açıkken 169 MB bellek; IntelliJ IDEA'da 2011 MB ([ayrıntılar](#performans)).

## Kurulum

```bash
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows (`.exe`, `.msi`, `.zip`), Linux (`.deb`, `.rpm`, `.AppImage`) ve macOS `.dmg` paketleri için [Releases](https://github.com/l0ng-ai/openidea/releases/latest) sayfasına bakın. Tümü x64 ve arm64 için sunulur.

## Diller

| Dil                                                                                                                                                                                                                                   | Dil sunucusu                       | Hata ayıklayıcı           | Testler                           | Kapsam | Profil oluşturucu |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------- | --------------------------------- | :----: | :---------------: |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/java_dark.svg"><img src="src/ui/expui/fileTypes/java.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;Java                               | java-analyzer, Eclipse JDT LS      | java-analyzer, java-debug | JUnit, TestNG                     |   ✓    |         ✓         |
| <img src="src/ui/brands/kotlin.svg" width="16" height="16" alt="">&nbsp;&nbsp;Kotlin                                                                                                                                                  | Kotlin LSP                         | kotlin-debug-adapter      | JUnit, TestNG                     |   ✓    |         ✓         |
| <img src="src/ui/brands/python.svg" width="16" height="16" alt="">&nbsp;&nbsp;Python                                                                                                                                                  | basedpyright, Pyright, ty, Pyrefly | debugpy                   | pytest, unittest                  |   ✓    |         ✓         |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/typeScript_dark.svg"><img src="src/ui/expui/fileTypes/typeScript.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;TypeScript, JavaScript | vtsls, typescript-language-server  | vscode-js-debug           | Jest, Vitest, Playwright, Cypress |   ✓    |         ✓         |
| <img src="src/ui/brands/go.svg" width="16" height="16" alt="">&nbsp;&nbsp;Go                                                                                                                                                          | gopls                              | Delve                     | `go test`, testify                |   ✓    |                   |
| <img src="src/ui/brands/rust.svg" width="16" height="16" alt="">&nbsp;&nbsp;Rust                                                                                                                                                      | rust-analyzer                      | CodeLLDB                  | `cargo test`, nextest             |   ✓    |       Linux       |
| <img src="src/ui/brands/cpp.svg" width="16" height="16" alt="">&nbsp;&nbsp;C,&nbsp;C++                                                                                                                                                | clangd                             | lldb-dap, GDB             | CTest                             |        |       Linux       |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/brands/dotnet_dark.svg"><img src="src/ui/brands/dotnet.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;C#                                               | Roslyn, csharp-ls                  | netcoredbg                | xUnit, NUnit, MSTest              |   ✓    |         ✓         |
| <img src="src/ui/brands/php.svg" width="16" height="16" alt="">&nbsp;&nbsp;PHP                                                                                                                                                        | Intelephense, PHPantom, Phpactor   | Xdebug                    | PHPUnit, Pest                     |   ✓    |                   |
| <img src="src/ui/brands/ruby.svg" width="16" height="16" alt="">&nbsp;&nbsp;Ruby                                                                                                                                                      | Ruby LSP, Solargraph               | rdbg                      | Minitest, RSpec                   |   ✓    |                   |
| <img src="src/ui/brands/swift.svg" width="16" height="16" alt="">&nbsp;&nbsp;Swift                                                                                                                                                    | sourcekit-lsp                      | lldb-dap                  | XCTest, Swift Testing             |   ✓    |                   |

Vue, Svelte, Astro, Dart, Scala, Elixir, Zig, Lua ve SQL dahil toplam 60'tan fazla dil: [tam listeye](https://openidea.sh/en/languages/index#support-matrix) bakın.

| Alan        | Çatılar ve platformlar                                       |
| ----------- | ------------------------------------------------------------ |
| JVM         | Spring, Micronaut, JAX-RS, MyBatis                           |
| Python      | Django, Flask, FastAPI, Jupyter                              |
| Web         | React, Vue, Angular, Svelte, Astro, Express, NestJS, Fastify |
| PHP, Ruby   | Laravel, Symfony, Rails                                      |
| .NET        | ASP.NET Core, Aspire, EF Core                                |
| Mobil, oyun | Android (Compose önizlemesiyle), Flutter, Unity, Godot       |

## Yerleşik araçlar

| Araç            | Öne çıkanlar                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Arama           | Her yerde arama (Search Everywhere), yapısal arama ve değiştirme, yola göre HTTP uç noktaları                                                     |
| Hata ayıklayıcı | Koşullu kesme noktaları, satır içi değerler, sürece bağlanma; JVM için sınıf yeniden yükleme, Stream izleme ve yığın (heap) analizi               |
| Git             | Kısmi commit'ler, değişiklik listeleri, raf (shelf), etkileşimli rebase, üç yönlü birleştirme, yerel geçmiş                                       |
| GitHub          | Pull request inceleme, yorumlama ve oluşturma                                                                                                     |
| Veritabanı      | PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, Snowflake, DuckDB; sorgu planları, ER diyagramları, veritabanları arası birleştirmeler |
| HTTP istemcisi  | IntelliJ biçimindeki `.http` dosyalarını çalıştırır                                                                                               |
| Konteynerler    | Docker ve Docker Compose                                                                                                                          |
| Tuş eşlemleri   | IntelliJ IDEA, VS Code, Eclipse; `.ideavimrc` dosyasını okuyan Vim modu                                                                           |
| Eklentiler      | [Mağazada](https://openidea.sh/plugins) 400'e yakın eklenti; WebAssembly korumalı alanında çalışır                                                |

## Kodlama ajanları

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

Hermes Agent, Jcode, OMP ve [Agent Client Protocol](https://agentclientprotocol.com) destekleyen diğer tüm ajanlar da kullanılabilir. [Kurulum kılavuzuna](https://openidea.sh/en/guide/agents#supported-agents) bakın.

| Özellik                                                               | Açıklama                                                                                         |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Paralel görevler                                                      | Her görevi yeni bir Git worktree'de veya mevcut çalışma kopyanızda çalıştırın                    |
| Görev durumu                                                          | Hangi görevlerin çalıştığını, girdi beklediğini veya incelemeye hazır olduğunu görün             |
| Diff incelemesi                                                       | Görevin tamamındaki veya son turdaki değişiklikleri inceleyin, yorumlarınızı ajana geri gönderin |
| Geri alma                                                             | Önceki bir mesaja dönün; ajanın değiştirdiği dosyalar da geri yüklenir                           |
| Model karşılaştırması                                                 | Tek bir istemi en fazla sekiz modele gönderip sonuçları yan yana karşılaştırın                   |
| Ajan değiştirme                                                       | Bir konuşmayı farklı bir ajanla sürdürün                                                         |
| Oturum içe aktarma                                                    | Terminalde başlattığınız bir oturumu sürdürün                                                    |
| [Swarm](https://openidea.sh/en/guide/agents#swarms)                   | Bir koordinatör, görevi bu makinedeki veya SSH ile bağlanılan diğer makinelerdeki ajanlara böler |
| [Otomasyonlar](https://openidea.sh/en/guide/agents#agent-automations) | Görevleri bulut hizmeti olmadan cron zamanlamasıyla çalıştırın                                   |
| [Mobil](https://openidea.sh/en/guide/remote/mobile)                   | Görevleri iOS veya Android'den takip edip ajanlara yanıt verin (önizleme)                        |

## Uzaktan geliştirme

İndeksleme, dil sunucuları, derlemeler ve ajanlar kodun bulunduğu makinede çalışır.

| Bağlantı                                                            | Notlar                                                           |
| ------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [SSH](https://openidea.sh/en/guide/remote/ssh)                      | Linux, macOS ve Windows makineleri                               |
| WSL                                                                 | Dağıtımı SSH olmadan doğrudan açar                               |
| [Dev container'lar](https://openidea.sh/en/guide/remote/containers) | Projenin `devcontainer.json` dosyasını kullanır                  |
| [Eşler arası](https://openidea.sh/en/guide/remote/p2p)              | NAT arkasındaki Linux ve macOS makinelerine VPN olmadan bağlanır |
| [Tarayıcı](https://openidea.sh/en/guide/web-server)                 | Kendi makinenizden sunulur                                       |
| [iOS ve Android](https://openidea.sh/en/guide/remote/mobile)        | Ajan görevlerini takip edip yanıtlayın; önizleme                 |

## Performans

[freqtrade](https://github.com/freqtrade/freqtrade) projesinin açılması (Python, yaklaşık 770 dosya):

|                              | OpenIDEA | IntelliJ IDEA 2026.2.3 |
| ---------------------------- | -------: | ---------------------: |
| Proje penceresinin görünmesi |    0.9 s |                  3.1 s |
| Hazır (CPU durulmuş)         |    1.1 s |                 13.2 s |
| Bellek (tüm süreçler)        |   169 MB |                2011 MB |

Sıcak önbellekler, 5 çalıştırmanın ortancası, varsayılan ayarlar, Windows 11, 32 çekirdekli AMD, 62 GB RAM. IDEA, Python'u daha derinlemesine analiz eder; bu nedenle "hazır" olana kadar yapılan iş farklıdır. Yöntem ve betikler: [`perf/compare`](perf/compare).

## Lisans

[Apache 2.0](LICENSE). JetBrains ile bağlantılı değildir; IntelliJ IDEA, JetBrains s.r.o.'nun ticari markasıdır.
