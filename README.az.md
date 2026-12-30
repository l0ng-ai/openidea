<p align="center">
  <a href="https://openidea.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
      <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="80">
    </picture>
  </a>
</p>

<h3 align="center">One IDE. Every Stack. Anywhere.</h3>

<p align="center">İstənilən texnologiya və istənilən maşın üçün açıq mənbəli full-stack IDE.</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><img src="https://img.shields.io/github/v/release/l0ng-ai/openidea?style=flat-square" alt="Release"></a>
  <a href="https://discord.gg/AsZqMgxZm"><img src="https://img.shields.io/badge/Discord-5865F2?style=flat-square&amp;logo=discord&amp;logoColor=white" alt="Discord"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square" alt="Apache 2.0"></a>
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest">Yüklə</a> ·
  <a href="https://openidea.sh/en/introduction">Sənədlər</a> ·
  <a href="https://openidea.sh/plugins">Plaginlər</a> ·
  <a href="https://openidea.sh/en/roadmap">Yol xəritəsi</a>
</p>

<p align="center">
  <sub><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · <a href="README.tr.md">Türkçe</a> · Azərbaycanca · <a href="README.ar.md">العربية</a></sub>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

OpenIDEA Rust nüvəli full-stack IDE-dir. Frontend, backend, mobil tətbiq və SQL bir pəncərədə yazılır. İşi kod agentləri komandasına tapşırın, layihəni uzaq maşında saxlayın və telefonunuzdan izləyin. macOS, Windows və Linux-da işləyir.

## Quraşdırma

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

Windows, Linux və macOS quraşdırma paketlərini [son buraxılışdan](https://github.com/l0ng-ai/openidea/releases/latest) yükləyin; hər platforma üçün x64 və arm64 yığmaları var. IntelliJ IDEA, VS Code, Eclipse və Vim düymə sxemləri daxildir, [parametrlərinizi də idxal edə bilərsiniz](https://openidea.sh/en/guide/migrate).

## Full-stack inkişaf

Search Everywhere-ə `POST /api/users` yazın və sorğunu emal edən metod açılsın. Spring, FastAPI, Django, Laravel, ASP.NET Core, Express, NestJS və Go dəstəklənir. Marşrutdan sorğu yaradın, dayanma nöqtəsində durun, sonra yazılan sətrə baxın.

Verilənlər bazası klienti SQL-i sxeminizə görə tamamlayır və nəticələri yerində redaktə etməyə imkan verir. Bir `SELECT` PostgreSQL, ClickHouse və SQLite cədvəllərini birləşdirə bilər:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/db-dark.webp">
    <img src=".github/assets/readme/db-light.webp" alt="Üç verilənlər bazasının cədvəllərini birləşdirən sorğu və nəticələri" width="100%">
  </picture>
</p>

<table>
  <tr>
    <th align="left">Frontend</th>
    <td>TypeScript, React, Vue, Angular, Svelte, Next.js, Astro</td>
  </tr>
  <tr>
    <th align="left">Backend</th>
    <td>Java, Kotlin, Go, Python, C#, PHP, Ruby, Rust, C++</td>
  </tr>
  <tr>
    <th align="left">Mobil tətbiqlər</th>
    <td>Compose önizləməsi ilə Android, hot reload ilə Flutter, Swift</td>
  </tr>
  <tr>
    <th align="left">Verilənlər bazaları</th>
    <td>PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, MongoDB</td>
  </tr>
</table>

Refaktorinq, testlər, əhatə, profilləmə, Git, GitHub pull request-ləri və Docker daxildir. 60-dan çox dil dəstəklənir; [hər dilin imkanlarına baxın](https://openidea.sh/en/languages/index).

## Kod agentləri

Artıq abunə olduğunuz agentlərdən istifadə edin. Claude Code, Codex, Gemini CLI, GitHub Copilot, Cursor və başqaları daxil olmaqla 20-yə yaxın agent dərhal işləyir; [ACP](https://agentclientprotocol.com) dəstəkləyən istənilən agent əlavə oluna bilər. OpenIDEA onları öz hesablarınızla işə salır.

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

### Böyük tapşırığı Swarm-a verin

Məqsədi koordinatora izah edin. O, işi bölür, eyni anda ən çox səkkiz agentə tapşırıq verir və budaqlarını yoxlamadan sonra birləşdirir. Üzvlər müxtəlif agentlər və modellər ola bilər, SSH ilə başqa maşınlarda da işləyə bilər. [Swarm bələdçisi](https://openidea.sh/en/guide/agents#swarms)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/swarm-dark.webp">
    <img src=".github/assets/readme/swarm-light.webp" alt="Açıq tapşırıqlar, icraçılar və yoxlama vəziyyəti ilə Swarm" width="100%">
  </picture>
</p>

### Modelləri eyni tapşırıqda müqayisə edin

Bir sorğunu ən çox səkkiz modelə göndərin; hər biri öz Git worktree-sində işləyir. Hakim agent testlər, yığma və lint daxil olmaqla nəticələri müqayisə edir. Bəyəndiyinizi qəbul edin, fikrinizi dəyişsəniz geri qaytarın.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/compare-dark.webp">
    <img src=".github/assets/readme/compare-light.webp" alt="Bir tapşırığın üç həllini müqayisə edən qiymət kartı" width="100%">
  </picture>
</p>

### Qərar sizindir

- **Tapşırıq, növbə və ya ayrıca dəyişiklik üzrə yoxlayın.** Diff sətirlərinə şərh yazıb agentə geri göndərin.
- **İstənilən mesaja qayıdın.** Agentin ondan sonra dəyişdiyi fayllar da bərpa olunur.
- **Yarı yolda agenti dəyişin.** Claude Code ilə başlayın, Codex ilə davam edin, söhbət qalsın. Terminalda başlanan sessiyaları idxal etmək olar.
- **Gündəlik işləri planlaşdırın.** Sorğunu cron ilə hər səhər öz kompüterinizdə və ya uzaq hostda, bulud xidməti olmadan işə salın.
- **Tokenlərin hara getdiyini görün.** Hər növbənin istifadəsinə, vaxtına və alət çağırışlarına baxın və ya OpenTelemetry izləri kimi ixrac edin.

## Uzaqdan inkişaf

Layihəni [SSH](https://openidea.sh/en/guide/remote/ssh) ilə, WSL-də, [dev konteynerdə](https://openidea.sh/en/guide/remote/containers) və ya VPN tələb etməyən [P2P bağlantı](https://openidea.sh/en/guide/remote/p2p) ilə açın. İndeksləmə, dil serverləri, yığmalar və agentlər kodun yanında işləyir. Noutbuku bağlayın, onlar davam edəcək; başqa kompüterdən eyni terminallara və sessiyalara qoşulun.

## Telefonunuzda

[iOS və ya Android tətbiqini](https://openidea.sh/en/guide/remote/mobile) kompüterinizə qoşmaq üçün kodu skan edin. Saxlanmamış dəyişikliklər daxil olmaqla eyni layihəni, terminalları və agentləri görürsünüz. Əmri təsdiqləyin, suala cavab verin və ya yeni tapşırıq başladın. Kompüter söndürüləndə telefon birbaşa uzaq serverə də qoşula bilər. Tətbiqlər ilkin baxış mərhələsindədir.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/mobile-dark.webp">
    <img src=".github/assets/readme/mobile-light.webp" alt="Tapşırıq siyahısını, əmr təsdiqini və agentin sualını göstərən telefon tətbiqi" width="88%">
  </picture>
</p>

## Performans

Təxminən 770 fayllı Python layihəsi [freqtrade](https://github.com/freqtrade/freqtrade) açılanda:

| Pəncərə görünür | İşə hazırdır | Yaddaş, bütün proseslər |   Çıxış   |
| :-------------: | :----------: | :---------------------: | :-------: |
|    **0.9 s**    |  **1.1 s**   |       **169 MB**        | **0.3 s** |

Hazır keşlə 5 işə salmanın medianı; Windows 11, 32 nüvəli AMD, 62 GB RAM. [Testi özünüz işə salın](perf/compare).

## Plaginlər

Dil dəstəyi, freymvorklar, alət pəncərələri, verilənlər bazaları və temaları [mağazadan](https://openidea.sh/plugins) quraşdırın. Plaginlər WebAssembly sandbox-da işləyir və yalnız icazə verdiklərinizdən istifadə edə bilir. Özünüz yazmaq üçün [Rust SDK başlanğıcından](https://openidea.sh/en/plugins/quickstart) başlayın. Plagin API-si ilkin baxış mərhələsindədir.

## İcma

Sual və rəylərinizi [Discord](https://discord.gg/AsZqMgxZm)-da paylaşın, inkişafı [X](https://x.com/l0ng_ai)-də izləyin.

## Lisenziya

OpenIDEA [Apache License 2.0](LICENSE) ilə yayılır. Üçüncü tərəf resursları [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) faylındadır.
