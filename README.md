# Padhai — personal study reader

A phone-first app to keep PDFs, downloaded Claude artifacts (HTML), Markdown and text notes in one library, read them, resume where you left off, track % done, and save words/questions while reading. Runs fully on your phone; no server, no login.

## Deploy (same as Hisaab)
1. GitHub → New repository → name it `Padhai` (public) → create.
2. "uploading an existing file" → drag in **everything inside this folder** (including the `lib` folder) → Commit.
3. Settings → Pages → Source: *Deploy from a branch* → `main` / `root` → Save.
4. After ~1 min open `https://shlok1111.github.io/Padhai/` in Chrome on your phone → ⋮ → **Add to Home screen / Install app**.
5. Open it once, go to Settings → "Ask phone to keep my files safe".

## Getting things in
- **PDFs / .md / .txt**: ＋ → pick files (several at once).
- **Claude artifacts**: they live behind your claude.ai login, so the app can't pull them by link. Either
  (a) Docs artifacts: export as PDF or Markdown and upload, or
  (b) any artifact page in Chrome: ⋮ → Share → Print → Save as PDF, then upload, or
  (c) just save the link (＋ → Save a link) and update its progress by hand from ⋯.

## How it works (file by file)
| File | Job |
|---|---|
| `index.html` | All screens: Library, Notebook, Settings, Reader, bottom sheet |
| `styles.css` | Theme tokens (light/sepia/dark) at the top, then layout per screen |
| `app.js` | All logic, in 12 numbered sections (see top of file) |
| `sw.js` | Service worker — caches the app so it opens offline. **Bump `VERSION` whenever you change a file**, or phones keep the old copy |
| `manifest.webmanifest` | Makes it installable (name, icon, colours) |
| `lib/` | pdf.js 3.11 (renders PDFs) and marked (renders Markdown), bundled so nothing depends on a CDN |

**Data**: IndexedDB database `padhai` with 3 stores — `items` (title, category, priority, progress, last position), `files` (the actual file blobs), `notes` (saved words/questions/answers). Settings + Gemini key are in localStorage.

**PDF reader**: creates an empty box per page, renders only pages near the screen and clears far ones (keeps memory low on 500-page books). An invisible text layer sits over each page so you can select words. Current page = binary search over page positions on scroll. "% read" = furthest page reached, so scrolling back doesn't reduce it.

**Resume**: position (page + how far into the page, or scroll fraction for HTML/MD) is saved 1.5 s after you stop scrolling, and when the app goes to background.
