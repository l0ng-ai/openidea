# OpenIDEA

**One IDE. Every Stack. Anywhere.**

Rust nüvəli, açıq mənbəli full-stack IDE. macOS, Windows və Linux üçün.

`Full-stack` `Çoxagentli iş` `Uzaqdan inkişaf` `Mobil` `Yüngül` `Plaginlər`

[Yüklə](https://github.com/l0ng-ai/openidea/releases/latest) · [Sənədlər](https://openidea.sh/en/introduction) · [Plaginlər](https://openidea.sh/plugins) · [Yol xəritəsi](https://openidea.sh/en/roadmap) · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [Русский](README.ru.md) · [Українська](README.uk.md) · [Türkçe](README.tr.md) · Azərbaycanca · [العربية](README.ar.md)

## Quraşdırma

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows, Linux və macOS quraşdırma paketləri: [GitHub Releases](https://github.com/l0ng-ai/openidea/releases/latest). x64 və arm64 dəstəklənir.

## Full-stack inkişaf

| Sahə                    | Texnologiyalar                                                     |
| ----------------------- | ------------------------------------------------------------------ |
| **Frontend**            | JavaScript, TypeScript, React, Vue, Angular, Svelte                |
| **Backend**             | Java, Kotlin, Go, Python, C#, PHP, Ruby, Rust                      |
| **Mobil tətbiqlər**     | Android, Jetpack Compose, Flutter, Swift                           |
| **Verilənlər bazaları** | PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, MongoDB |

- **Kod analizi** · [60+ dil](https://openidea.sh/en/languages/index) üçün tamamlama, naviqasiya, refaktorinq və yoxlamalar; dəstək səviyyəsi dildən asılıdır
- **Endpoint indeksi** · HTTP metodu və yola görə emaledicini tapmaq, marşrutdan sorğu yaratmaq
- **İşə salma və sazlama** · Dayanma nöqtələri, testlər, əhatə və profilləmə
- **Verilənlər alətləri** · SQL tamamlama, verilənlərin redaktəsi, sorğu planları, ER diaqramları və mənbələrarası birləşdirmə
- **Mühəndislik alətləri** · Git, GitHub pull request, terminal, HTTP klienti və Docker

## Çoxagentli iş

Claude Code, Codex, Gemini CLI, GitHub Copilot, Cursor daxil olmaqla 20-yə yaxın [agent](https://openidea.sh/en/guide/agents) daxili dəstəklənir; digərləri [ACP](https://agentclientprotocol.com) ilə qoşulur. Mövcud hesablarınız istifadə olunur, modellər təkrar satılmır.

**Təşkil**

- **Swarm** · Koordinator işi bölür, paylayır, yoxlayır və birləşdirir; eyni anda ən çox 8 üzv
- **Qarışıq komandalar** · Müxtəlif agentlər, modellər və düşünmə səviyyələri; üzvlər bir neçə SSH hostunda işləyə bilər
- **Müqayisə** · Eyni tapşırıq üçün ən çox 8 paralel həll və qiymətləndirməyə kömək edən hakim agent
- **Avtomatlaşdırma** · Lokal və ya uzaq hostda cron, birdəfəlik və təkrarlanan tapşırıqlar

**Nəzarət**

- **İzolyasiya** · Tapşırıq üçün ayrıca Git worktree
- **Yoxlama** · Tapşırıq, növbə və ya fraqment üzrə dəyişikliklər; hər fraqmenti saxlamaq və ya geri almaq olar
- **Geri qaytarma** · İstənilən mesaja qayıtmaq və agentin ondan sonra dəyişdiyi faylları bərpa etmək
- **Ötürmə** · Eyni söhbətdə agenti dəyişmək və konteksti ötürmək

**İdarəetmə**

- **Resurslar** · Bacarıqlar, yaddaş, plaginlər və model provayderləri bir yerdə
- **Müşahidə** · Tokenlər, vaxt və alət çağırışları; OpenTelemetry ixracı

## Uzaqdan inkişaf

İndeksləmə, dil serverləri, yığma, sazlama və agentlər layihənin yerləşdiyi hostda işləyir.

- **Qoşulma** · [SSH](https://openidea.sh/en/guide/remote/ssh), WSL, [dev konteynerlər](https://openidea.sh/en/guide/remote/containers) və [P2P](https://openidea.sh/en/guide/remote/p2p)
- **Davamlı sessiyalar** · Bağlantı kəsildikdən sonra terminallar, işə salmalar və agentlər standart olaraq davam edir
- **İşin davamı** · Başqa kompüterdən eyni layihəyə və sessiyalara yenidən qoşulmaq

## Mobil

[iOS və Android klientləri](https://openidea.sh/en/guide/remote/mobile), ilkin baxış versiyası.

- **Sinxronizasiya** · Kompüterdəki layihələr, terminallar, agent tapşırıqları və saxlanmamış dəyişikliklər
- **Cavablandırma** · Gedişatı izləmək, icazə sorğularını cavablandırmaq və tapşırıq yaratmaq
- **Birbaşa qoşulma** · Kompüter açıq olmadan P2P və ya SSH ilə uzaq hosta giriş

## Performans

| Layihə pəncərəsi | Layihə hazırdır | Yaddaş | Çıxış |
| ---------------: | --------------: | -----: | ----: |
|            0.9 s |           1.1 s | 169 MB | 0.3 s |

<sub>[freqtrade](https://github.com/freqtrade/freqtrade), təxminən 770 fayl; keş hazır, 5 işə salmanın medianı; Windows 11, 32 nüvəli AMD, 62 GB RAM; yaddaş bütün proseslərin cəmidir. [Metod](perf/compare)</sub>

## Plaginlər

- **Genişləndirmə** · Dillər, freymvorklar, alət pəncərələri, redaktorlar, verilənlər mənbələri və temalar
- **İzolyasiya** · WebAssembly sandbox, açıq icazələr, tələb əsasında yükləmə
- **Hazırlama** · Rust SDK və `openidea-plugin` CLI; API ilkin baxış mərhələsindədir

[Plaginlərə bax](https://openidea.sh/plugins) · [Plagin hazırla](https://openidea.sh/en/plugins/quickstart)

## İcma

[Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)

## Lisenziya

[Apache 2.0](LICENSE). Üçüncü tərəf resursları [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) faylındadır.
