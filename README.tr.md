# ueasy-idea

[English](README.md) · [简体中文](README.zh-CN.md) · Türkçe · [Русский](README.ru.md)

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · Türkçe · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><b>İndir</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">Web sitesi</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">Belgeler</a>
  &nbsp;·&nbsp;
  <a href="#performans-karşılaştırması">Performans</a>
  &nbsp;·&nbsp;
  <a href="#eklentiler">Eklentiler</a>
  &nbsp;·&nbsp;
  <a href="#topluluk">Topluluk</a>
</p>

Proje günlük kullanım ve sürekli geliştirme için yürütülmektedir.

## Geliştirme

Node.js 22.22.2 veya daha yeni bir 22.x sürümü, pnpm ve Rust araç zinciri gerekir.

```sh
corepack pnpm install
corepack pnpm tauri dev
```

## Performans karşılaştırması

[freqtrade](https://github.com/freqtrade/freqtrade) projesini (Python, ~770 dosya)
önbellekler hazırken açma, 5 çalıştırmanın ortancası:

|                              | OpenIDEA                | IntelliJ IDEA 2026.2.3 |
| ---------------------------- | ----------------------- | ---------------------- |
| Projeyle pencerenin açılması | **0,9 sn**              | 3,1 sn                 |
| Hazır (CPU sakinleşti)       | **1,1 sn**              | 13,2 sn                |
| Bellek (USS, tüm işlemler)   | **169 MB**              | 2011 MB                |
| Hazır olana kadar CPU süresi | **2,4 sn**              | 47,9 sn                |
| Boştayken CPU                | Bir çekirdeğin **%4**'ü | Bir çekirdeğin %7'si   |
| Kapanma                      | **0,3 sn**              | 5,9 sn                 |

`main` dalından derlenmiş bir OpenIDEA sürümü ve varsayılan ayar ve eklentilerle IDEA;
Windows 11, 32 çekirdekli AMD, 62 GB RAM.
IDEA, Python'u daha derinlemesine analiz eder; yani "hazır" iki tarafta aynı işi ifade etmez.
İkisi de dışarıdan, aynı yöntemle ölçüldü: kendi makinende ve projelerinde denemek için
[`perf/compare`](perf/compare) klasörüne bak.

## Eklentiler

Eklentiler; eylemler, kod tamamlama, hızlı düzeltmeler, araç pencereleri, özel editörler,
temalar, dosya simgeleri ve diller ekler. Korumalı (sandbox) WebAssembly bileşenleri olarak çalışırlar;
temalar, simge temaları ve diller için hiç kod yazmak gerekmez.

Eklentileri Ayarlar › Eklentiler (Settings › Plugins) bölümünden kur ya da
`openidea-plugin new` ile kendininkini başlat. Ayrıntılar için [OpenIDEA eklentisi yazmak](https://openidea.sh/en/plugins) sayfasına
bak. Eklenti API'si hâlâ önizleme aşamasında.

## Topluluk

- [Discord](https://discord.gg/AsZqMgxZm): sorular, geri bildirim ve sürüm haberleri.
- QQ grubu (grup numarası `959996167`), katılmak için kodu okut:

  <img src=".github/assets/qq-group-qr.png" alt="OpenIDEA QQ grubu QR kodu" width="200">

- WeChat grubu, katılmak için kodu okut:

  <img src=".github/assets/wechat-group-7.png" alt="WeChat grubu QR kodu" width="200">

- Katkıda bulunmak için: [CONTRIBUTING.md](CONTRIBUTING.md) ve [katkıcı belgeleri](https://openidea.sh/en/contribute/setup).

## Lisans

Apache-2.0 lisanslıdır. [LICENSE](LICENSE) ve [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) dosyalarına bakın.
