# AlasPDF (based on Paperbat)

A **100% standalone**, lightweight, 60fps PDF Reader & Vector Stylus Editor Chrome Extension (MV3), inspired by [Paperbat](https://github.com/TargetZero1/paperbat) and [Xournal++](https://xournalpp.github.io/).

No external desktop app, no native host, no CLI binaries, and no server required — just build and load into Google Chrome on **Linux, Windows, or macOS**.

> **فارسی:** **AlasPDF (بر پایه‌ی Paperbat)** یک اکستنشن **۱۰۰٪ مستقل**، فوق‌سبک و ۶۰ فریم نمایشگر و ویرایشگر PDF برای Google Chrome است — بدون نیاز به نصب هیچ برنامه یا سرور جانبی روی سیستم‌عامل.

---

## Features / امکانات

- **100% Standalone & Offline** — Everything runs natively inside Chrome using **PDF.js** (Web Worker + bundled `cmaps/` & `standard_fonts/`) and **pdf-lib**. Zero external binaries, zero `nativeMessaging`, zero network requests.
- **Zero-Lag 60fps Virtualized Scrolling** — `IntersectionObserver` viewport windowing, LRU canvas cache (max 7 pages), instant off-screen render cancellation, and GPU-composited smooth zoom.
- **Bilingual Persian & English (`فارسی` | `EN`)** — Live segmented language switcher in both Viewer and Popup synced across tabs, Dark Studio & Light Paper themes, Night PDF invert mode, and proper LTR-isolated canvas rendering so Persian PDFs render crisply without garbled glyphs.
- **Xournal++-Grade Vector Stylus Ink**:
  - Pure PDF vector Bezier paths (`1 J` round caps, `1 j` round joins, cubic `c` curves — zero rasterization), crisp pencil cursor over the PDF page, and **18 fine-grained pen sizes (`0.4pt`–`14pt`) + `0.1pt` precision slider**.
  - **Zero-length dot bug fixed by default** — single-tap stylus dots (such as Persian letter dots) are saved as filled vector circles (`drawCircle` / closed Bezier `f`) so they render reliably in every PDF reader.
  - **5-Level Toggleable Pen Stabilizer** — `Very Low` *(default — subtle polish that preserves fine handwriting like Persian «س» teeth)*, `Low`, `Medium`, `High`, and `Very High` *(auto-snaps straight lines, circles/ellipses, triangles, and rectangles)*.
- **Freehand Vector Highlighter (`U`)** — Works smoothly just like the Pen tool (`Shift` locks straight horizontal lines), with custom fluorescent color swatches, **adjustable opacity (`10%`–`85%`)**, marker width (`6pt`–`40pt`), PDF `/BM /Multiply` blend mode so black text stays sharp, and full Eraser / Select Ink compatibility.
- **Dual-Mode Vector Eraser (`E`)** — Cute minimal eraser icon, live circular radius ring, hardware stylus eraser-tail support, single-gesture Undo, and two modes:
  1. **Area / Pixel Vector Eraser** — Geometrically splits vector strokes cleanly at the eraser boundary (true transparency over PDF backgrounds).
  2. **Whole-Stroke Eraser** — Deletes an entire vector stroke on contact (like Microsoft Edge PDF Reader).
- **Xournal++-Style Select & Move Tool (`G`)** — Drag a marquee box (or click strokes) to select handwritten words, dots, shapes, text, stamps, or images together; drag to move, corner-resize, recolor, duplicate (`Ctrl+D`), nudge with arrow keys, or delete as a group.
- **True Live Shape Previews** — Drawing Circle/Ellipse (`Shift` for perfect circle), Rectangle (`Shift` for square), Line, or Arrow renders the actual live vector shape as you drag.
- **Standalone In-Browser Tools** — Compress PDF, Export to Word (`.docx` with RTL support) / Markdown (`.md`) / HTML (`.html`) / Plain Text (`.txt`), Diagonal Watermark (EN & FA), Bates / Headers / Page Numbers, Sanitize Metadata, Offline Extractive Summary, Print Preflight Audit (0–100), Signature Studio (Draw / Type / Photo Cutout), Organize Pages (reorder, rotate, duplicate, delete, insert blank, merge, extract), AcroForm filling, Bookmarks, and Find (`Ctrl+F`).

---

## Install Permanently / نصب دائمی (Any OS)

### From Release Download (Recommended — No Node.js Needed)
Download `AlasPDF-v0.1.0-alpha.1-chrome.zip` from **Releases**, extract it, and follow [INSTALL.md](./INSTALL.md):
- **Linux:** `./install-linux.sh` → installs permanently into `~/.local/share/alaspdf/extension`
- **macOS:** `./install-macos.sh` → installs permanently into `~/Library/Application Support/AlasPDF/extension`
- **Windows:** `powershell -ExecutionPolicy Bypass -File .\install-windows.ps1` → installs permanently into `%LOCALAPPDATA%\AlasPDF\extension`

Then open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, select the permanent folder above, and enable **Allow access to file URLs** in **Details**.

### Build & Install from Source
```bash
npm install
npm run build
npm run install:local   # Linux: installs permanently to ~/.local/share/alaspdf/extension
```

### Package a Release Bundle
```bash
npm run build
npm run release:pack    # Builds standalone .zip, signed .crx, Web Store .zip & SHA256SUMS.txt
```

### راهنمای سریع فارسی
1. فایل `AlasPDF-v0.1.0-alpha.1-chrome.zip` را از بخش Releases دانلود و اکسترکت کنید.
2. اسکریپت نصب سیستم‌عامل خود را اجرا کنید (در لینوکس: `./install-linux.sh`) تا افزونه در پوشه‌ی دائمی (`~/.local/share/alaspdf/extension`) کپی شود.
3. در Chrome به `chrome://extensions` بروید، **Developer mode** را روشن کنید، نسخه‌های قدیمی‌تر/تکراری را در صورت وجود **Remove** کنید و از طریق **Load unpacked** پوشه‌ی دائمی بالا را انتخاب کنید.
4. در **Details** گزینه‌ی **Allow access to file URLs** را روشن کنید. (جزئیات کامل در [INSTALL.md](./INSTALL.md))

---

## Tests

```bash
npm test
```

---

## License

MIT — see [LICENSE](./LICENSE). Design palette and app icons are adapted from [Paperbat](https://github.com/TargetZero1/paperbat) (MIT).
