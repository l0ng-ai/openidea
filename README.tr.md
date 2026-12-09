# ueasy-idea

[English](README.md) · [简体中文](README.zh-CN.md) · Türkçe · [Русский](README.ru.md)

**Use + Easy** — günlük yazılım geliştirmeyi kolaylaştırmayı amaçlayan bir masaüstü IDE.

Ueasy IDEA; kod düzenleme, dil desteği, çalıştırma ve hata ayıklama, Git, terminal, veritabanı araçları ve HTTP istemcisini platformlar arası tek bir uygulamada bir araya getirir.

Proje günlük kullanım ve sürekli geliştirme için yürütülmektedir.

## Geliştirme

Node.js 22.22.2 veya daha yeni bir 22.x sürümü, pnpm ve Rust araç zinciri gerekir.

```sh
corepack pnpm install
corepack pnpm tauri dev
```

Ön yüz testleri: `corepack pnpm test`. Rust testleri: `cargo nextest run --workspace`.

## Lisans

Apache-2.0 lisanslıdır. [LICENSE](LICENSE) ve [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) dosyalarına bakın.
