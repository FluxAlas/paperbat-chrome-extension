# AlasPDF (based on Paperbat) — Installation & Update Guide

This package is **100% standalone** — **no Node.js, Git, or external software required**.
Default UI language is **English** (switchable to **Persian / فارسی** anytime in the toolbar or popup).

---

## 1. First-Time Permanent Installation

> **Why use the installer script?**
> Google Chrome reads unpacked extensions directly from their folder on disk. If you load an extension from `Downloads` or a temporary build folder, deleting or moving that folder makes Chrome drop the extension on restart. The installers below place AlasPDF in a **permanent OS app-data folder** with a **fixed Extension ID (`afolfnaahenmljpglmaobbagpopjdded`)**, so it stays installed across Chrome restarts and OS reboots.

### Linux
1. Extract `AlasPDF-v*-chrome.zip`, open a terminal in the extracted folder, and run:
   ```bash
   ./install-linux.sh
   ```
   This installs AlasPDF permanently to `~/.local/share/alaspdf/extension` and saves the updater at `~/.local/share/alaspdf/update.sh`.
2. Open Google Chrome and navigate to `chrome://extensions`.
3. If an older duplicate `Paperbat` or `AlasPDF` card exists (from a previous `dist/` folder), click **Remove** on it first.
4. Toggle **Developer mode** ON (top-right).
5. Click **Load unpacked** and select:
   ```
   ~/.local/share/alaspdf/extension
   ```
   *(Press `Ctrl+H` in the Linux file chooser to show the hidden `.local` directory.)*
6. Click **Details** on **AlasPDF (based on Paperbat)** and enable **Allow access to file URLs** (so local `.pdf` files open directly in AlasPDF).
7. Click the Chrome toolbar puzzle icon and **Pin** AlasPDF. You can delete the downloaded `.zip` now.

### Windows
1. Extract `AlasPDF-v*-chrome.zip`.
2. Right-click `install-windows.ps1` → **Run with PowerShell** (or run in PowerShell):
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
   ```
   This installs AlasPDF permanently to `%LOCALAPPDATA%\AlasPDF\extension`, copies that path to your clipboard, and saves `%LOCALAPPDATA%\AlasPDF\update.ps1`.
3. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and paste the copied path.
4. Click **Details** → enable **Allow access to file URLs**.

### macOS
1. Extract `AlasPDF-v*-chrome.zip` and run in Terminal:
   ```bash
   ./install-macos.sh
   ```
   This installs AlasPDF to `~/Library/Application Support/AlasPDF/extension` and saves `~/Library/Application Support/AlasPDF/update.sh`.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `~/Library/Application Support/AlasPDF/extension`.
3. Click **Details** → enable **Allow access to file URLs**.

---

## 2. How to Update to Newer Versions

Because AlasPDF uses a **fixed permanent folder** and a **fixed Extension ID (`afolfnaahenmljpglmaobbagpopjdded`)**:
- You **never** need to click `Load unpacked` again.
- **All settings** (language, theme, pen width, stabilizer level, highlighter opacity, eraser mode) are preserved automatically.
- You can click **Check for updates** inside the AlasPDF toolbar popup anytime to check for newer releases.

### Option A — 1-Command Online Update (Automatic SHA-256 Verified)
- **Linux:**
  ```bash
  ~/.local/share/alaspdf/update.sh
  ```
- **macOS:**
  ```bash
  "$HOME/Library/Application Support/AlasPDF/update.sh"
  ```
- **Windows (PowerShell):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\AlasPDF\update.ps1"
  ```
*(Works automatically once the repository is public, or while private if authenticated via `gh` CLI or `GITHUB_TOKEN`.)*

### Option B — Offline Update (From a Downloaded `.zip` File)
If someone sends you a newer `AlasPDF-vX.Y.Z-chrome.zip` file:
- **Linux:** `~/.local/share/alaspdf/update.sh ~/Downloads/AlasPDF-vX.Y.Z-chrome.zip`
- **macOS:** `"$HOME/Library/Application Support/AlasPDF/update.sh" ~/Downloads/AlasPDF-vX.Y.Z-chrome.zip`
- **Windows:** `powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\AlasPDF\update.ps1" -ZipPath "$env:USERPROFILE\Downloads\AlasPDF-vX.Y.Z-chrome.zip"`
- *(Or simply unzip the new archive and re-run `install-linux.sh` / `install-macos.sh` / `install-windows.ps1` — it updates in-place!)*

### Final Step After Updating
Open `chrome://extensions` and click **Reload (↻)** on **AlasPDF (based on Paperbat)** (or simply restart Google Chrome).

---

## 3. راهنمای کامل نصب و آپدیت به زبان فارسی

این بسته کاملاً مستقل است و **نیازی به نصب Node.js، Git یا هیچ برنامه‌ی جانبی ندارد**.

### نصب دائمی (یک بار برای همیشه)
1. فایل `AlasPDF-v*-chrome.zip` را اکسترکت کنید.
2. اسکریپت نصب سیستم‌عامل خود را اجرا کنید:
   - **لینوکس:** `./install-linux.sh` ← نصب دائمی در `~/.local/share/alaspdf/extension`
   - **ویندوز:** راست‌کلیک روی `install-windows.ps1` ← **Run with PowerShell** ← نصب دائمی در `%LOCALAPPDATA%\AlasPDF\extension` (مسیر خودکار کپی می‌شود)
   - **مک:** `./install-macos.sh` ← نصب دائمی در `~/Library/Application Support/AlasPDF/extension`
3. در Google Chrome وارد `chrome://extensions` شوید و **Developer mode** (بالا سمت راست) را روشن کنید.
4. اگر نسخه‌ی قدیمی/تکراری از `Paperbat` یا `AlasPDF` وجود دارد ابتدا **Remove** کنید.
5. روی **Load unpacked** کلیک کنید و پوشه‌ی دائمی بالا را انتخاب کنید (در لینوکس برای دیدن پوشه‌ی مخفی `.local` کلید `Ctrl+H` را بزنید).
6. روی **Details** کلیک کرده و گزینه‌ی **Allow access to file URLs** را روشن کنید تا فایل‌های PDF روی سیستم شما نیز مستقیماً در AlasPDF باز شوند.

### آپدیت آسان به نسخه‌های بعدی (بدون از دست رفتن تنظیمات)
به لطف شناسه‌ی دائمی (`afolfnaahenmljpglmaobbagpopjdded`) و پوشه‌ی ثابت نصب، هنگام آپدیت **همه‌ی تنظیمات شما حفظ می‌شود و دیگر نیازی به Load unpacked نیست**:
- **بررسی نسخه‌ی جدید از داخل اکستنشن:** روی آیکون AlasPDF در نوار ابزار کلیک کرده و گزینه‌ی **Check for updates / بررسی آپدیت** را بزنید.
- **آپدیت تک‌دستوری آنلاین (با بررسی خودکار SHA-256):**
  - لینوکس: `~/.local/share/alaspdf/update.sh`
  - مک: `"$HOME/Library/Application Support/AlasPDF/update.sh"`
  - ویندوز: `powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\AlasPDF\update.ps1"`
- **آپدیت آفلاین با فایل ZIP جدید:**
  - لینوکس: `~/.local/share/alaspdf/update.sh ~/Downloads/AlasPDF-vX.Y.Z-chrome.zip`
  - یا اکسترکت کردن فایل جدید و اجرای دوباره‌ی `install-linux.sh` / `install-windows.ps1`.
- در نهایت در `chrome://extensions` یک بار روی **Reload (↻)** کلیک کنید (یا Chrome را بسته و باز کنید).
