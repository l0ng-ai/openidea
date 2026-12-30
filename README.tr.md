<p align="center">
  <a href="https://openidea.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
      <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="80">
    </picture>
  </a>
</p>

<h3 align="center">One IDE. Every Stack. Anywhere.</h3>

<p align="center">Her teknoloji ve her makine için açık kaynaklı full-stack IDE.</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><img src="https://img.shields.io/github/v/release/l0ng-ai/openidea?style=flat-square" alt="Release"></a>
  <a href="https://discord.gg/AsZqMgxZm"><img src="https://img.shields.io/badge/Discord-5865F2?style=flat-square&amp;logo=discord&amp;logoColor=white" alt="Discord"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square" alt="Apache 2.0"></a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest">İndir</a> ·
  <a href="https://openidea.sh/en/introduction">Belgeler</a> ·
  <a href="https://openidea.sh/plugins">Eklentiler</a> ·
  <a href="https://openidea.sh/en/roadmap">Yol haritası</a>
</p>

<p align="center">
  <sub><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · Türkçe · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ar.md">العربية</a></sub>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

OpenIDEA, Rust çekirdekli bir full-stack IDE’dir. Ön ucu, arka ucu, mobil uygulamayı ve SQL’i tek pencerede yazın. İşi bir kodlama ajanı ekibine verin, projeyi uzak bir makinede tutun ve telefonunuzdan takip edin. macOS, Windows ve Linux’ta çalışır.

## Kurulum

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows, Linux ve macOS kurulum paketlerini [son sürümden](https://github.com/l0ng-ai/openidea/releases/latest) indirebilirsiniz; her platform için x64 ve arm64 derlemeleri vardır. IntelliJ IDEA, VS Code, Eclipse ve Vim tuş haritaları yerleşiktir, [ayarlarınızı da içe aktarabilirsiniz](https://openidea.sh/en/guide/migrate).

## Full-stack geliştirme

Search Everywhere’e `POST /api/users` yazın, isteği işleyen metot açılsın. Spring, FastAPI, Django, Laravel, ASP.NET Core, Express, NestJS ve Go desteklenir. Rotadan bir istek oluşturun, kesme noktasında durun, sonra yazılan satıra bakın.

Veritabanı istemcisi SQL’i şemanıza göre tamamlar ve sonuçları yerinde düzenlemenizi sağlar. Tek bir `SELECT`, PostgreSQL, ClickHouse ve SQLite’taki tabloları birleştirebilir:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/db-dark.webp">
    <img src=".github/assets/readme/db-light.webp" alt="Üç veritabanındaki tabloları birleştiren bir sorgu ve sonuçları" width="100%">
  </picture>
</p>

<table>
  <tr>
    <th align="left">Ön uç</th>
    <td>TypeScript, React, Vue, Angular, Svelte, Next.js, Astro</td>
  </tr>
  <tr>
    <th align="left">Arka uç</th>
    <td>Java, Kotlin, Go, Python, C#, PHP, Ruby, Rust, C++</td>
  </tr>
  <tr>
    <th align="left">Mobil uygulamalar</th>
    <td>Compose önizlemeli Android, hot reload destekli Flutter, Swift</td>
  </tr>
  <tr>
    <th align="left">Veritabanları</th>
    <td>PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, MongoDB</td>
  </tr>
</table>

Yeniden düzenleme, testler, kapsam, profil çıkarma, Git, GitHub pull request’leri ve Docker yerleşik gelir. 60’tan fazla dil desteklenir; [her dilin sunduklarına bakın](https://openidea.sh/en/languages/index).

## Kodlama ajanları

Zaten abone olduğunuz ajanları kullanın. Claude Code, Codex, Gemini CLI, GitHub Copilot, Cursor ve diğerleri dahil 20’ye yakın ajan hazır gelir; [ACP](https://agentclientprotocol.com) destekleyen her ajan eklenebilir. OpenIDEA bunları kendi hesaplarınızla çalıştırır.

<p align="center">
  <img src="src/ui/openidea/agents/claude.svg" width="26" height="26" alt="Claude Code" title="Claude Code"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/codex_dark.svg"><img src="src/ui/openidea/agents/codex.svg" width="26" height="26" alt="Codex" title="Codex"></picture> &nbsp;&nbsp;
  <img src="src/ui/openidea/agents/gemini.svg" width="26" height="26" alt="Gemini CLI" title="Gemini CLI"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/copilot_dark.svg"><img src="src/ui/openidea/agents/copilot.svg" width="26" height="26" alt="GitHub Copilot" title="GitHub Copilot"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/cursor_dark.svg"><img src="src/ui/openidea/agents/cursor.svg" width="26" height="26" alt="Cursor" title="Cursor"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/antigravity-acp_dark.svg"><img src="src/ui/openidea/agents/antigravity-acp.svg" width="26" height="26" alt="Antigravity" title="Antigravity"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/opencode_dark.svg"><img src="src/ui/openidea/agents/opencode.svg" width="26" height="26" alt="OpenCode" title="OpenCode"></picture> &nbsp;&nbsp;
  <img src="src/ui/openidea/agents/qwen.svg" width="26" height="26" alt="Qwen Code" title="Qwen Code"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/kimi_dark.svg"><img src="src/ui/openidea/agents/kimi.svg" width="26" height="26" alt="Kimi CLI" title="Kimi CLI"></picture> &nbsp;&nbsp;
  <img src="src/ui/openidea/agents/kiro.svg" width="26" height="26" alt="Kiro" title="Kiro"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/goose_dark.svg"><img src="src/ui/openidea/agents/goose.svg" width="26" height="26" alt="Goose" title="Goose"></picture> &nbsp;&nbsp;
  <img src="src/ui/openidea/agents/vibe.svg" width="26" height="26" alt="Mistral Vibe" title="Mistral Vibe"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/qoder_dark.svg"><img src="src/ui/openidea/agents/qoder.svg" width="26" height="26" alt="Qoder" title="Qoder"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/trae_dark.svg"><img src="src/ui/openidea/agents/trae.svg" width="26" height="26" alt="TRAE" title="TRAE"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/codebuddy-code_dark.svg"><img src="src/ui/openidea/agents/codebuddy-code.svg" width="26" height="26" alt="CodeBuddy" title="CodeBuddy"></picture>
</p>

### Büyük bir görevi Swarm’a verin

Hedefi koordinatöre anlatın. İşi böler, aynı anda en fazla sekiz ajanı görevlendirir ve dallarını incelemeden sonra birleştirir. Üyeler farklı ajanlar ve modeller olabilir, SSH ile başka makinelerde de çalışabilir. [Swarm kılavuzu](https://openidea.sh/en/guide/agents#swarms)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/swarm-dark.webp">
    <img src=".github/assets/readme/swarm-light.webp" alt="Açık görevleri, sorumluları ve inceleme durumlarıyla bir Swarm" width="100%">
  </picture>
</p>

### Modelleri aynı görevde karşılaştırın

Bir istemi en fazla sekiz modele gönderin; her biri kendi Git worktree’sinde çalışır. Hakem ajan testler, derleme ve lint dahil sonuçları karşılaştırır. Beğendiğinizi kabul edin, fikriniz değişirse geri alın.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/compare-dark.webp">
    <img src=".github/assets/readme/compare-light.webp" alt="Bir görev için üç çözümü karşılaştıran puan kartı" width="100%">
  </picture>
</p>

### Karar sizde kalır

- **Göreve, tura veya tek değişikliğe göre inceleyin.** Diff satırlarına yorum yazıp ajana geri gönderin.
- **Herhangi bir mesaja dönün.** Ajanın sonrasında değiştirdiği dosyalar da geri yüklenir.
- **Yarı yolda ajan değiştirin.** Claude Code ile başlayıp Codex ile sürdürün, konuşma korunsun. Terminalde başlayan oturumlar içe aktarılabilir.
- **Rutin işleri zamanlayın.** Bir istemi cron ile her sabah kendi bilgisayarınızda veya uzak bir sunucuda, bulut hizmeti olmadan çalıştırın.
- **Token’ların nereye gittiğini görün.** Her turun kullanımını, süresini ve araç çağrılarını inceleyin veya OpenTelemetry izleri olarak dışa aktarın.

## Uzak geliştirme

Projeyi [SSH](https://openidea.sh/en/guide/remote/ssh) üzerinden, WSL’de, bir [geliştirme konteynerinde](https://openidea.sh/en/guide/remote/containers) veya VPN gerektirmeyen bir [eşler arası bağlantıyla](https://openidea.sh/en/guide/remote/p2p) açın. Dizin oluşturma, dil sunucuları, derlemeler ve ajanlar kodun yanında çalışır. Dizüstünüzü kapatın, çalışmaya devam ederler; başka bir bilgisayardan aynı terminallere ve oturumlara bağlanın.

## Telefonunuzda

[iOS veya Android uygulamasını](https://openidea.sh/en/guide/remote/mobile) bilgisayarınıza bağlamak için kodu tarayın. Kaydedilmemiş değişiklikler dahil aynı projeyi, terminalleri ve ajanları görürsünüz. Bir komutu onaylayın, bir soruyu yanıtlayın veya yeni görev başlatın. Bilgisayarınız kapalıyken telefon doğrudan uzak sunucuya da bağlanabilir. Uygulamalar önizleme aşamasındadır.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/mobile-dark.webp">
    <img src=".github/assets/readme/mobile-light.webp" alt="Görev listesini, komut onayını ve ajanın sorusunu gösteren telefon uygulaması" width="88%">
  </picture>
</p>

## Performans

Yaklaşık 770 dosyalı bir Python projesi olan [freqtrade](https://github.com/freqtrade/freqtrade) açılırken:

| Pencere açılır | Çalışmaya hazır | Bellek, tüm süreçler |   Çıkış   |
| :------------: | :-------------: | :------------------: | :-------: |
|   **0.9 s**    |    **1.1 s**    |      **169 MB**      | **0.3 s** |

Hazır önbellekle 5 çalıştırmanın medyanı; Windows 11, 32 çekirdekli AMD, 62 GB RAM. [Testi kendiniz çalıştırın](perf/compare).

## Eklentiler

Dil desteği, çatılar, araç pencereleri, veritabanları ve temaları [mağazadan](https://openidea.sh/plugins) kurun. Eklentiler WebAssembly korumalı alanında çalışır ve yalnızca izin verdiklerinizi kullanabilir. Kendi eklentinizi yazmak için [Rust SDK başlangıç kılavuzuna](https://openidea.sh/en/plugins/quickstart) bakın. Eklenti API’si önizleme aşamasındadır.

## Topluluk

Soru ve geri bildirimleriniz için [Discord](https://discord.gg/AsZqMgxZm)’a katılın, geliştirmeyi [X](https://x.com/l0ng_ai) üzerinden izleyin.

## Lisans

OpenIDEA, [Apache License 2.0](LICENSE) ile yayımlanır. Birlikte gelen üçüncü taraf kaynaklar [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) dosyasındadır.
