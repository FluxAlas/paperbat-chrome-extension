# راهنمای نصب دائمی AlasPDF (based on Paperbat) — Permanent Installation Guide

این بسته کاملاً مستقل است و **نیازی به نصب Node.js، Git یا هیچ برنامه‌ی جانبی ندارد**.

> **چرا باید در پوشه‌ی دائمی نصب شود؟**
> مرورگر Google Chrome افزونه‌های خارج از Web Store را مستقیماً از مسیر پوشه‌ی آن‌ها می‌خواند. اگر افزونه را از پوشه‌ی موقت `Downloads` یا پوشه‌ی کد (`dist/`) بارگذاری کنید، با پاک شدن یا بیلد مجدد پوشه، افزونه از Chrome حذف می‌شود. اسکریپت‌های زیر افزونه را در یک **پوشه‌ی دائمی و ایمن سیستم** نصب می‌کنند و کلید شناسه (`afolfnaahenmljpglmaobbagpopjdded`) ثابت می‌ماند.

---

## نصب روی Linux (یک دستور)

1. فایل `.zip` را اکسترکت کنید و در پوشه‌ی استخراج‌شده ترمینال باز کنید:
   ```bash
   ./install-linux.sh
   ```
   *(افزونه به صورت دائمی در `~/.local/share/alaspdf/extension` نصب می‌شود.)*
2. در Google Chrome آدرس `chrome://extensions` را باز کنید.
3. اگر نسخه‌ی قدیمی‌تری از `Paperbat` یا `AlasPDF` (از پوشه‌ی `dist/`) وجود دارد، ابتدا روی **Remove** آن کلیک کنید تا تداخل شناسه پیش نیاید.
4. گزینه‌ی **Developer mode** (بالا سمت راست) را روشن کنید.
5. روی **Load unpacked** کلیک کنید و پوشه‌ی زیر را انتخاب کنید:
   ```
   ~/.local/share/alaspdf/extension
   ```
   *(در پنجره‌ی انتخاب فایل لینوکس برای دیدن پوشه‌ی مخفی `.local` می‌توانید کلید `Ctrl+H` را بزنید.)*
6. روی **Details** افزونه کلیک کنید و گزینه‌ی **Allow access to file URLs** را روشن کنید تا فایل‌های PDF روی سیستم شما نیز مستقیماً در AlasPDF باز شوند.
7. برای آپدیت‌های بعدی، فقط کافی است `./install-linux.sh` جدید را اجرا کنید و در `chrome://extensions` روی **Reload (↻)** بزنید.

---

## نصب روی Windows (یک کلیک / PowerShell)

1. فایل `.zip` را اکسترکت کنید.
2. روی `install-windows.ps1` راست‌کلیک کرده و **Run with PowerShell** را بزنید (یا در PowerShell اجرا کنید: `powershell -ExecutionPolicy Bypass -File .\install-windows.ps1`).
   *(افزونه به صورت دائمی در `%LOCALAPPDATA%\AlasPDF\extension` کپی می‌شود و مسیر آن خودکار در کلیپ‌بورد شما ذخیره می‌شود.)*
3. در Google Chrome به `chrome://extensions` بروید، **Developer mode** را روشن کنید، روی **Load unpacked** کلیک کرده و مسیر کپی‌شده را Paste کنید.
4. در بخش **Details** گزینه‌ی **Allow access to file URLs** را فعال کنید.

---

## نصب روی macOS

1. فایل `.zip` را اکسترکت کنید و در ترمینال اجرا کنید:
   ```bash
   ./install-macos.sh
   ```
2. در Chrome به `chrome://extensions` بروید، **Developer mode** را روشن کنید و از طریق **Load unpacked** پوشه‌ی زیر را انتخاب کنید:
   ```
   ~/Library/Application Support/AlasPDF/extension
   ```
3. در **Details** گزینه‌ی **Allow access to file URLs** را روشن کنید.

---

## English Quick Start (Linux / Windows / macOS)

1. Extract `AlasPDF-v0.1.0-alpha.1-chrome.zip`.
2. Run the permanent installer for your OS:
   - **Linux:** `./install-linux.sh` → installs to `~/.local/share/alaspdf/extension`
   - **macOS:** `./install-macos.sh` → installs to `~/Library/Application Support/AlasPDF/extension`
   - **Windows:** `powershell -ExecutionPolicy Bypass -File .\install-windows.ps1` → installs to `%LOCALAPPDATA%\AlasPDF\extension`
3. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the permanent folder printed by the installer.
4. Open **Details** and enable **Allow access to file URLs** to open local PDFs directly in AlasPDF.
5. Pin **AlasPDF (based on Paperbat)** to your Chrome toolbar. You can safely delete the downloaded `.zip` afterwards — AlasPDF runs permanently from its installed app-data folder with fixed Extension ID `afolfnaahenmljpglmaobbagpopjdded`.
