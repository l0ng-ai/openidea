<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="56">
  </picture>
</p>

<p align="center">
  IDE ที่คุณคุ้นเคย สร้างขึ้นใหม่ด้วย Rust
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a> · ไทย
</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><b>ดาวน์โหลด</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/th">เว็บไซต์</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/th/introduction">เอกสาร</a>
  &nbsp;·&nbsp;
  <a href="#ผลการทดสอบประสิทธิภาพ">ประสิทธิภาพ</a>
  &nbsp;·&nbsp;
  <a href="#ปลั๊กอิน">ปลั๊กอิน</a>
  &nbsp;·&nbsp;
  <a href="#ชุมชน">ชุมชน</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

OpenIDEA นำแนวทางการทำงานแบบ IntelliJ IDEA — ทั้งคีย์ลัด หน้าต่างเครื่องมือ (Tool Windows)
และพฤติกรรมการค้นหาทุกสิ่ง (Search Everywhere) — มาสู่แอปเนทีฟที่มีแกนหลักเป็น Rust

มีตัวแก้ไขโค้ด การวิเคราะห์โค้ดอัจฉริยะ ดีบักเกอร์ Git เทอร์มินัล ฐานข้อมูล และ HTTP Client
รองรับมากกว่า 60 ภาษา พร้อมบิลด์สำหรับ macOS, Windows และ Linux

บน macOS คุณสามารถติดตั้งผ่าน Homebrew ได้เช่นกัน:

```bash
brew install --cask l0ng-ai/tap/openidea
```

## ผู้สนับสนุน

<table>
  <tr>
    <td width="180" align="center"><a href="https://openidea.hualong-ai.com/"><img src=".github/assets/hualong.png" alt="HuaLongAI" width="150"></a></td>
    <td>ขอขอบคุณ <strong>HuaLongAI</strong> ที่สนับสนุนโปรเจกต์นี้!<br>HuaLongAI คือบริการ API Relay ที่เสถียรและมีประสิทธิภาพสำหรับโมเดล Codex, DeepSeek และ Claude โดยเชื่อมต่อตรง 100% จากแหล่งอย่างเป็นทางการ ไม่มีลดทอนคุณภาพโมเดล พร้อมค่า SLA เฉลี่ยสูงกว่า 99.2% คิดค่าบริการตามโทเค็นอย่างโปร่งใส ตรวจสอบได้ทีละบรรทัด และรองรับสัญญาองค์กรพร้อมใบกำกับภาษี <a href="https://openidea.hualong-ai.com/">สมัครผ่าน OpenIDEA เพื่อรับเครดิตฟรี $2</a></td>
  </tr>
</table>

## ผลการทดสอบประสิทธิภาพ

การเปิดโปรเจกต์ [freqtrade](https://github.com/freqtrade/freqtrade) (Python, ~770 ไฟล์)
โดยมีแคชพร้อมใช้งาน ค่ามัธยฐานจากการรัน 5 ครั้ง:

|                            | OpenIDEA          | IntelliJ IDEA 2026.2.3 |
| -------------------------- | ----------------- | ---------------------- |
| หน้าต่างพร้อมโปรเจกต์          | **0.9 วิ**         | 3.1 วิ                  |
| พร้อมใช้งาน (CPU นิ่ง)         | **1.1 วิ**         | 13.2 วิ                 |
| หน่วยความจำ (USS, ทุกโพรเซส) | **169 MB**        | 2011 MB                |
| เวลา CPU จนกว่าจะพร้อมใช้งาน  | **2.4 วิ**         | 47.9 วิ                 |
| CPU ขณะว่าง (Idle)          | **4 %** ของ 1 คอร์ | 7 % ของ 1 คอร์          |
| ปิดโปรแกรม                  | **0.3 วิ**         | 5.9 วิ                  |

ทดสอบด้วย Release Build ของ OpenIDEA จาก `main` และ IDEA ที่ใช้การตั้งค่าและปลั๊กอินเริ่มต้น บน
Windows 11, AMD 32-core, RAM 62 GB
IDEA วิเคราะห์ Python เชิงลึกกว่า ดังนั้นคำว่า "พร้อมใช้งาน" จึงไม่ได้หมายถึงปริมาณงานที่เท่ากันทั้งสองฝั่ง ทั้งสองโปรแกรมถูกวัดผลจากภายนอกด้วยวิธีเดียวกัน: ดูที่ [`perf/compare`](perf/compare) เพื่อรันทดสอบบนเครื่องและโปรเจกต์ของคุณเอง

## ปลั๊กอิน

ปลั๊กอินช่วยเพิ่ม Action, การเติมโค้ดอัตโนมัติ, Quick Fix, หน้าต่างเครื่องมือ, ตัวแก้ไขโค้ดแบบกำหนดเอง,
ธีม, ไอคอนไฟล์ และภาษาต่าง ๆ โดยทำงานเป็นคอมโพเนนต์ WebAssembly ในแซนด์บ็อกซ์
สำหรับธีม ชุดไอคอน และภาษา ไม่จำเป็นต้องเขียนโค้ดเลย

ติดตั้งได้จาก Settings › Plugins หรือเริ่มต้นสร้างของคุณเองด้วยคำสั่ง
`openidea-plugin new` — ดูเพิ่มเติมที่ [การเขียนปลั๊กอิน OpenIDEA](https://openidea.sh/th/plugins)
ทั้งนี้ Plugin API ยังอยู่ในขั้นทดลอง (Preview)

## ชุมชน

- [Discord](https://discord.gg/AsZqMgxZm) — ถามคำถาม ส่งข้อเสนอแนะ และติดตามข่าวการอัปเดต
- กลุ่ม QQ (ID `959996167`) — สแกนเพื่อเข้าร่วม:

  <img src=".github/assets/qq-group-qr.png" alt="คิวอาร์โค้ดกลุ่ม QQ ของ OpenIDEA" width="200">

- กลุ่ม WeChat — สแกนเพื่อเข้าร่วม:

  <img src=".github/assets/wechat-group-7.png" alt="คิวอาร์โค้ดกลุ่ม WeChat" width="200">

- การร่วมพัฒนา: ดูที่ [CONTRIBUTING.md](CONTRIBUTING.md) และ [เอกสารสำหรับผู้ร่วมพัฒนา](https://openidea.sh/th/contribute/setup)

## สัญญาอนุญาต

[Apache 2.0](LICENSE) แอสเซตของบุคคลที่สามที่รวมมาด้วยแสดงรายการไว้ใน [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md)

<sub>ไม่มีส่วนเกี่ยวข้องกับ JetBrains และ IntelliJ IDEA เป็นเครื่องหมายการค้าของ JetBrains s.r.o.</sub>
