# Paperbat Studio for Google Chrome

A lightweight, 60fps PDF Reader & Acrobat-style Editor Chrome Extension (MV3) inspired by [Paperbat](https://github.com/TargetZero1/paperbat), powered by **PDF.js** (Web Worker + virtualized rendering), **pdf-lib**, and an optional zero-idle-RAM **Native Messaging Host** connected to `paperbat-cli` and Paperbat Desktop.

> **فارسی:** اکستنشن سبک و ۶۰ فریم نمایشگر و ویرایشگر PDF برای Google Chrome با الهام از Paperbat؛ با پشتیبانی کامل از **فارسی (RTL)** و **انگلیسی (LTR)**، ویرایشگر کامل داخل مرورگر، و اتصال اختیاری به `paperbat-cli` و اپ دسکتاپ Paperbat.

---

## Features / امکانات

- **Smooth 60fps Virtualized Viewer** — `PDF.js` runs in a local Web Worker with `IntersectionObserver` virtualization, LRU cache (max 7 rendered pages), instant off-screen render cancellation, and GPU-composited smooth zoom.
- **100% Offline** — Bundled `pdf.worker.min.mjs`, `cmaps/`, and `standard_fonts/`; zero external requests.
- **Bilingual Persian & English (`فارسی` | `EN`)** — Live segmented language switcher in both the Viewer and Popup, synced across open tabs via `chrome.storage`, with Dark Studio / Light Paper themes and Night PDF invert mode.
- **Proper Persian/RTL Rendering & Saving** — Canvas rendering strictly enforces `direction: ltr` per PDF.js specification so Persian glyphs never detach or collide, while Persian/Arabic text annotations are shaped with HarfBuzz/Skia at 4× resolution on export.
- **Full In-Browser Editing & Stylus Vector Ink** — Select/Move, Hand Pan, Highlight/Underline/Strikeout (with floating text-selection popup), inline Text, Sticky Notes, **Xournal++-style pure-vector Freehand Draw** (cubic Bezier paths with round caps/joins, **zero-length dot bug fixed by default** via filled vector circles, **toggleable Pen Stabilizer** with Low/Medium/Strong levels, **two-mode Vector Eraser**: Area/Pixel stroke-splitting & Whole-Stroke Edge-style + hardware stylus eraser tail), Shapes (`rect`/`ellipse`/`line`/`arrow`), Redact, Stamps, Image insert (`Ctrl+V` clipboard paste), Signature Studio (Draw / Type / Photo Cutout), AcroForm inputs, Undo/Redo, and Organize Pages (drag reorder, rotate, duplicate, delete, insert blank, merge, extract).
- **Optional Paperbat Native Pro Tools (Linux)** — Connected over chunked Chrome Native Messaging (`512 KiB` chunks bypassing the `1 MiB` limit): Compress PDF, Export to `.docx`/`.md`/`.html`, Offline OCR, AES-256 Encrypt/Unlock, Diagonal Watermark, Bates & Page Numbers, Metadata Sanitization, Extractive Summary, Print Preflight Audit, and one-click Open in Paperbat Desktop.

---

## Architecture

```text
src/
  manifest.json            MV3 manifest (strict CSP, zero inline scripts)
  background.js            PDF navigation interceptor, context menus, CORS fallback fetch
  popup.{html,css,js}      Compact popup with host status, theme & FA/EN switcher
  i18n/strings.js          Symmetric Persian (fa) & English (en) locale dictionaries
  native/bridge.js         Symmetric chunked Native Messaging client
  icons/                   Bundled Paperbat PNG icons (32, 128, 256)
  viewer.{html,css}        Paperbat Studio UI shell (dual theme + print isolation)
  viewer/
    app.js                 Main controller & keyboard shortcuts
    virtualRenderer.js     Virtualized PDF.js Web Worker renderer
    annotationStore.js     Normalized 0..1 state store + Undo/Redo stack
    editorOverlay.js       Interactive SVG/DOM annotation overlay
    pdfSaver.js            pdf-lib exporter with HarfBuzz RTL text-to-PNG
    organizeView.js        Drag-and-drop page organizer modal
    signatureModal.js      Draw / Type / Photo cutout signature studio
    findController.js      Async non-blocking document search
native-host/
  paperbat_host.py         Python 3 stdio Native Messaging host for paperbat-cli
  test_host.py             Integration tests (7/7 covering chunking & CLI actions)
scripts/
  generate-key.mjs         Generates deterministic Chrome Extension ID (public key only)
  build.mjs                Bundles extension with esbuild into dist/
  install-native-host.sh   Registers ~/.config/google-chrome/NativeMessagingHosts/com.paperbat.host.json
tests/
  unit.test.mjs            Unit, round-trip, RTL regression, and dist/ CSP tests
```

---

## Build & Install

### Prerequisites
- Node.js 18+ & npm
- Python 3 (for optional Native Messaging host)
- *(Optional, for Pro Tools)* `paperbat-cli` v1.1.6 at `~/.local/bin/paperbat-cli` and Paperbat Desktop at `/usr/bin/paperbat-desktop`

### Quick Start

```bash
npm install
npm run setup
```

`npm run setup` runs:
1. `node scripts/generate-key.mjs` — computes/preserves deterministic Extension ID (`src/extension-key.json`, public key only).
2. `node scripts/build.mjs` — builds the extension into `dist/`.
3. `bash scripts/install-native-host.sh` — registers the Native Messaging host for Google Chrome (Linux).

### Load in Google Chrome

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `dist/` folder.
4. *(Optional, for local `file://` PDFs)* Click **Details** on Paperbat Studio and enable **Allow access to file URLs**.

### راهنمای سریع فارسی

1. دستورهای `npm install` و سپس `npm run setup` را اجرا کنید.
2. در Chrome آدرس `chrome://extensions` را باز کرده و **Developer mode** را روشن کنید.
3. روی **Load unpacked** بزنید و پوشه‌ی `dist/` را انتخاب کنید.
4. پس از هر تغییر و بیلد مجدد، روی دکمه‌ی **Reload (↻)** اکستنشن در `chrome://extensions` کلیک کنید.

---

## Tests

```bash
npm test          # Node unit, pdfSaver round-trip, RTL regression & MV3 dist/ checks
npm run test:host # Python Native Messaging host integration tests
```

---

## License

MIT — see [LICENSE](./LICENSE).
