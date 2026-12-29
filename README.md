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

## Install & Build (Any OS)

```bash
npm install
npm run build
```

### Load in Google Chrome
1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `dist/` folder.
4. *(Optional, for local `file://` PDFs)* Click **Details** on **AlasPDF (based on Paperbat)** and enable **Allow access to file URLs**.

### راهنمای سریع فارسی
1. دستورهای `npm install` و `npm run build` را اجرا کنید.
2. در Chrome به `chrome://extensions` بروید و **Developer mode** را روشن کنید.
3. روی **Load unpacked** کلیک کرده و پوشه‌ی `dist/` را انتخاب کنید.

---

## Tests

```bash
npm test
```

---

## License

MIT — see [LICENSE](./LICENSE). Design palette and app icons are adapted from [Paperbat](https://github.com/TargetZero1/paperbat) (MIT).
