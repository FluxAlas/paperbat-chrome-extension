<p align="center">
  <img src="./src/icons/icon-128.png" alt="AlasPDF Logo" width="88" height="88" />
</p>

# AlasPDF (based on Paperbat)

A **100% standalone**, lightweight, 60fps PDF Reader & Vector Stylus Editor Chrome Extension (MV3), inspired by [Paperbat](https://github.com/TargetZero1/paperbat) and [Xournal++](https://xournalpp.github.io/).

No external desktop app, no native host, no CLI binaries, and no server required — just download and install in Google Chrome on **Linux, Windows, or macOS**.

<div dir="rtl">

> **فارسی:** افزونه‌ی **AlasPDF (بر پایه‌ی Paperbat)** یک نمایشگر و ویرایشگر PDF **صددرصد مستقل**، فوق‌سبک و ۶۰ فریم برای مرورگر Google Chrome است — بدون نیاز به نصب هیچ برنامه یا سرور جانبی روی سیستم‌عامل. (زبان پیش‌فرض انگلیسی است و در هر لحظه می‌توانید به فارسی تغییر دهید.)

</div>

---

## Features

- **100% Standalone & Offline** — Runs natively inside Chrome using **PDF.js** (Web Worker + bundled `cmaps/` & `standard_fonts/`) and **pdf-lib**. Zero external binaries, zero `nativeMessaging`, zero background tracking.
- **Adaptive 2-Tier Studio UI & 3-Layer Toolbar Customization** — Clean `42px` unified header + collapsible `38px` editing strip with unified `16×16` monochrome inline SVG icons, borderless ghost chrome, anchored popovers (Zoom + Rotate capsule, Save split button, Overflow Quick Settings), **Quick Pen Slots**, **both sidebars collapsed by default** for an uncluttered reading/writing canvas, **Fullscreen Writing Mode (`F`)** with hover-reveal top bar, and a full **Customize Toolbar…** modal offering **5 One-Click Presets** (*Studio Adaptive*, *Minimal Reader*, *Floating Canvas*, *Stylus Rail*, *Classic Expanded*), 6 studio accents, topbar pinning, and JSON import/export.
- **On-Demand Local OCR for Persian, English & Math (0 MB Bundled Bloat)** *(suggested by **MKazemi**)* — Keeps the extension package ultra-small by downloading lightweight AI models **strictly on demand** after install (cached offline in Cache API with progress bar, delete cache, and manual offline file import):
  - **Low-End CPU First:** Automatic hardware profiler (`deviceMemory`, `hardwareConcurrency`, `Low-End Mode`), single-threaded CPU SIMD WASM (`onnxruntime-web`), page-by-page Web Worker queue, and immediate tensor/session disposal.
  - **PP-OCR Mobile (`~18.5 MB`)** for Persian & English + **Texo / FormulaNet (`~76 MB`)** for formulas + optional **0-byte Local AI Bridge** (`Ollama` / `llama.cpp` on `localhost`).
  - **Region OCR Snip (`O`) + Split-View Review & Correction Studio** with confidence highlights, Persian `ی/ک` normalizer, live Math preview, and **3 Exports**: **Searchable PDF** (invisible `3 Tr` + `/ActualText` UTF-16BE + `Vazirmatn`), **Word `.docx`** with **native editable OMML equations** (`<m:oMath>`) + RTL `<w:bidi/>`, and **Markdown with LaTeX**.
- **Handwritten Math-to-LaTeX Pad with Transparent Background (`M`)** *(suggested by **DJ5**)* — Write mathematical formulas naturally with your stylus or mouse, convert handwriting locally to editable LaTeX using the lightweight on-demand Texo model, tweak ink color & scale, toggle **Transparent Background (default ON)** so equations blend seamlessly into lecture notes/handouts without white boxes, and place/drag/resize/erase or double-click to re-edit anywhere on your PDF!
- **Zero-Lag 60fps Virtualized Scrolling & Low-End Device Mode (Pre-2012 PCs)** — `IntersectionObserver` viewport windowing, strict LRU canvas cache, concurrency-limited rendering, GPU-composited smooth zoom, and a 1-click **⚡ Lite / Low-End Mode** (in topbar & popup) engineered for pre-2012 dual-core CPUs, Intel HD 2000/3000 GPUs, and 2–4 GB RAM (`1x` DPR cap, 3-page LRU, 4 MP canvas cap, idle-deferred TextLayer, zero CSS shadows/blur/transitions).
- **English (Default) & Persian (`EN` | `فارسی`) UI** — Live language switcher in Viewer & Popup synced across tabs, Dark Studio & Light Paper themes, Night PDF invert mode, and LTR-isolated canvas rendering so Persian/Arabic PDFs render crisply without garbled glyphs.
- **Xournal++-Grade Vector Stylus Ink**:
  - Pure PDF vector Bezier paths (`1 J` round caps, `1 j` round joins, cubic `c` curves — zero rasterization), custom pencil cursor over the PDF page, and **18 fine-grained pen sizes (`0.4pt`–`14pt`) + `0.1pt` precision slider**.
  - **Zero-length dot bug fixed by default** — single-tap stylus dots (such as Persian letter dots) are saved as filled vector circles (`drawCircle` / closed Bezier `f`) so they render reliably in every PDF reader.
  - **5-Level Toggleable Pen Stabilizer** — `Very Low` *(default — subtle polish that preserves fine handwriting like Persian «س» teeth)*, `Low`, `Medium`, `High`, and `Very High` *(auto-snaps straight lines, circles/ellipses, triangles, and rectangles)*.
  - **PDF Annotator-Style Pen Pressure Sensitivity** *(suggested by **DJ5**)* — Toggleable ON/OFF with a continuous sensitivity slider (`10%`–`100%`) plus **4 curated handwriting & calligraphy sweet-spot markers** (`25%` Neat Notes, `50% ★` Natural Handwriting, `72%` Fountain Pen, `92%` Calligraphy), rendered as smooth pure-vector variable-width strokes both live on screen and in exported PDFs.
- **Freehand Vector Highlighter (`U`)** — Works smoothly just like the Pen tool (`Shift` locks straight horizontal lines), with fluorescent swatches, **adjustable opacity (`10%`–`85%`)**, marker width (`6pt`–`40pt`), PDF `/BM /Multiply` blend mode so black text stays crisp, and full Eraser / Select Ink compatibility.
- **Dual-Mode Vector Eraser (`E`) with Zero-Latency Hardware Cursor** — Minimal SVG eraser icon, **0.00ms OS hardware SVG circular cursor** (no pointer trailing lag), **continuous fine-grained size slider (`1.0pt`–`60.0pt`, `0.5pt` step) + 12 presets**, hardware stylus eraser-tail support, single-gesture Undo, and two modes covering every tool (Draw, Highlighter, Shapes, Underline, Strikeout, Text, Notes, Stamps, Redact & Images):
  1. **Area / Pixel Vector Eraser** — Geometrically splits vector strokes cleanly at the eraser boundary.
  2. **Whole-Stroke Eraser** — Deletes an entire vector stroke on contact (like Microsoft Edge PDF Reader).
- **Xournal++-Style Select & Move Tool (`G`)** — Drag a marquee box (or click strokes) to select handwritten words, dots, shapes, text, stamps, or images together; drag to move, corner-resize, recolor, duplicate (`Ctrl+D`), nudge with arrow keys, or delete as a group.
- **True Live Shape Previews** — Circle/Ellipse (`Shift` for perfect circle), Rectangle (`Shift` for square), Line, and Arrow render the real live vector shape as you drag.
- **Dual Save Modes (Re-Editable In-Place + Flattened Copy)** — **Save (`Ctrl+S`)** writes directly back to the file's own path while keeping every annotation re-editable and erasable whenever you reopen the PDF later (and still 100% viewable in every standard PDF reader!). **Save Copy (`Ctrl+Shift+S`)** exports a brand-new flattened final PDF file.
- **Standalone In-Browser Pro Tools** — Compress PDF, Export to Word (`.docx` with RTL support) / Markdown (`.md`) / HTML (`.html`) / Plain Text (`.txt`), Diagonal Watermark (EN & FA), Bates / Headers / Page Numbers, Sanitize Metadata, Offline Extractive Summary, Print Preflight Audit (0–100), Signature Studio (Draw / Type / Photo Cutout), Organize Pages, AcroForm filling, Bookmarks, and Find (`Ctrl+F`).

---

## Installation Guide (Linux, Windows & macOS)

> **No Node.js, Git, or build tools required!** Download `AlasPDF-v*-chrome.zip` from the **Releases** page and follow the 3 steps below. (See [INSTALL.md](./INSTALL.md) for the full bilingual step-by-step guide.)

### Step 1 — Run the Permanent Installer for Your OS
Unzip `AlasPDF-v*-chrome.zip`, then run the installer script so AlasPDF is placed in a **permanent OS folder** (never in `Downloads` or temp folders, so Chrome never drops it on restart):

- **Linux:**
  ```bash
  ./install-linux.sh
  ```
  Installs to `~/.local/share/alaspdf/extension` and places the updater at `~/.local/share/alaspdf/update.sh`.
- **macOS:**
  ```bash
  ./install-macos.sh
  ```
  Installs to `~/Library/Application Support/AlasPDF/extension` and places the updater at `~/Library/Application Support/AlasPDF/update.sh`.
- **Windows (PowerShell):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
  ```
  Installs to `%LOCALAPPDATA%\AlasPDF\extension` (and copies the folder path to your clipboard) and places the updater at `%LOCALAPPDATA%\AlasPDF\update.ps1`.

### Step 2 — Load Once in Google Chrome
1. Open `chrome://extensions` in Google Chrome.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked** and choose the permanent folder printed by the installer:
   - Linux: `~/.local/share/alaspdf/extension` *(press `Ctrl+H` in the file picker to show `.local`)*
   - macOS: `~/Library/Application Support/AlasPDF/extension`
   - Windows: `%LOCALAPPDATA%\AlasPDF\extension` *(simply paste from clipboard)*
4. Click **Details** on **AlasPDF (based on Paperbat)** and turn on **Allow access to file URLs** so local PDFs open directly in AlasPDF.
5. Click the puzzle icon in Chrome's toolbar and **Pin** AlasPDF. You can safely delete the downloaded `.zip` afterwards!

---

## How Updates Work (Zero-Friction In-Place Architecture)

AlasPDF is engineered so updating to new versions **never requires clicking `Load unpacked` again and never loses your settings**:

1. **Permanent Extension ID (`afolfnaahenmljpglmaobbagpopjdded`)** — Embedded via a fixed public `"key"` in `manifest.json`, so Chrome always maps every update to the exact same extension profile and preserves all your preferences (`chrome.storage.local`: language, theme, pen width, stabilizer preset, highlighter opacity, eraser mode).
2. **Fixed Permanent App-Data Directory** — Installed outside `Downloads` and outside any source repo (`~/.local/share/alaspdf/extension`, `~/Library/Application Support/AlasPDF/extension`, or `%LOCALAPPDATA%\AlasPDF\extension`).
3. **In-Place Atomic File Updates + SHA-256 Verification** — The updater replaces files inside the permanent folder without deleting the directory inode, and verifies `SHA256SUMS.txt` before applying online downloads.
4. **Built-in Update Checker in Popup** — Click **Check for updates** in the AlasPDF toolbar popup at any time to see if a newer release is available on GitHub (on-demand only — zero background network traffic).

### Updating in 1 Command

| OS | Automatic Online Update (GitHub Releases) | Offline Update (from a downloaded `.zip`) |
|---|---|---|
| **Linux** | `~/.local/share/alaspdf/update.sh` | `~/.local/share/alaspdf/update.sh ~/Downloads/AlasPDF-vX.Y.Z-chrome.zip` |
| **macOS** | `"$HOME/Library/Application Support/AlasPDF/update.sh"` | `"$HOME/Library/Application Support/AlasPDF/update.sh" ~/Downloads/AlasPDF-vX.Y.Z-chrome.zip` |
| **Windows** | `powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\AlasPDF\update.ps1"` | `powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\AlasPDF\update.ps1" -ZipPath "$env:USERPROFILE\Downloads\AlasPDF-vX.Y.Z-chrome.zip"` |

After running the updater (or re-running the new release's `install-*` script), simply open `chrome://extensions` and click **Reload (↻)** on **AlasPDF** (or restart Chrome).

*(Note: Once published on the Chrome Web Store, Chrome updates AlasPDF automatically in the background using the included `*-webstore.zip` package.)*

---

## Build & Package from Source (For Developers)

```bash
npm install
npm run build           # Atomic in-place build -> dist/
npm test                # Run full unit & regression test suite
npm run install:local   # Linux: install/update permanently in ~/.local/share/alaspdf/extension
npm run release:pack    # Build standalone .zip, signed .crx, Web Store .zip & SHA256SUMS.txt
```

---

<div dir="rtl">

## راهنمای سریع نصب و آپدیت (فارسی)

### نصب دائمی (یک بار برای همیشه)

1. فایل <code dir="ltr">AlasPDF-v*-chrome.zip</code> را از بخش **Releases** دانلود و اکسترکت کنید (نیازی به Node.js یا Git نیست).
2. اسکریپت نصب سیستم‌عامل خود را اجرا کنید تا افزونه در یک پوشه‌ی دائمی نصب شود:
   - **در لینوکس (Linux):** اسکریپت <code dir="ltr">./install-linux.sh</code> را اجرا کنید تا در مسیر <code dir="ltr">~/.local/share/alaspdf/extension</code> نصب شود.
   - **در ویندوز (Windows):** روی فایل <code dir="ltr">install-windows.ps1</code> راست‌کلیک کرده و گزینه‌ی **Run with PowerShell** را بزنید تا در مسیر <code dir="ltr">%LOCALAPPDATA%\AlasPDF\extension</code> نصب شود.
   - **در مک (macOS):** اسکریپت <code dir="ltr">./install-macos.sh</code> را اجرا کنید تا در مسیر <code dir="ltr">~/Library/Application Support/AlasPDF/extension</code> نصب شود.
3. فقط **یک بار** در مرورگر Google Chrome وارد آدرس <code dir="ltr">chrome://extensions</code> شوید، گزینه‌ی **Developer mode** را روشن کنید، روی **Load unpacked** کلیک کرده و پوشه‌ی دائمی بالا را انتخاب کنید؛ سپس در بخش **Details** گزینه‌ی **Allow access to file URLs** را فعال کنید.

### آپدیت آسان به نسخه‌های بعدی

هنگام آپدیت، همه‌ی تنظیمات شما حفظ می‌شود و دیگر نیازی به <code dir="ltr">Load unpacked</code> مجدد نیست. کافی است یکی از دستورات زیر را اجرا کنید و سپس در <code dir="ltr">chrome://extensions</code> روی دکمه‌ی **Reload (↻)** کلیک کنید:

- **آپدیت آنلاین در لینوکس (یک دستور):**

<div dir="ltr">

```bash
~/.local/share/alaspdf/update.sh
```

</div>

- **آپدیت آفلاین در لینوکس (از فایل ZIP جدید):**

<div dir="ltr">

```bash
~/.local/share/alaspdf/update.sh ~/Downloads/AlasPDF-vX.Y.Z-chrome.zip
```

</div>

- **آپدیت آنلاین در ویندوز (PowerShell):**

<div dir="ltr">

```powershell
powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\AlasPDF\update.ps1"
```

</div>

راهنمای کامل و مرحله‌به‌مرحله برای همه‌ی سیستم‌عامل‌ها در فایل [INSTALL.md](./INSTALL.md) موجود است.

</div>

---

## License

MIT — see [LICENSE](./LICENSE). Design palette inspired by [Paperbat](https://github.com/TargetZero1/paperbat) (MIT).
