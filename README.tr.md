# OpenIDEA

**One IDE. Every Stack. Anywhere.**

Rust çekirdekli, açık kaynaklı full-stack IDE. macOS, Windows ve Linux için.

`Full-stack` `Çoklu ajan` `Uzak geliştirme` `Mobil` `Hafif` `Eklentiler`

[İndir](https://github.com/l0ng-ai/openidea/releases/latest) · [Belgeler](https://openidea.sh/en/introduction) · [Eklentiler](https://openidea.sh/plugins) · [Yol haritası](https://openidea.sh/en/roadmap) · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [Русский](README.ru.md) · [Українська](README.uk.md) · Türkçe · [Azərbaycanca](README.az.md) · [العربية](README.ar.md)

## Kurulum

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows, Linux ve macOS kurulum paketleri: [GitHub Releases](https://github.com/l0ng-ai/openidea/releases/latest). x64 ve arm64 desteklenir.

## Full-stack geliştirme

| Alan                  | Teknolojiler                                                       |
| --------------------- | ------------------------------------------------------------------ |
| **Ön uç**             | JavaScript, TypeScript, React, Vue, Angular, Svelte                |
| **Arka uç**           | Java, Kotlin, Go, Python, C#, PHP, Ruby, Rust                      |
| **Mobil uygulamalar** | Android, Jetpack Compose, Flutter, Swift                           |
| **Veritabanları**     | PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, MongoDB |

- **Kod zekâsı** · [60+ dil](https://openidea.sh/en/languages/index) için tamamlama, gezinme, yeniden düzenleme ve denetimler; destek düzeyi dile göre değişir
- **Uç nokta dizini** · HTTP metodu ve yola göre işleyiciyi bulma, rotadan istek oluşturma
- **Çalıştırma ve hata ayıklama** · Kesme noktaları, testler, kapsam ve profil çıkarma
- **Veri araçları** · SQL tamamlama, veri düzenleme, sorgu planları, ER diyagramları ve veri kaynakları arası birleştirme
- **Geliştirme araçları** · Git, GitHub pull request, terminal, HTTP istemcisi ve Docker

## Çoklu ajan iş akışları

Claude Code, Codex, Gemini CLI, GitHub Copilot, Cursor dahil 20’ye yakın [ajan](https://openidea.sh/en/guide/agents) yerleşik olarak desteklenir; diğerleri [ACP](https://agentclientprotocol.com) ile bağlanır. Mevcut hesaplarınız kullanılır, model satışı yapılmaz.

**Düzenleme**

- **Swarm** · Koordinatör işi böler, dağıtır, inceler ve birleştirir; aynı anda en fazla 8 üye
- **Karma ekipler** · Farklı ajanlar, modeller ve akıl yürütme düzeyleri; üyeler birden çok SSH sunucusunda çalışabilir
- **Karşılaştırma** · Aynı görev için en fazla 8 paralel çözüm ve değerlendirmeye yardımcı bir hakem ajan
- **Otomasyon** · Yerelde veya uzak sunucuda cron, tek seferlik ve yinelenen görevler

**Denetim**

- **Yalıtım** · Görev için ayrı bir Git worktree
- **İnceleme** · Göreve, tura veya parçaya göre değişiklikler; her parça ayrı ayrı tutulabilir ya da geri alınabilir
- **Geri alma** · Herhangi bir mesaja dönme ve ajanın sonrasında değiştirdiği dosyaları geri yükleme
- **Devretme** · Aynı konuşmada ajan değiştirme ve bağlamı aktarma

**Yönetim**

- **Kaynaklar** · Beceriler, bellek, eklentiler ve model sağlayıcıları tek yerde
- **Gözlemlenebilirlik** · Token, süre ve araç çağrıları; OpenTelemetry dışa aktarımı

## Uzak geliştirme

Dizin oluşturma, dil sunucuları, derleme, hata ayıklama ve ajanlar projenin bulunduğu sunucuda çalışır.

- **Bağlantı** · [SSH](https://openidea.sh/en/guide/remote/ssh), WSL, [geliştirme konteynerleri](https://openidea.sh/en/guide/remote/containers) ve [P2P](https://openidea.sh/en/guide/remote/p2p)
- **Kalıcı oturumlar** · Bağlantı kesildiğinde terminaller, çalıştırmalar ve ajanlar varsayılan olarak devam eder
- **Süreklilik** · Başka bir bilgisayardan aynı projeye ve oturumlara yeniden bağlanma

## Mobil

[iOS ve Android istemcileri](https://openidea.sh/en/guide/remote/mobile), önizleme sürümü.

- **Eşitleme** · Masaüstündeki projeler, terminaller, ajan görevleri ve kaydedilmemiş değişiklikler
- **Yanıtlama** · İlerlemeyi izleme, izin isteklerini yanıtlama ve görev başlatma
- **Doğrudan bağlantı** · Masaüstü açık olmadan P2P veya SSH ile uzak sunucuya erişim

## Performans

| Proje penceresi | Proje hazır | Bellek | Çıkış |
| --------------: | ----------: | -----: | ----: |
|           0.9 s |       1.1 s | 169 MB | 0.3 s |

<sub>[freqtrade](https://github.com/freqtrade/freqtrade), yaklaşık 770 dosya; önbellek hazır, 5 çalıştırmanın medyanı; Windows 11, 32 çekirdekli AMD, 62 GB RAM; bellek tüm süreçlerin toplamıdır. [Yöntem](perf/compare)</sub>

## Eklentiler

- **Genişletme** · Diller, çatılar, araç pencereleri, düzenleyiciler, veri kaynakları ve temalar
- **Yalıtım** · WebAssembly korumalı alanı, açık izinler, gerektiğinde yükleme
- **Geliştirme** · Rust SDK ve `openidea-plugin` CLI; API önizleme aşamasında

[Eklentilere göz at](https://openidea.sh/plugins) · [Eklenti geliştir](https://openidea.sh/en/plugins/quickstart)

## Topluluk

[Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)

## Lisans

[Apache 2.0](LICENSE). Üçüncü taraf kaynaklar için [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) dosyasına bakın.
