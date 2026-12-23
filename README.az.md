<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="56">
  </picture>
</p>

<p align="center">
  Tanıdığınız IDE, Rust ilə yenidən qurulub.
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · Azərbaycanca · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a> · <a href="README.ar.md">العربية</a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><b>Yüklə</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">Vebsayt</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">Sənədlər</a>
  &nbsp;·&nbsp;
  <a href="#performans-müqayisəsi">Performans</a>
  &nbsp;·&nbsp;
  <a href="#plaginlər">Plaginlər</a>
  &nbsp;·&nbsp;
  <a href="#i%CC%87cma">İcma</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

OpenIDEA IntelliJ IDEA-dakı iş tərzini (klaviatura qısayollarını, alət pəncərələrini,
hər şeyi bir yerdən axtarmaq vərdişini) nüvəsi Rust ilə yazılmış nativ tətbiqə gətirir.

Redaktor, kod analizi, sazlayıcı (debugger), Git, terminal, verilənlər bazası və HTTP klientləri:
60-dan çox dil üçün. macOS, Windows və Linux üçün versiyaları var.

macOS-da Homebrew ilə də quraşdıra bilərsiniz:

```bash
brew install --cask l0ng-ai/tap/openidea
```

## Sponsorlar

<table>
  <tr>
    <td width="180" align="center"><a href="https://openidea.hualong-ai.com/"><img src=".github/assets/hualong.png" alt="HuaLongAI" width="150"></a></td>
    <td>Bu layihəyə sponsorluq etdiyi üçün <strong>HuaLongAI</strong>-a təşəkkür edirik!<br>HuaLongAI Codex, DeepSeek və Claude modelləri üçün stabil və səmərəli API ötürmə xidmətidir: rəsmi mənbələrə 100% birbaşa çıxış, keyfiyyəti azaldılmamış modellər və orta hesabla 99,2%-dən yuxarı SLA. Token səviyyəsində, sətir-sətir yoxlanıla bilən şəffaf hesablaşma, həmçinin korporativ müqavilə və hesab-fakturalar təqdim edir. <a href="https://openidea.hualong-ai.com/">OpenIDEA vasitəsilə qeydiyyatdan keçin və 2 ABŞ dolları həcmində pulsuz kredit qazanın.</a></td>
  </tr>
</table>

## Performans müqayisəsi

[freqtrade](https://github.com/freqtrade/freqtrade) layihəsinin (Python, ~770 fayl)
keşlər hazır olduqda açılması, 5 ölçmənin medianı:

|                                 | OpenIDEA             | IntelliJ IDEA 2026.2.3 |
| ------------------------------- | -------------------- | ---------------------- |
| Layihə ilə pəncərənin açılması  | **0,9 san**          | 3,1 san                |
| Hazır vəziyyət (CPU sakitləşib) | **1,1 san**          | 13,2 san               |
| Yaddaş (USS, bütün proseslər)   | **169 MB**           | 2011 MB                |
| Hazır olana qədər CPU vaxtı     | **2,4 san**          | 47,9 san               |
| Boş dayanarkən CPU              | Bir nüvənin **4%**-i | Bir nüvənin 7%-i       |
| Bağlanma                        | **0,3 san**          | 5,9 san                |

OpenIDEA-nın `main` budağından yığılmış buraxılış (release) versiyası və standart ayar və plaginlərlə IDEA;
Windows 11, 32 nüvəli AMD, 62 GB RAM.
IDEA Python kodunu daha dərindən analiz edir, ona görə də "hazır" hər iki tərəfdə eyni iş demək deyil.
Hər ikisi kənardan, eyni üsulla ölçülüb: öz kompüterinizdə və layihələrinizdə yoxlamaq üçün
[`perf/compare`](perf/compare) qovluğuna baxın.

## Plaginlər

Plaginlər əməliyyatlar, kod tamamlama, sürətli düzəlişlər, alət pəncərələri, xüsusi redaktorlar,
temalar, fayl ikonları və dillər əlavə edir. Onlar təcrid olunmuş (sandbox) WebAssembly komponentləri kimi işləyir;
temalar, ikon temaları və dillər üçün isə ümumiyyətlə kod yazmaq lazım deyil.

Plaginləri Ayarlar › Plaginlər (Settings › Plugins) bölməsindən quraşdırın və ya
`openidea-plugin new` ilə özünüzünkünü yaratmağa başlayın. Ətraflı məlumat üçün
[OpenIDEA plaginlərinin yazılması](https://openidea.sh/en/plugins) səhifəsinə baxın.
Plagin API-si hələ ilkin baxış (preview) mərhələsindədir.

## İcma

- [Discord](https://discord.gg/AsZqMgxZm): suallar, rəylər və yeni buraxılış xəbərləri.
- QQ qrupu (ID `959996167`), qoşulmaq üçün kodu skan edin:

  <img src=".github/assets/qq-group-qr.png" alt="OpenIDEA QQ qrupunun QR kodu" width="200">

- WeChat qrupu, qoşulmaq üçün kodu skan edin:

  <img src=".github/assets/wechat-group-9.png" alt="WeChat qrupunun QR kodu" width="200">

- Töhfə vermək üçün: [CONTRIBUTING.md](CONTRIBUTING.md) və [töhfəçilər üçün sənədlər](https://openidea.sh/en/contribute/setup).

## Lisenziya

[Apache 2.0](LICENSE). Tətbiqə daxil edilmiş üçüncü tərəf resursları [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md) faylında sadalanıb.

<sub>JetBrains ilə əlaqəsi yoxdur. IntelliJ IDEA JetBrains s.r.o. şirkətinin ticarət nişanıdır.</sub>
