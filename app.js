/* =====================================================================
   PADHAI v1 — personal study reader (PWA)
   Everything lives on the phone in IndexedDB. No server, no login.

   Sections:
   1. Database (IndexedDB wrapper)
   2. Settings (localStorage)
   3. Helpers (toast, sheet, format)
   4. Library screen
   5. Adding / editing items
   6. Reader: shared (progress, resume, selection bar)
   7. Reader: PDF engine (pdf.js, lazy page rendering)
   8. Reader: HTML / Markdown / Text
   9. Notebook (saved words & questions)
   10. Meaning lookup + AI
   11. Settings screen, storage, backup, auto-clean
   12. Boot
   ===================================================================== */

/* ---------------- 1. DATABASE ---------------- */
// Three stores: items (metadata, small), files (the actual PDF/HTML blobs, big),
// notes (saved words/questions). Blobs are kept separate so the library list loads fast.
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const req = indexedDB.open('padhai', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('items', { keyPath: 'id' });
        db.createObjectStore('files', { keyPath: 'id' });
        const n = db.createObjectStore('notes', { keyPath: 'id' });
        n.createIndex('itemId', 'itemId');
      };
      req.onsuccess = () => { DB.db = req.result; res(); };
      req.onerror = () => rej(req.error);
    });
  },
  tx(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = DB.db.transaction(store, mode);
      const s = t.objectStore(store);
      const out = fn(s);
      t.oncomplete = () => res(out instanceof IDBRequest ? out.result : out);
      t.onerror = () => rej(t.error);
    });
  },
  all: (store) => DB.tx(store, 'readonly', s => s.getAll()),
  get: (store, id) => DB.tx(store, 'readonly', s => s.get(id)),
  // `fromSync` = this write came from the cloud, so don't mark it as a new local change
  put: (store, obj, fromSync) => { if (!fromSync && (store === 'items' || store === 'notes')) obj.updatedAt = Date.now(); return DB.tx(store, 'readwrite', s => s.put(obj)); },
  del: (store, id) => DB.tx(store, 'readwrite', s => s.delete(id)),
};

/* ---------------- 2. SETTINGS ---------------- */
const SETTINGS_KEY = 'padhai.settings';
const S = Object.assign({
  theme: 'light', pdfInvert: true, sort: 'priority', zoom: 1, fontSize: 18,
  aiKey: '', aiModel: '', cleanCat: '', cleanDays: '', pickMode: true, pickTip: false, goalMin: 30,
}, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'));
if (S.aiModel === 'gemini-flash-latest' || S.aiModel === 'gemini-2.5-flash' || S.aiModel === 'gemini-2.0-flash') S.aiModel = '';   // → Auto
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(S));
// If Padhai is open twice (installed app + a browser tab), keep settings in step so one can't wipe the other's key
window.addEventListener('storage', e => {
  if (e.key !== SETTINGS_KEY || !e.newValue) return;
  Object.assign(S, JSON.parse(e.newValue));
  const k = document.getElementById('aiKey'); if (k && document.activeElement !== k) k.value = S.aiKey;
});

/* ---------------- 3. HELPERS ---------------- */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtSize = (b) => !b ? '—' : b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';
const ago = (t) => {
  if (!t) return 'never opened';
  const d = (Date.now() - t) / 1000;
  if (d < 60) return 'just now'; if (d < 3600) return Math.floor(d / 60) + 'm ago';
  if (d < 86400) return Math.floor(d / 3600) + 'h ago'; return Math.floor(d / 86400) + 'd ago';
};
const PRIO = { 1: 'High', 2: 'Medium', 3: 'Low' };
const fmtDur = (sec) => sec < 60 ? '<1 min' : sec < 3600 ? Math.round(sec / 60) + ' min' : Math.floor(sec / 3600) + 'h ' + Math.round((sec % 3600) / 60) + 'm';
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

function toast(msg, ms = 2200) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}
function openSheet(html) {
  $('#toast').classList.add('hidden');
  $('#sheetBody').innerHTML = html;
  $('#sheet').classList.remove('hidden'); $('#sheetBackdrop').classList.remove('hidden');
  $('#sheet').scrollTop = 0;
  return $('#sheetBody');
}
function closeSheet() { $('#sheet').classList.add('hidden'); $('#sheetBackdrop').classList.add('hidden'); }
$('#sheetBackdrop').onclick = closeSheet;

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied'); }
  catch { const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('Copied'); }
}
function typeOf(file) {
  const n = file.name.toLowerCase();
  if (n.endsWith('.pdf') || file.type === 'application/pdf') return 'pdf';
  if (n.endsWith('.html') || n.endsWith('.htm')) return 'html';
  if (n.endsWith('.md') || n.endsWith('.markdown')) return 'md';
  return 'txt';
}

/* ---------------- 4. LIBRARY ---------------- */
let ITEMS = [];          // cached metadata of all items
let activeCat = 'All';
let query = '';

async function loadItems() { ITEMS = await DB.all('items'); }

function categories() {
  const set = new Set(ITEMS.map(i => i.category || 'Uncategorised'));
  return ['All', ...[...set].sort()];
}

function sortItems(list) {
  const by = {
    // Study order: unfinished first → priority → closer-to-done first → recently opened
    priority: (a, b) => (a.done - b.done) || (a.priority - b.priority) || (b.progress - a.progress) || ((b.lastOpened || 0) - (a.lastOpened || 0)),
    recent: (a, b) => (b.lastOpened || 0) - (a.lastOpened || 0),
    progress: (a, b) => (a.done - b.done) || (a.progress - b.progress),
    added: (a, b) => b.added - a.added,
    size: (a, b) => (b.size || 0) - (a.size || 0),
  }[S.sort];
  return list.slice().sort(by);
}

function renderLibrary() {
  // Category chips
  $('#categoryChips').innerHTML = categories().map(c =>
    `<button class="chip ${c === activeCat ? 'active' : ''}" data-c="${esc(c)}">${esc(c)}</button>`).join('');
  $$('#categoryChips .chip').forEach(b => b.onclick = () => { activeCat = b.dataset.c; renderLibrary(); });
  $('#categoryChips').classList.toggle('hidden', categories().length <= 2);

  renderToday();
  // Hero: the book you were last reading (or, on day one, your top-priority unread one)
  const last = ITEMS.filter(i => i.lastOpened && !i.done).sort((a, b) => b.lastOpened - a.lastOpened)[0]
    || sortItems(ITEMS.filter(i => !i.done && i.type !== 'link'))[0];
  if (last && !query) {
    const tl = timeLeft(last), started = !!last.lastOpened;
    $('#continueCard').innerHTML = `
      <div class="hero on-panel" data-id="${last.id}">
        <div class="cover">${coverInner(last)}</div>
        <div>
          <h2><span class="hl" style="--p:${last.progress >= 3 ? last.progress : 0}%">${esc(last.title)}</span></h2>
          <p>${started ? posLabel(last) : 'Not started yet'}</p>
          ${tl ? `<p>About ${fmtDur(tl)} left at your pace</p>` : ''}
          <button class="resume">${started ? 'Resume reading' : 'Start reading'}</button>
        </div>
      </div>`;
    $('#continueCard .hero').onclick = () => openReader(last.id);
  } else $('#continueCard').innerHTML = '';

  // Shelf
  let list = ITEMS;
  if (activeCat !== 'All') list = list.filter(i => (i.category || 'Uncategorised') === activeCat);
  if (query) list = list.filter(i => i.title.toLowerCase().includes(query));
  list = sortItems(list);
  $('#itemCount').textContent = `${list.length} on the shelf`;
  $('#emptyState').classList.toggle('hidden', ITEMS.length > 0);
  $('.sortrow').classList.toggle('hidden', !ITEMS.length);
  $('#itemList').innerHTML = list.map(i => {
    const p = i.done ? 100 : i.progress || 0, tl = !i.done && timeLeft(i);
    const meta = i.done ? 'Finished' : i.type === 'link' ? 'Saved link' : !i.lastOpened ? 'Not started' : tl ? `${p}% read, ${fmtDur(tl)} left` : `${p}% read`;
    return `<li class="book ${i.fileGone && !i.cloud ? 'dim' : ''}" data-id="${i.id}">
      <div class="cover">${coverInner(i)}</div>
      <button class="more" data-more="${i.id}" aria-label="Options for ${esc(i.title)}">⋯</button>
      <h3><span class="hl" style="--p:${p >= 3 ? p : 0}%">${esc(i.title)}</span></h3>
      <div class="meta">${meta}</div>
    </li>`;
  }).join('');
  $$('#itemList .book').forEach(li => li.onclick = (e) => {
    if (e.target.dataset.more) { e.stopPropagation(); editItem(e.target.dataset.more); return; }
    openReader(li.dataset.id);
  });
  queueCovers();
}

/* ---- covers: page 1 of each PDF, or a typeset cover for notes/pages ---- */
const KIND = { pdf: 'PDF', md: 'Notes', html: 'Web page', txt: 'Text', link: 'Link' };
const CLOUD_SVG = '<svg class="i" viewBox="0 0 24 24"><path d="M7 18h10a4 4 0 0 0 .5-8 6 6 0 0 0-11.4 1.6A3.3 3.3 0 0 0 7 18z"/></svg>';
function coverInner(i) {
  let h = 0; for (const c of i.title) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const face = i.cover ? `<img src="${i.cover}" alt="" loading="lazy">`
    : `<div class="gen h${h % 4}"><div class="rule"></div><div class="gt">${esc(i.title)}</div><div class="gk">${KIND[i.type] || ''}</div></div>`;
  return face + (i.priority === 1 && !i.done ? '<span class="ribbon" title="High priority"></span>' : '')
    + (i.cloud ? `<span class="cloud" title="In your cloud">${CLOUD_SVG}</span>` : '')
    + (i.done ? '<span class="doneMark">Finished</span>' : '');
}
const coverQ = new Set(); let coverBusy = false;
function queueCovers() {
  ITEMS.filter(i => i.type === 'pdf' && !i.cover && !i.fileGone && !i.coverFailed).forEach(i => coverQ.add(i.id));
  runCovers();
}
async function runCovers() {
  if (coverBusy) return; coverBusy = true;
  try {
    while (coverQ.size) {
      if (R) { await sleep(2000); continue; }              // never compete with the open book
      const id = coverQ.values().next().value; coverQ.delete(id);
      const i = ITEMS.find(x => x.id === id); if (!i || i.cover) continue;
      const rec = await DB.get('files', id); if (!rec) continue;
      try {
        const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(await rec.blob.arrayBuffer()) }).promise;
        const page = await pdf.getPage(1), w = page.getViewport({ scale: 1 }).width, vp = page.getViewport({ scale: 300 / w });
        const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
        await page.render({ canvasContext: c.getContext('2d', { alpha: false }), viewport: vp }).promise;
        i.cover = c.toDataURL('image/webp', 0.72);
        if (!i.totalPages) i.totalPages = pdf.numPages;
        pdf.destroy(); c.width = 0;
      } catch { i.coverFailed = true; }
      await DB.put('items', i, true);
      if (currentScreen === 'library' && !R) {
        const el = document.querySelector(`.book[data-id="${id}"] .cover`); if (el) el.innerHTML = coverInner(i);
        const he = document.querySelector(`.hero[data-id="${id}"] .cover`); if (he) he.innerHTML = coverInner(i);
      }
    }
  } finally { coverBusy = false; }
}

function greeting() {
  const h = new Date().getHours();
  const g = h < 5 ? 'Up late' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  return S.userName ? `${g}, ${S.userName}` : g;
}

function posLabel(i) {
  if (i.type === 'pdf') return `Page ${i.position?.page || 1} of ${i.totalPages || '?'}`;
  if (i.type === 'link') return 'Saved link';
  return `${i.progress}% read`;
}

/* ---------------- 5. ADD / EDIT ---------------- */
let currentScreen = 'library';
$('#fab').onclick = () => currentScreen === 'notebook' ? addNoteSheet() : addLibrarySheet();
function addLibrarySheet() {
  const body = openSheet(`
    <h3>Add to library</h3>
    <div class="seg"><button class="on" data-m="paste">Paste text</button><button data-m="file">Upload files</button><button data-m="link">Link</button></div>
    <div id="addPaste">
      <p class="muted small">Paste a chat outcome, an artifact's content (Copy button in Claude), notes, a case… Markdown and HTML both work.</p>
      <label class="f">Title (optional)</label><input id="psTitle" placeholder="Auto from first line">
      <textarea id="psText" style="min-height:160px" placeholder="Paste here"></textarea>
      <button class="btn" id="psClip" style="margin-top:6px">📋 Paste from clipboard</button>
    </div>
    <div id="addFile" class="hidden">
      <p class="muted small">PDF, HTML (downloaded artifacts), Markdown or .txt. You can pick several at once.</p>
    </div>
    <div id="addLink" class="hidden">
      <label class="f">Title</label><input id="lnTitle" placeholder="e.g. Guesstimate framework (Claude)">
      <label class="f">URL</label><input id="lnUrl" type="url" placeholder="https://…">
      <p class="muted small">Links are bookmarks only: the app can't see inside other websites, so progress isn't tracked. For Claude chats/artifacts, use <b>Paste text</b> instead.</p>
    </div>
    <label class="f">Category</label>
    <input id="addCat" list="catList" placeholder="e.g. Placement prep, Case studies, Books">
    <datalist id="catList">${categories().slice(1).map(c => `<option value="${esc(c)}">`).join('')}</datalist>
    <label class="f">Priority</label>
    <div class="seg" id="addPrio"><button data-p="1">High</button><button data-p="2" class="on">Medium</button><button data-p="3">Low</button></div>
    <div class="actions"><button class="btn primary" id="addGo">Choose files</button></div>`);
  catChips('#addCat');
  let mode = 'paste', prio = 2;
  $('#addGo').textContent = 'Save';
  $('#psClip').onclick = async () => {
    try { $('#psText').value = await navigator.clipboard.readText(); toast('Pasted'); }
    catch { toast('Long-press the box and tap Paste instead'); $('#psText').focus(); }
  };
  $$('.seg [data-m]', body).forEach(b => b.onclick = () => {
    mode = b.dataset.m; $$('.seg [data-m]', body).forEach(x => x.classList.toggle('on', x === b));
    $('#addFile').classList.toggle('hidden', mode !== 'file'); $('#addLink').classList.toggle('hidden', mode !== 'link');
    $('#addPaste').classList.toggle('hidden', mode !== 'paste');
    $('#addGo').textContent = mode === 'file' ? 'Choose files' : 'Save';
  });
  $$('#addPrio button', body).forEach(b => b.onclick = () => { prio = +b.dataset.p; $$('#addPrio button').forEach(x => x.classList.toggle('on', x === b)); });
  $('#addGo').onclick = async () => {
    const category = $('#addCat').value.trim() || 'Uncategorised';
    if (mode === 'paste') {
      const text = $('#psText').value;
      if (!text.trim()) return toast('Paste something first');
      await saveText(text, $('#psTitle').value.trim(), category, prio);
      closeSheet(); toast('Saved'); await refresh(); return;
    }
    if (mode === 'link') {
      const url = $('#lnUrl').value.trim(); if (!url) return toast('Paste a URL');
      await DB.put('items', newItem({ title: $('#lnTitle').value.trim() || url, type: 'link', url, category, priority: prio }));
      closeSheet(); await refresh(); return;
    }
    const input = $('#fileInput');
    input.value = '';
    input.onchange = () => importFiles([...input.files], category, prio);
    input.click();
  };
}

// Add a word / question / note straight from the Notebook, no document needed
function addNoteSheet() {
  const docs = ITEMS.slice().sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
  const body = openSheet(`
    <h3>Add to Notebook</h3>
    <div class="seg" id="nkKind"><button data-k="word" class="on">Word</button><button data-k="question">Question</button><button data-k="note">Note</button></div>
    <label class="f" id="nkLabel">Word or phrase</label>
    <input id="nkText" placeholder="e.g. disintermediation">
    <label class="f">Meaning / answer (optional)</label>
    <textarea id="nkAns" placeholder="Leave empty and use Meaning / Ask AI later"></textarea>
    <label class="f">From which document? (optional)</label>
    <select id="nkDoc"><option value="">— none —</option>${docs.map(d => `<option value="${d.id}">${esc(d.title)}</option>`).join('')}</select>
    <div class="actions"><button class="btn" id="nkLook">Save + Meaning</button><button class="btn primary" id="nkSave">Save</button></div>`);
  let kind = 'word';
  $$('#nkKind button', body).forEach(b => b.onclick = () => {
    kind = b.dataset.k; $$('#nkKind button').forEach(x => x.classList.toggle('on', x === b));
    $('#nkLabel').textContent = { word: 'Word or phrase', question: 'Your question', note: 'Note' }[kind];
    $('#nkLook').textContent = kind === 'word' ? 'Save + Meaning' : kind === 'question' ? 'Save + Ask AI' : '';
    $('#nkLook').classList.toggle('hidden', kind === 'note');
  });
  setTimeout(() => $('#nkText').focus(), 50);
  const save = async () => {
    const text = $('#nkText').value.trim(); if (!text) { toast('Type something first'); return null; }
    const d = ITEMS.find(i => i.id === $('#nkDoc').value);
    return addNote({ kind, text, answer: $('#nkAns').value.trim(), itemId: d?.id || '', itemTitle: d?.title || '' });
  };
  $('#nkSave').onclick = async () => { if (await save()) { closeSheet(); renderNotebook(); toast('Saved'); } };
  $('#nkLook').onclick = async () => {
    const n = await save(); if (!n) return;
    renderNotebook();
    if (kind === 'word') showMeaning({ text: n.text, noteId: n.id });
    else askAI({ question: n.text, item: ITEMS.find(i => i.id === n.itemId), noteId: n.id });
  };
}

function newItem(o) {
  return Object.assign({ id: uid(), added: Date.now(), lastOpened: 0, progress: 0, maxPage: 0, totalPages: 0,
    position: { page: 1, frac: 0 }, done: false, notes: '', size: 0, fileGone: false }, o);
}

// Pasted/shared text becomes a normal file in the library (HTML if it looks like a web page, else Markdown)
async function saveText(text, title, category, priority) {
  const isHtml = /^\s*(<!doctype html|<html)/i.test(text);
  const firstLine = text.replace(/^\s*(<[^>]+>\s*)*/, '').split('\n').find(l => l.trim()) || 'Pasted note';
  title = title || firstLine.replace(/^#+\s*|[*_`>]/g, '').trim().slice(0, 80) || 'Pasted note';
  const blob = new Blob([text], { type: isHtml ? 'text/html' : 'text/markdown' });
  const item = newItem({ title, type: isHtml ? 'html' : 'md', category, priority, size: blob.size });
  await DB.put('files', { id: item.id, blob });
  await DB.put('items', item);
  requestPersist();
  return item;
}

// Android "Share → Padhai": the service worker drops shared files/text into a cache "inbox";
// on start we move them into the library under category "Inbox".
async function processInbox() {
  if (!('caches' in window)) return;
  const cache = await caches.open('padhai-inbox');
  const keys = await cache.keys();
  let added = 0;
  for (const req of keys.filter(r => r.url.endsWith('/meta'))) {
    try {
      const meta = await (await cache.match(req)).json();
      for (const f of meta.files) {
        const blob = await (await cache.match(f.key)).blob();
        const file = new File([blob], f.name, { type: f.type });
        const item = newItem({ title: f.name.replace(/\.(pdf|html?|md|markdown|txt)$/i, ''), type: typeOf(file), category: 'Inbox', priority: 2, size: f.size });
        await DB.put('files', { id: item.id, blob: file }); await DB.put('items', item); added++;
      }
      const text = (meta.text || '').trim(), url = (meta.url || '').trim();
      const onlyUrl = /^https?:\/\/\S+$/.test(text) ? text : (!text && url ? url : '');
      if (onlyUrl) { await DB.put('items', newItem({ title: meta.title || onlyUrl, type: 'link', url: onlyUrl, category: 'Inbox', priority: 2 })); added++; }
      else if (text) { await saveText(text + (url ? `\n\nSource: ${url}` : ''), meta.title, 'Inbox', 2); added++; }
    } catch (e) { console.error('inbox', e); }
  }
  for (const k of keys) await cache.delete(k);
  if (added) { toast(`Added ${added} shared item(s) to Inbox — tap ⋯ to set category`, 3500); await refresh(); }
  if (location.search) history.replaceState(null, '', location.pathname);
}

async function importFiles(files, category, priority) {
  if (!files.length) return;
  closeSheet(); toast(`Adding ${files.length} file(s)…`, 60000);
  for (const f of files) {
    const item = newItem({ title: f.name.replace(/\.(pdf|html?|md|markdown|txt)$/i, ''), type: typeOf(f), category, priority, size: f.size });
    try {
      await DB.put('files', { id: item.id, blob: f });   // store the raw file
      await DB.put('items', item);
    } catch (e) {
      toast('Could not save ' + f.name + ': ' + (e.name === 'QuotaExceededError' ? 'phone storage full' : e.message), 5000);
      return;
    }
  }
  requestPersist();   // first save is a good moment to ask the browser not to evict our data
  toast(`Added ${files.length} file(s)`); await refresh();
}

async function editItem(id) {
  const i = ITEMS.find(x => x.id === id); if (!i) return;
  const body = openSheet(`
    <h3>Edit</h3>
    <label class="f">Title</label><input id="edTitle" value="${esc(i.title)}">
    <label class="f">Category</label><input id="edCat" list="catList2" value="${esc(i.category)}">
    <datalist id="catList2">${categories().slice(1).map(c => `<option value="${esc(c)}">`).join('')}</datalist>
    <label class="f">Priority</label>
    <div class="seg" id="edPrio">${[1, 2, 3].map(p => `<button data-p="${p}" class="${i.priority === p ? 'on' : ''}">${PRIO[p]}</button>`).join('')}</div>
    <label class="f">Progress: <b id="edPv">${i.progress}</b>%</label>
    <input type="range" id="edProg" min="0" max="100" value="${i.progress}">
    ${i.type === 'link' ? `<label class="f">URL</label><input id="edUrl" value="${esc(i.url)}">` : ''}
    ${i.type !== 'link' ? `<label class="row" style="margin-top:8px">☁ Keep in cloud (read on any device) <input type="checkbox" id="edCloud" ${i.cloud ? 'checked' : ''}></label>
    ${i.cloudError ? `<p class="small" style="color:#b91c1c">Cloud: ${esc(i.cloudError)}</p>` : ''}` : ''}
    <p class="muted small">${i.type.toUpperCase()} · ${fmtSize(i.size)} · added ${new Date(i.added).toLocaleDateString()}</p>
    <div class="actions">
      <button class="btn" id="edDone">${i.done ? 'Mark unfinished' : 'Mark done ✓'}</button>
      <button class="btn danger" id="edDel">Delete</button>
      <button class="btn primary" id="edSave">Save</button>
    </div>`);
  catChips('#edCat');
  let prio = i.priority;
  $$('#edPrio button', body).forEach(b => b.onclick = () => { prio = +b.dataset.p; $$('#edPrio button').forEach(x => x.classList.toggle('on', x === b)); });
  $('#edProg').oninput = (e) => $('#edPv').textContent = e.target.value;
  $('#edSave').onclick = async () => {
    Object.assign(i, { title: $('#edTitle').value.trim() || i.title, category: $('#edCat').value.trim() || 'Uncategorised', priority: prio, progress: +$('#edProg').value });
    if (i.type === 'link') i.url = $('#edUrl').value.trim();
    await DB.put('items', i); closeSheet(); refresh();
  };
  $('#edDone').onclick = async () => { i.done = !i.done; if (i.done) i.progress = 100; await DB.put('items', i); closeSheet(); refresh(); };
  $('#edCloud') && ($('#edCloud').onchange = async (e) => {
    const ok = await Sync.setCloud(i, e.target.checked);
    if (!ok) { e.target.checked = !!i.cloud; return; }
    toast(i.cloud ? 'Will upload on next sync (starting now)' : 'Removed from cloud — still on this phone', 3000); renderLibrary();
  });
  $('#edDel').onclick = async () => {
    if (i.cloud && window.Sync?.user) {
      if (confirm(`Delete "${i.title}" EVERYWHERE (this phone + cloud + other devices)?`)) { Sync.tombstone('items', i.id); }
      else if (confirm(`Remove only from THIS phone? It stays in the cloud and re-downloads when you open it.`)) {
        await DB.del('files', i.id); i.fileGone = true; await DB.put('items', i, true); closeSheet(); refresh(); updateStorage(); return;
      } else return;
    } else if (!confirm(`Delete "${i.title}"? Its saved words/questions stay in the Notebook.`)) return;
    await DB.del('files', i.id); await DB.del('items', i.id); closeSheet(); refresh(); updateStorage();
  };
}

/* ---------------- 6. READER (shared) ---------------- */
// `R` holds state for whatever is currently open.
let R = null;
let updateReady = false;

async function openReader(id) {
  const item = ITEMS.find(x => x.id === id); if (!item) return;
  if (item.type === 'link') return openLink(item);
  item.lastOpened = Date.now(); await DB.put('items', item);
  R = { item, cleanup: [] };
  $('#readerTitle').textContent = item.title;
  $('#readerBody').innerHTML = '';
  $('#reader').classList.remove('hidden');
  history.pushState({ reader: id }, '');           // so Android back button closes the reader
  updateNoteCount();
  startSession();
  $('#reader').classList.remove('immersive');
  // In the cloud but not on this phone yet (new device, or auto-cleaned) → download it first
  if (item.cloud && window.Sync?.user && (item.fileGone || !(await DB.get('files', id)))) {
    $('#readerBody').innerHTML = `<div class="link-view"><p>☁ Downloading from your cloud…</p><p class="muted small">${fmtSize(item.size)}</p></div>`;
    await Sync.download(item);
    if (!R || R.item !== item) return;
    $('#readerBody').innerHTML = '';
  }
  if (item.fileGone) { $('#readerBody').innerHTML = `<div class="link-view"><p>The file isn't on this phone any more (auto-cleaned, or restored from a backup).</p><p class="muted">Your notes and progress are kept in the Notebook. Add the file again to read it.</p></div>`; return; }
  const rec = await DB.get('files', id);
  if (!rec) { $('#readerBody').innerHTML = `<div class="link-view">File missing.</div>`; return; }
  try {
    if (item.type === 'pdf') await openPdf(rec.blob);
    else await openTextLike(rec.blob, item.type);
  } catch (e) {
    console.error(e);
    $('#readerBody').innerHTML = `<div class="link-view"><p>Couldn't open this file.</p><p class="muted small">${esc(e.message)}</p></div>`;
  }
}

function openLink(item) {
  item.lastOpened = Date.now(); DB.put('items', item);
  window.open(item.url, '_blank', 'noopener');
  setTimeout(() => { toast('Update progress from ⋯ when you come back'); refresh(); }, 400);
}

async function closeReader() {
  if (!R) return;
  await saveProgress(true);
  const it = R.item, sess = R.sess && { ...R.sess, title: it.title, type: it.type, progress: it.done ? 100 : it.progress || 0,
    seenNow: (it.seen || []).length, words: NOTES.filter(n => n.itemId === it.id && (n.created || 0) >= R.sess.at).length };
  R.cleanup.forEach(fn => fn());
  if (R.pdf) R.pdf.destroy();
  R = null;
  $('#reader').classList.add('hidden'); $('#readerBody').innerHTML = ''; hideSelBar();
  if (updateReady) return location.reload();
  await refresh();
  window.Sync?.soon();
  if (sess && sess.sec >= 60) showSessionSummary(sess);
}
$('#readerBack').onclick = () => history.back();
// Android back button: first closes an open panel, then the reader.
window.addEventListener('popstate', () => {
  if (!$('#sheet').classList.contains('hidden')) { closeSheet(); if (R) history.pushState({ reader: R.item.id }, ''); return; }
  if (R) closeReader();
});

// Called whenever position changes. Writes to DB at most every ~1.5s (debounced).
function setPosition(pos, progress) {
  const i = R.item;
  i.position = Object.assign(i.position || {}, pos);
  i.progress = Math.max(i.done ? 100 : 0, Math.min(100, Math.round(progress)));
  $('#readerProgress').style.width = i.progress + '%';
  $('#readerPos').textContent = i.type === 'pdf' ? `Page ${pos.page} of ${i.totalPages}, ${i.progress}% read` : `${i.progress}% read`;
  saveProgressDebounced();
}
async function saveProgress() { if (R) await DB.put('items', R.item); }
const saveProgressDebounced = debounce(saveProgress, 1500);
document.addEventListener('visibilitychange', () => { if (document.hidden) { saveProgress(); window.Sync?.soon(); } });

// Display options (zoom for PDF, font size for text)
$('#readerDisplay').onclick = () => {
  const isPdf = R?.item.type === 'pdf';
  const body = openSheet(`
    <h3>Display</h3>
    <label class="f">${isPdf ? 'Zoom' : 'Text size'}</label>
    <div class="seg"><button id="dMinus">A−</button><button id="dReset">Reset</button><button id="dPlus">A+</button></div>
    <label class="f">Theme</label>
    <div class="seg">${['light', 'sepia', 'dark'].map(t => `<button data-t="${t}" class="${S.theme === t ? 'on' : ''}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div>
    <label class="f">Picking words</label>
    <div class="seg" id="dPick"><button data-p="1" class="${S.pickMode ? 'on' : ''}">Long-press (no Google popup)</button><button data-p="0" class="${S.pickMode ? '' : 'on'}">Phone's own</button></div>
    ${isPdf ? `<label class="f">Go to page</label><div class="seg"><input id="dPage" type="number" min="1" max="${R.item.totalPages}" placeholder="1–${R.item.totalPages}"><button id="dGo">Go</button></div>` : ''}
    <div class="actions"><button class="btn" id="dDone">${R?.item.done ? 'Mark unfinished' : 'Mark this done ✓'}</button></div>`);
  const step = (d) => {
    if (isPdf) { S.zoom = d === 0 ? 1 : Math.min(3, Math.max(0.6, +(S.zoom + d * 0.15).toFixed(2))); saveSettings(); pdfRelayout(); }
    else { S.fontSize = d === 0 ? 18 : Math.min(30, Math.max(13, S.fontSize + d)); saveSettings(); applyFontSize(); }
  };
  $$('#dPick button', body).forEach(b => b.onclick = () => { S.pickMode = b.dataset.p === '1'; saveSettings(); applyPickMode(); $$('#dPick button').forEach(x => x.classList.toggle('on', x === b)); });
  $('#dMinus').onclick = () => step(-1); $('#dPlus').onclick = () => step(1); $('#dReset').onclick = () => step(0);
  $$('[data-t]', body).forEach(b => b.onclick = () => { setTheme(b.dataset.t); $$('[data-t]', body).forEach(x => x.classList.toggle('on', x === b)); });
  if (isPdf) $('#dGo').onclick = () => { const p = +$('#dPage').value; if (p) { pdfGoTo(p); closeSheet(); } };
  $('#dDone').onclick = async () => { R.item.done = !R.item.done; if (R.item.done) R.item.progress = 100; await saveProgress(); closeSheet(); toast(R.item.done ? 'Marked done' : 'Marked unfinished'); };
};
$('.reader-title').onclick = () => $('#readerDisplay').click();

/* ----- Selection bar: appears when you select text in any document ----- */
let lastSel = null;   // {text, page, context}
function onSelection(doc, pageResolver, contextResolver) {
  const handler = () => {
    if (S.pickMode) return;            // tap mode handles its own picking
    const sel = doc.getSelection();
    const text = sel ? sel.toString().trim() : '';
    if (text && text.length < 2000) {
      const anchor = sel.anchorNode;
      lastSel = { text, page: pageResolver(anchor), context: contextResolver ? contextResolver(anchor, text) : '' };
      showSelBar();
    } else {
      // small delay: on phones, tapping the bar can clear the selection before the tap registers
      clearTimeout(onSelection._t); onSelection._t = setTimeout(hideSelBar, 600);
    }
  };
  doc.addEventListener('selectionchange', handler);
  R.cleanup.push(() => doc.removeEventListener('selectionchange', handler));
}
function showSelBar() {
  clearTimeout(onSelection._t);
  const bar = $('#selBar');
  bar.classList.toggle('top', !S.pickMode);
  $('#selText').textContent = lastSel ? '“' + lastSel.text.slice(0, 60) + (lastSel.text.length > 60 ? '…' : '') + '”' : '';
  $('#selHint').textContent = S.pickMode && pick && !pick.extended ? 'tap another word to make it a phrase' : '';
  bar.classList.remove('hidden');
}
function hideSelBar() { $('#selBar').classList.add('hidden'); }

/* ----- Tap mode: tap a word to pick it; tap a second word to pick everything between.
   The phone's own text selection is switched off in this mode, so Google's "Touch to Search"
   panel and the Copy/Select all menu never pop up over the bar. ----- */
let pick = null;   // {doc, win, anchor: Range, range: Range, extended}
const isWordChar = (c) => /[\p{L}\p{N}'’\-]/u.test(c || '');
function wordRangeAt(doc, x, y) {
  const r = doc.caretRangeFromPoint?.(x, y);
  const node = r?.startContainer;
  if (!node || node.nodeType !== 3) return null;
  const t = node.textContent; let i = r.startOffset;
  if (!isWordChar(t[i])) { if (isWordChar(t[i - 1])) i--; else return null; }
  let s = i, e = i;
  while (s > 0 && isWordChar(t[s - 1])) s--;
  while (e < t.length && isWordChar(t[e])) e++;
  while (e > s && /[-'’]/.test(t[e - 1])) e--;
  const wr = doc.createRange(); wr.setStart(node, s); wr.setEnd(node, e);
  const b = wr.getBoundingClientRect();     // make sure the finger was actually on this word
  if (x < b.left - 14 || x > b.right + 14 || y < b.top - 14 || y > b.bottom + 14) return null;
  return wr;
}
function rangeText(range) {
  // PDF text is split into many small pieces; join them with spaces so words don't glue together
  const el = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
  if (!el.closest('.textLayer') && !el.querySelector?.('.textLayer')) return range.toString().replace(/\s+/g, ' ').trim();
  const doc = range.startContainer.ownerDocument, parts = [];
  const w = doc.createTreeWalker(range.commonAncestorContainer.nodeType === 3 ? range.commonAncestorContainer.parentNode : range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  for (let n = w.currentNode; n; n = w.nextNode()) {
    if (n.nodeType !== 3 || !range.intersectsNode(n)) continue;
    let t = n.textContent;
    if (n === range.endContainer) t = t.slice(0, range.endOffset);
    if (n === range.startContainer) t = t.slice(range.startOffset);
    parts.push(t);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}
function paintPick() {
  const hl = pick?.win.CSS?.highlights;
  if (hl && pick.win.Highlight) hl.set('padhai-pick', new pick.win.Highlight(pick.range));
}
function clearPick() {
  if (pick?.win.CSS?.highlights) pick.win.CSS.highlights.delete('padhai-pick');
  pick = null;
}
// Tap = show/hide the bars. Long-press a word = pick it (our own long-press, so the phone's
// selection menu and Google's panel never appear). While a word is picked, tap another word = phrase.
function enableTapPick(target, doc, win, pageResolver, contextResolver) {
  const INTERACTIVE = 'a,button,input,select,textarea,summary,label,video,audio';
  let lp = null, swallowClick = false;
  const finishPick = () => {
    paintPick();
    const text = rangeText(pick.range).slice(0, 2000);
    lastSel = { text, page: pageResolver(pick.range.startContainer), context: contextResolver ? contextResolver(pick.range.startContainer, text) : '' };
    showSelBar();
  };
  const pickAt = async (x, y) => {
    let wr = wordRangeAt(doc, x, y);
    if (!wr && R?.pdf) {    // page drawn but its text layer not built yet → build it, then try again
      const el = doc.elementFromPoint(x, y)?.closest('.pdf-page');
      if (el) { await ensureTextLayer(+el.dataset.page); wr = wordRangeAt(doc, x, y); }
    }
    if (!wr) {
      const pg = R?.pdf ? +(doc.elementFromPoint(x, y)?.closest('.pdf-page')?.dataset.page || 0) : 0;
      const scanned = pg && (R.pageText?.[pg] || '').replace(/\s/g, '').length < 10;
      navigator.vibrate?.(12);
      typeWordSheet(pg || null, scanned);
      return false;
    }
    clearPick(); pick = { doc, win, anchor: wr, range: wr, extended: false };
    navigator.vibrate?.(12);
    finishPick(); return true;
  };
  const down = (e) => {
    if (!S.pickMode || !e.isPrimary || e.target.closest?.(INTERACTIVE)) { cancel(); return; }
    const x = e.clientX, y = e.clientY;
    lp = { x, y, t: setTimeout(() => { lp = null; swallowClick = true; pickAt(x, y); }, 450) };
  };
  const cancel = () => { if (lp) { clearTimeout(lp.t); lp = null; } };
  const move = (e) => { if (lp && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 10) cancel(); };
  const click = (e) => {
    if (swallowClick) { swallowClick = false; return; }
    if (e.target.closest?.(INTERACTIVE)) return;
    if (S.pickMode && pick && pick.doc === doc && !pick.extended) {      // extend to a phrase
      const wr = wordRangeAt(doc, e.clientX, e.clientY);
      if (wr && pick.anchor.compareBoundaryPoints(Range.START_TO_START, wr) !== 0) {
        const a = pick.anchor, range = doc.createRange();
        if (a.compareBoundaryPoints(Range.START_TO_START, wr) < 0) { range.setStart(a.startContainer, a.startOffset); range.setEnd(wr.endContainer, wr.endOffset); }
        else { range.setStart(wr.startContainer, wr.startOffset); range.setEnd(a.endContainer, a.endOffset); }
        pick.range = range; pick.extended = true; finishPick(); return;
      }
    }
    if (pick) { clearPick(); hideSelBar(); return; }
    if (doc.getSelection()?.toString()) return;
    $('#reader').classList.toggle('immersive');                         // plain tap: show / hide bars
  };
  const ctx = (e) => { if (S.pickMode) e.preventDefault(); };
  target.addEventListener('pointerdown', down, { passive: true });
  target.addEventListener('pointermove', move, { passive: true });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => target.addEventListener(ev, cancel, { passive: true }));
  target.addEventListener('click', click);
  target.addEventListener('contextmenu', ctx);
  R.cleanup.push(() => {
    target.removeEventListener('pointerdown', down); target.removeEventListener('pointermove', move);
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => target.removeEventListener(ev, cancel));
    target.removeEventListener('click', click); target.removeEventListener('contextmenu', ctx); clearPick();
  });
}
function applyPickMode() {
  document.body.classList.toggle('pick-mode', !!S.pickMode);
  R?.frameDoc?.documentElement.classList.toggle('padhai-pick', !!S.pickMode);
  clearPick(); hideSelBar();
}
// Selection bar buttons (＋ Word, ＋ Question, Meaning, Ask AI, Copy, ✕)
$$('#selBar button').forEach(b => {
  b.addEventListener('pointerdown', e => e.preventDefault());   // keeps the text selected while tapping
  b.addEventListener('click', () => selAction(b.dataset.act));
});
async function selAction(act) {
  if (!lastSel || !R) return;
  const s = lastSel;
  if (act === 'clear') { clearPick(); hideSelBar(); window.getSelection()?.removeAllRanges(); return; }
  if (act === 'copy') return copyText(s.text);
  if (act === 'say') return speak(s.text);
  if (act === 'word') {
    const n = await addNote({ kind: 'word', text: s.text, page: s.page, context: s.context });
    clearPick(); hideSelBar(); toast(`Saved “${n.text.slice(0, 30)}” · finding meaning…`, 8000);
    fillMeaning(n).then(ok => toast(ok ? `“${n.text.slice(0, 30)}” saved with meaning ✓` : `“${n.text.slice(0, 30)}” saved — meaning not found, add it in Notebook`, 3500));
    return;
  }
  if (act === 'question') return askQuestionSheet(s);
  if (act === 'meaning') return showMeaning(s);
  if (act === 'ai') return askAI({ question: `Explain this in simple terms: "${s.text}"`, selection: s.text, context: s.context, page: s.page, item: R.item });
}

function askQuestionSheet(s) {
  openSheet(`
    <h3>Save a question</h3>
    ${s?.text ? `<div class="quote">${esc(s.text.slice(0, 300))}</div>` : ''}
    <label class="f">Your question</label>
    <textarea id="qText" placeholder="What do I want to ask about this?">${s?.text ? '' : ''}</textarea>
    <div class="actions">
      <button class="btn" id="qSave">Save for later</button>
      <button class="btn primary" id="qAsk">Save & ask AI</button>
    </div>`);
  setTimeout(() => $('#qText').focus(), 50);
  const save = async () => {
    const q = $('#qText').value.trim() || (s?.text ? `What does this mean: "${s.text}"` : '');
    if (!q) return null;
    return addNote({ kind: 'question', text: q, quote: s?.text || '', page: s?.page, context: s?.context || '' });
  };
  $('#qSave').onclick = async () => { if (await save()) { closeSheet(); toast('Saved to Notebook → Questions'); } };
  $('#qAsk').onclick = async () => {
    const note = await save(); if (!note) return;
    askAI({ question: note.text, selection: note.quote, context: note.context, page: note.page, item: R?.item, noteId: note.id });
  };
}

/* ---------------- 7. PDF ENGINE ---------------- */
// Strategy: create an empty placeholder <div> for every page with the right height,
// then only render pages near the screen (IntersectionObserver). Far-away pages are
// cleared to keep memory low — important for 300+ page books on a phone.
pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';

async function openPdf(blob) {
  const data = new Uint8Array(await blob.arrayBuffer());
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  R.pdf = pdf; R.pageText = {};
  R.visible = new Set();          // pages on or near the screen (reported by IntersectionObserver)
  R.live = new Map();             // pages currently drawn: n -> {canvas, scale}
  R.item.totalPages = pdf.numPages;
  R.seen = new Set(R.item.seen || []);
  const first = await pdf.getPage(1);
  R.baseVp = first.getViewport({ scale: 1 });       // assume page 1's shape for all placeholders
  R.pageSizes = {};                                  // real sizes filled in as pages render

  const body = $('#readerBody');
  body.classList.add('pdf-mode');                    // CSS: browser handles 1-finger scroll only, we handle pinch
  R.cleanup.push(() => body.classList.remove('pdf-mode'));
  const wrap = document.createElement('div'); wrap.className = 'pdf-pages';
  for (let n = 1; n <= pdf.numPages; n++) {
    const d = document.createElement('div'); d.className = 'pdf-page'; d.dataset.page = n;
    d.innerHTML = `<span class="pload">${n}</span>`;
    wrap.appendChild(d);
  }
  body.appendChild(wrap);
  R.wrap = wrap;
  sizePlaceholders();

  const io = new IntersectionObserver(entries => {
    for (const e of entries) { const n = +e.target.dataset.page; e.isIntersecting ? R.visible.add(n) : R.visible.delete(n); }
    schedule();
  }, { root: body, rootMargin: '100% 0px' });       // one screen of look-ahead above and below
  $$('.pdf-page', wrap).forEach(p => io.observe(p));
  R.cleanup.push(() => io.disconnect());

  // track current page on scroll
  const onScroll = () => { if (!R.ticking) { R.ticking = true; requestAnimationFrame(() => { R.ticking = false; if (R?.wrap) { trackPdfPage(); schedule(); } }); } };
  body.addEventListener('scroll', onScroll, { passive: true });
  R.cleanup.push(() => body.removeEventListener('scroll', onScroll));

  enablePinch(body);
  enableImmersive(body, body);

  // re-fit only when the WIDTH changes (rotation). Keyboard / toolbar height changes are ignored.
  let lastW = body.clientWidth;
  const onResize = debounce(() => { if (R?.wrap && Math.abs(body.clientWidth - lastW) > 20) { lastW = body.clientWidth; pdfRelayout(); } }, 250);
  window.addEventListener('resize', onResize); R.cleanup.push(() => window.removeEventListener('resize', onResize));

  const pdfPageOf = (node) => { const el = node?.nodeType === 1 ? node : node?.parentElement; return +(el?.closest('.pdf-page')?.dataset.page) || R.curPage; };
  onSelection(document, pdfPageOf, (node, text) => pageContext(pdfPageOf(node), text));
  enableTapPick(body, document, window, pdfPageOf, (node, text) => pageContext(pdfPageOf(node), text));
  if (!S.pickTip2) { S.pickTip2 = true; saveSettings(); setTimeout(() => toast('Tip: long-press a word to save it or see its meaning. Tap the page to show/hide the bars.', 5000), 800); }

  // resume where you left off
  pdfGoTo(R.item.position?.page || 1, R.item.position?.offset || 0);
  trackPdfPage();
  schedule();
}

function pageScale(n) {
  const vp = R.pageSizes[n] || R.baseVp;
  const avail = Math.min($('#readerBody').clientWidth, 1100) - 8;
  return +((avail / vp.width) * S.zoom).toFixed(4);
}
function sizePlaceholders() {
  $$('.pdf-page', R.wrap).forEach(d => {
    const n = +d.dataset.page, vp = R.pageSizes[n] || R.baseVp, s = pageScale(n);
    d.style.width = Math.floor(vp.width * s) + 'px'; d.style.height = Math.floor(vp.height * s) + 'px';
  });
}
// Zoom / rotation: resize the boxes but KEEP the old drawings (stretched, slightly blurry) until the
// sharp version is ready — so you never stare at a white page.
function pdfRelayout() {
  if (!R?.pdf) return;
  const keep = R.curPage || 1, off = R.item.position?.offset || 0;
  $$('.textLayer', R.wrap).forEach(t => t.remove());     // text positions depend on scale; rebuilt on redraw
  sizePlaceholders(); pdfGoTo(keep, off);
  schedule();
}

/* Render queue: ONE page at a time, nearest to where you are first, at most ~6 pages kept in memory.
   This is what keeps a 600-page book smooth on a phone. */
const MAX_LIVE = 6;
function schedule() {
  if (!R?.pdf || R.pumping) return;
  R.pumping = true;
  const pdf = R.pdf;
  pump(pdf).catch(e => console.warn('render', e)).finally(() => { if (R?.pdf === pdf) { R.pumping = false; if (R.again) { R.again = false; schedule(); } } });
}
async function pump(pdf) {
  while (R?.pdf === pdf) {
    const cur = R.curPage || 1;
    const dist = (n) => Math.abs(n - cur);
    // forget far-away pages to save memory
    const keep = Math.max(MAX_LIVE, R.visible.size + 1);
    if (R.live.size > keep) {
      [...R.live.keys()].filter(n => !R.visible.has(n)).sort((a, b) => dist(b) - dist(a))
        .slice(0, R.live.size - keep).forEach(evictPage);
    }
    const next = [...R.visible].sort((a, b) => dist(a) - dist(b)).find(n => R.live.get(n)?.scale !== pageScale(n));
    if (!next) return;
    await drawPage(pdf, next);
  }
}
function evictPage(n) {
  const l = R.live.get(n); if (!l) return;
  l.canvas.width = 0; l.canvas.height = 0; l.canvas.remove();
  R.live.delete(n);
  const holder = R.wrap.querySelector(`[data-page="${n}"]`);
  holder?.querySelector('.textLayer')?.remove(); holder?.classList.remove('ready');
}
async function drawPage(pdf, n) {
  const page = await pdf.getPage(n);
  if (R?.pdf !== pdf) return;
  const base = page.getViewport({ scale: 1 });
  if (!R.pageSizes[n] && (Math.abs(base.width - R.baseVp.width) > 1 || Math.abs(base.height - R.baseVp.height) > 1)) { R.pageSizes[n] = base; sizePlaceholders(); }
  const scale = pageScale(n), vp = page.getViewport({ scale });
  // sharpness: up to 2× pixels, but never more than ~5 megapixels per page (Chrome drops big canvases → white pages)
  let q = Math.min(window.devicePixelRatio || 1, 2);
  if (vp.width * vp.height * q * q > 5e6) q = Math.sqrt(5e6 / (vp.width * vp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width * q); canvas.height = Math.floor(vp.height * q);
  try {
    await page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport: vp, transform: q !== 1 ? [q, 0, 0, q, 0, 0] : null }).promise;
  } catch { canvas.width = 0; return; }
  if (R?.pdf !== pdf) { canvas.width = 0; return; }
  const holder = R.wrap.querySelector(`[data-page="${n}"]`);
  const old = R.live.get(n);
  if (old) { old.canvas.remove(); old.canvas.width = 0; }
  holder.querySelector('.textLayer')?.remove();
  holder.prepend(canvas); holder.classList.add('ready');
  const entry = { canvas, scale }; R.live.set(n, entry);
  // invisible text layer (lets you pick words) — built after a pause so scrolling stays smooth
  await new Promise(r => setTimeout(r, 30));
  if (R?.pdf !== pdf || R.live.get(n) !== entry || Math.abs(n - (R.curPage || 1)) > 2) return;
  const tc = await page.getTextContent();
  if (R?.pdf !== pdf || R.live.get(n) !== entry) return;
  R.pageText[n] = tc.items.map(i => i.str).join(' ').replace(/\s+/g, ' ');
  const tl = document.createElement('div'); tl.className = 'textLayer';
  tl.style.setProperty('--scale-factor', vp.scale);
  holder.appendChild(tl);
  await pdfjsLib.renderTextLayer({ textContentSource: tc, container: tl, viewport: vp }).promise.catch(() => {});
}
// Text layer for a page that's drawn but doesn't have one yet (e.g. you long-pressed further down)
async function ensureTextLayer(n) {
  const l = R?.live.get(n), holder = R?.wrap?.querySelector(`[data-page="${n}"]`);
  if (!l || !holder || holder.querySelector('.textLayer')) return;
  const page = await R.pdf.getPage(n), vp = page.getViewport({ scale: l.scale }), tc = await page.getTextContent();
  R.pageText[n] = tc.items.map(i => i.str).join(' ').replace(/\s+/g, ' ');
  const tl = document.createElement('div'); tl.className = 'textLayer'; tl.style.setProperty('--scale-factor', vp.scale);
  holder.appendChild(tl);
  await pdfjsLib.renderTextLayer({ textContentSource: tc, container: tl, viewport: vp }).promise.catch(() => {});
}

function trackPdfPage() {
  if (!R?.wrap) return;
  const body = $('#readerBody'), mid = body.scrollTop + body.clientHeight * 0.35;
  const pages = R.wrap.children;
  let lo = 0, hi = pages.length - 1;                 // binary search: last page whose top <= mid
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (pages[m].offsetTop <= mid) lo = m; else hi = m - 1; }
  const n = lo + 1, el = pages[lo];
  const offset = (body.scrollTop - el.offsetTop) / el.offsetHeight;   // where inside the page you are
  const i = R.item;
  if (n !== R.curPage) {
    // a page counts as "read" once you've stayed on it for 3 seconds (skimming/jumping past doesn't count)
    clearTimeout(R.seenT);
    R.seenT = setTimeout(() => { if (R?.curPage === n && !R.seen.has(n)) { R.seen.add(n); i.seen = [...R.seen]; trackPdfPage(); } }, 3000);
  }
  R.curPage = n;
  i.maxPage = Math.max(i.maxPage || 0, n);
  // "% read" = share of pages you actually read
  const prog = i.totalPages ? (R.seen.size / i.totalPages) * 100 : 0;
  setPosition({ page: n, offset: +offset.toFixed(3) }, R.seen.size >= i.totalPages ? 100 : Math.min(99, prog));
}
function pdfGoTo(n, offset = 0) {
  R.jumpAt = Date.now();                 // a jump shouldn't hide the top bar
  n = Math.max(1, Math.min(n, R.item.totalPages));
  const el = R.wrap.querySelector(`[data-page="${n}"]`);
  $('#readerBody').scrollTop = el.offsetTop + Math.max(0, offset) * el.offsetHeight;
}
function pageContext(n, sel) {
  const t = R.pageText?.[n] || ''; const at = t.indexOf(sel.slice(0, 40));
  if (at < 0) return t.slice(0, 1500);
  return t.slice(Math.max(0, at - 700), at + sel.length + 700);
}

/* ---------------- 8. HTML / MARKDOWN / TEXT ---------------- */
async function openTextLike(blob, type) {
  const raw = await blob.text();
  const body = $('#readerBody');
  if (type === 'html') {
    // Downloaded artifacts are full web pages: show them in an iframe so their own styles work.
    // NOTE: scripts are allowed so interactive artifacts work. Only add files you trust.
    const fr = document.createElement('iframe');
    fr.setAttribute('sandbox', 'allow-same-origin allow-scripts allow-popups allow-forms');
    fr.srcdoc = raw;
    body.appendChild(fr);
    await new Promise(r => fr.onload = r);
    const win = fr.contentWindow, doc = fr.contentDocument;
    R.frame = fr;
    applyFontSize();
    const scroller = () => doc.scrollingElement || doc.documentElement;
    const track = () => {
      const s = scroller(), max = s.scrollHeight - win.innerHeight;
      const frac = max > 0 ? s.scrollTop / max : 1;
      setPosition({ frac: +frac.toFixed(4) }, furthest(frac));
    };
    win.addEventListener('scroll', debounce(track, 120), { passive: true });
    const restore = () => { const s = scroller(); s.scrollTop = (R.item.position?.frac || 0) * (s.scrollHeight - win.innerHeight); };
    restore(); setTimeout(restore, 400); setTimeout(() => { restore(); track(); }, 1200);   // re-apply after fonts/images load
    const st = doc.createElement('style');
    st.textContent = '::highlight(padhai-pick){background-color:rgba(250,204,21,.55)} html.padhai-pick body{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}';
    doc.head.appendChild(st);
    R.frameDoc = doc; applyPickMode();
    enableImmersive(win, scroller());
    ['scroll', 'click', 'touchstart'].forEach(ev => doc.addEventListener(ev, markActive, { passive: true }));
    onSelection(doc, () => null, (node, text) => surround(doc.body.innerText, text));
    enableTapPick(doc, doc, win, () => null, (node, text) => surround(doc.body.innerText, text));
    return;
  }
  // Markdown and plain text render directly in the app with our reading styles
  const div = document.createElement('article'); div.className = 'prose';
  div.innerHTML = type === 'md' ? marked.parse(raw) : `<pre>${esc(raw)}</pre>`;
  body.appendChild(div);
  applyFontSize();
  const track = () => {
    const max = body.scrollHeight - body.clientHeight;
    const frac = max > 0 ? body.scrollTop / max : 1;
    setPosition({ frac: +frac.toFixed(4) }, furthest(frac));
  };
  const onScroll = debounce(track, 120);
  body.addEventListener('scroll', onScroll, { passive: true });
  R.cleanup.push(() => body.removeEventListener('scroll', onScroll));
  enableImmersive(body, body);
  enablePinch(body);
  body.scrollTop = (R.item.position?.frac || 0) * (body.scrollHeight - body.clientHeight);
  track();
  onSelection(document, () => null, (node, text) => surround(div.innerText, text));
  enableTapPick(div, document, window, () => null, (node, text) => surround(div.innerText, text));
}
// % read = furthest point you've scrolled to, so scrolling back up doesn't reduce it
function furthest(frac) { R.item.maxFrac = Math.max(R.item.maxFrac || 0, frac); return R.item.maxFrac > 0.985 ? 100 : R.item.maxFrac * 100; }
function surround(full, sel) {
  const at = full.indexOf(sel.slice(0, 40));
  return at < 0 ? full.slice(0, 1500) : full.slice(Math.max(0, at - 700), at + sel.length + 700);
}
function applyFontSize() {
  if (!R) return;
  const prose = $('#readerBody .prose'); if (prose) prose.style.fontSize = S.fontSize + 'px';
  if (R.frame?.contentDocument?.body) R.frame.contentDocument.body.style.zoom = (S.fontSize / 18).toFixed(2);
}

/* ---------------- 9. NOTEBOOK ---------------- */
let NOTES = [];
let noteFilter = 'all';

async function addNote(o) {
  const n = Object.assign({ id: uid(), created: Date.now(), answer: '', itemId: R?.item.id || '', itemTitle: R?.item.title || '', page: null, context: '' }, o);
  await DB.put('notes', n); NOTES.push(n); updateNoteCount(); return n;
}
function updateNoteCount() {
  if (!R) return;
  const c = NOTES.filter(n => n.itemId === R.item.id).length;
  $('#noteCount').textContent = c || '';
}

function noteCard(n, opts = {}) {
  const src = n.itemTitle ? `${esc(n.itemTitle)}${n.page ? ', page ' + n.page : ''}` : '';
  return `<li class="note${n.pending ? ' pending' : ''}" data-id="${n.id}">
    <div class="kind ${n.kind}">${{ word: 'Word', question: 'Question', note: 'Note' }[n.kind]}${n.answer || n.kind === 'note' ? '' : ', no answer yet'}${n.meaningSrc ? `, meaning from ${n.meaningSrc}` : ''}</div>
    ${n.quote ? `<div class="quote small">${esc(n.quote.slice(0, 200))}</div>` : ''}
    <div class="wordrow"><div class="text" contenteditable="plaintext-only" spellcheck="false" data-edit="${n.id}">${esc(n.text)}</div>${n.kind === 'word' ? `<button class="icon-btn say" data-a="say" aria-label="Hear ${esc(n.text)}">${SPEAK_SVG}</button>` : ''}</div>
    ${n.phonetic ? `<div class="phon">${esc(n.phonetic)}</div>` : ''}
    ${src && !opts.hideSrc ? `<div class="src" data-open="${n.itemId}" data-page="${n.page || ''}">${src}</div>` : ''}
    <textarea data-ans="${n.id}" placeholder="${n.pending ? 'Finding meaning…' : n.kind === 'word' ? 'Meaning… (or tap Meaning)' : n.kind === 'note' ? 'Note…' : 'Answer…'}">${esc(n.answer)}</textarea>
    ${n.kind === 'word' ? `<div class="example" contenteditable="plaintext-only" spellcheck="false" data-ex="${n.id}" data-ph="Add an everyday example sentence">${esc(n.example || '')}</div>` : ''}
    <div class="actions">
      ${n.kind === 'word' ? `<button data-a="meaning">${n.answer ? 'Other meanings' : 'Find meaning'}</button>` : ''}
      ${n.kind !== 'note' ? `<button data-a="ai">Ask AI</button>` : ''}
      <button data-a="copy">Copy</button>
      <button data-a="del">Delete</button>
    </div>
  </li>`;
}
function wireNotes(container) {
  $$('textarea[data-ans]', container).forEach(t => t.oninput = debounce(async () => {
    const n = NOTES.find(x => x.id === t.dataset.ans); n.answer = t.value; await DB.put('notes', n);
  }, 500));
  $$('[data-ex]', container).forEach(el => el.onblur = async () => {
    const n = NOTES.find(x => x.id === el.dataset.ex), t = el.innerText.trim();
    if (n && t !== (n.example || '')) { n.example = t; await DB.put('notes', n); }
  });
  $$('[data-edit]', container).forEach(el => el.onblur = async () => {
    const n = NOTES.find(x => x.id === el.dataset.edit), t = el.innerText.trim();
    if (n && t && t !== n.text) { n.text = t; await DB.put('notes', n); toast('Updated'); }
  });
  $$('.note', container).forEach(li => {
    const n = NOTES.find(x => x.id === li.dataset.id);
    $$('[data-a]', li).forEach(b => b.onclick = async () => {
      const a = b.dataset.a;
      if (a === 'copy') copyText(n.text + (n.answer ? '\n\n' + n.answer : ''));
      if (a === 'del') { if (!confirm('Delete this?')) return; await DB.del('notes', n.id); window.Sync?.tombstone('notes', n.id); NOTES = NOTES.filter(x => x !== n); li.remove(); updateNoteCount(); }
      if (a === 'meaning') showMeaning({ text: n.text, noteId: n.id, context: n.context });
      if (a === 'say') speak(n.text);
      if (a === 'ai') askAI({ question: n.kind === 'word' ? `Explain "${n.text}" in simple terms with an example.` : n.text, selection: n.quote || '', context: n.context, page: n.page, item: ITEMS.find(i => i.id === n.itemId), noteId: n.id });
    });
    const src = $('[data-open]', li);
    if (src) src.onclick = async () => {
      const it = ITEMS.find(i => i.id === src.dataset.open); if (!it) return toast('Source was deleted');
      if (src.dataset.page && it.type === 'pdf') { it.position = { page: +src.dataset.page, offset: 0 }; await DB.put('items', it); }
      closeSheet(); if (R) await closeReader(); openReader(it.id);
    };
  });
}

function renderNotebook() {
  const due = dueCards();
  $('#reviseInfo').textContent = due.length ? `${due.length} ${due.length > 1 ? 'cards' : 'card'} due today` : 'Nothing due. Words and questions with an answer become cards.';
  $('#reviseBtn').disabled = !due.length;
  let list = NOTES.slice().sort((a, b) => b.created - a.created);
  if (noteFilter === 'open') list = list.filter(n => n.kind !== 'note' && !n.answer);
  else if (noteFilter !== 'all') list = list.filter(n => n.kind === noteFilter);
  $('#noteList').innerHTML = list.map(n => noteCard(n)).join('');
  $('#notesEmpty').classList.toggle('hidden', list.length > 0);
  wireNotes($('#noteList'));
}
wireQuickAdd('#qaInput', '#qaBtn');
$$('#noteFilters .chip').forEach(c => c.onclick = () => {
  noteFilter = c.dataset.f; $$('#noteFilters .chip').forEach(x => x.classList.toggle('active', x === c)); renderNotebook();
});

// Per-document notes panel inside the reader (includes a free notes box for case answers)
$('#readerNotes').onclick = () => {
  if (!R) return;
  const mine = NOTES.filter(n => n.itemId === R.item.id).sort((a, b) => (a.page || 0) - (b.page || 0) || a.created - b.created);
  const body = openSheet(`
    <h3>Notes for this document</h3>
    <div class="quickadd"><textarea id="rqaInput" rows="1" enterkeyhint="done" placeholder="Add a word — meaning added automatically"></textarea><button class="btn primary" id="rqaBtn">Add</button></div>
    <label class="f">Your notes / case answers (autosaves)</label>
    <textarea id="docNotes" style="min-height:140px" placeholder="Write your answer to the case, key takeaways, frameworks…">${esc(R.item.notes || '')}</textarea>
    <div class="actions"><button class="btn" id="newQ">＋ Question</button><button class="btn" id="newN">＋ Note${R.item.type === 'pdf' ? ' on this page' : ''}</button></div>
    <ul class="note-list" style="margin-top:14px">${mine.map(n => noteCard(n, { hideSrc: false })).join('') || '<p class="muted">Nothing saved yet. Select text while reading to save words or questions.</p>'}</ul>`);
  $('#docNotes').oninput = debounce(async (e) => { R.item.notes = e.target.value; await saveProgress(); }, 500);
  wireQuickAdd('#rqaInput', '#rqaBtn', () => ({ page: R.curPage || null, context: R.curPage ? (R.pageText?.[R.curPage] || '').slice(0, 1500) : '' }), () => $('#readerNotes').click());
  $('#newQ').onclick = () => askQuestionSheet({ text: '', page: R.curPage || null, context: R.curPage ? R.pageText?.[R.curPage]?.slice(0, 1500) : '' });
  $('#newN').onclick = async () => {
    const t = prompt('Note:'); if (!t) return;
    await addNote({ kind: 'note', text: t, page: R.curPage || null }); $('#readerNotes').click();
  };
  wireNotes(body);
};

/* ---------------- 10. MEANING + AI ---------------- */
// Gemini, made resilient:
//  • asks Google which models YOUR key can use (no guessing names like "3.5" vs "3.5-flash")
//  • if a model is busy/overloaded or out of free quota, quietly tries the next one
//  • remembers the last model that worked and tries it first next time
const AI_FALLBACK = ['gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function discoverModels(force) {
  if (!S.aiKey) return [];
  if (!force && S.aiModels?.length && Date.now() - (S.aiModelsAt || 0) < 3 * 864e5) return S.aiModels;
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': S.aiKey } });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return S.aiModels || [];
    const skip = /image|tts|live|audio|transcri|embed|translate|omni|vision|robotics|computer|thinking-exp|learnlm|gemma/i;
    const ver = (n) => parseFloat((n.match(/(\d+(?:\.\d+)?)/) || [0, 0])[1]);
    const list = (d.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .filter(n => /flash/i.test(n) && !skip.test(n))
      // newest first; full Flash before Flash-Lite; stable before preview/experimental; aliases (…-latest) first
      .sort((a, b) => (/latest/.test(b) - /latest/.test(a)) || (ver(b) - ver(a)) || (/lite/.test(a) - /lite/.test(b)) || (/preview|exp/.test(a) - /preview|exp/.test(b)) || a.localeCompare(b));
    S.aiModels = list.slice(0, 12); S.aiModelsAt = Date.now(); saveSettings();
    return S.aiModels;
  } catch { return S.aiModels || []; }
}
async function gemini(prompt, { timeoutMs = 25000 } = {}) {
  if (!S.aiKey) throw new Error('No Gemini key — add one in Settings');
  if (!navigator.onLine) throw new Error('You are offline');
  const found = await discoverModels();
  const order = [...new Set([S.aiModel, S.aiLastGood, ...found, ...AI_FALLBACK].filter(Boolean))].slice(0, 6);
  let last = '', busy = 0;
  for (const model of order) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeoutMs);
      let r, data;
      try {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.aiKey },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        });
        data = await r.json().catch(() => ({}));
      } catch (e) { clearTimeout(t); last = e.name === 'AbortError' ? 'took too long' : 'network error'; busy++; break; }
      clearTimeout(t);
      if (r.ok) {
        const text = data.candidates?.[0]?.content?.parts?.map(p => p.text).filter(Boolean).join('') || '';
        if (!text && data.promptFeedback?.blockReason) throw new Error('Google declined to answer this one (' + data.promptFeedback.blockReason + ')');
        if (S.aiLastGood !== model) { S.aiLastGood = model; saveSettings(); }
        gemini.lastModel = model;
        return text;
      }
      last = data.error?.message || 'HTTP ' + r.status;
      if (r.status === 400 && /API key|API_KEY/i.test(last)) throw new Error('Key not valid — copy it again from aistudio.google.com/apikey');
      if (r.status === 403) throw new Error('This key is not allowed to use Gemini (check it in AI Studio)');
      // busy: one quick retry on the first model only, then move on (other models usually have spare capacity)
      if (r.status === 503 || r.status === 500 || /overloaded|unavailable|try again/i.test(last)) { busy++; if (attempt === 0 && model === order[0]) { await sleep(1000); continue; } }
      break;   // 404 (no such model), 429 (this model's free quota used up), or still busy → next model
    }
  }
  if (busy) throw new Error("Google's AI is busy right now (tried " + order.length + ' models). Try again in a minute, or use "Ask Claude".');
  if (/quota|rate|exhausted|429/i.test(last)) throw new Error('Free AI limit reached for now — it resets within a minute to a day. Use "Ask Claude" meanwhile.');
  throw new Error(last);
}

// Tidy a picked/typed term: join words split across PDF lines ("manage- ment"), drop stray punctuation/quotes
function cleanTerm(t) {
  return t.replace(/(\p{L})-\s+(\p{L})/gu, '$1$2').replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})]+$/gu, '').trim().slice(0, 120);
}

// All the meanings we can find for a term. Returns { best, options[], phonetic, audio }.
//  • With a Gemini key: AI first — it sees the page text, so it picks the sense that fits your book
//    (without page text it uses the business/management sense).
//  • Dictionary / Wiktionary give several senses, so you can pick the right one if the first is off.
async function lookupMeaning(term, context, { aiOnly = false } = {}) {
  const t = cleanTerm(term), short = t && t.split(/\s+/).length <= 3;
  const out = { term: t, options: [], phonetic: '', audio: '' };
  const tasks = [];
  if (S.aiKey) tasks.push((async () => {
    const a = await gemini(`What does "${t}" mean?` +
      (context ? ` Use the sense it has in this passage:\n<<<${context.slice(0, 900)}>>>\n` : ` Use its most common meaning.`) +
      ` Reply in exactly two lines, plain text, no labels or preamble:\nLine 1: the meaning in ONE short, plain-English sentence (max 15 words), like a learner's dictionary; don't repeat the word.\n` +
      `Line 2: one natural everyday-life sentence that uses "${t}" in that sense (max 15 words).`);
    const [m, ex] = splitMeaning(a);
    if (m) out.options.unshift({ text: m, example: ex, source: context ? 'AI, using the page' : 'AI' });
  })().catch(() => {}));
  if (short && !aiOnly) {
    tasks.push((async () => {
      const r = await fetch('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(t.toLowerCase()));
      if (!r.ok) return;
      const d = await r.json();
      for (const e of d) {
        out.phonetic ||= e.phonetic || e.phonetics?.find(p => p.text)?.text || '';
        out.audio ||= e.phonetics?.find(p => p.audio)?.audio || '';
        for (const m of e.meanings) for (const def of m.definitions.slice(0, 2)) {
          if (out.options.filter(o => o.source === 'Dictionary').length >= 5) break;
          out.options.push({ text: `(${m.partOfSpeech}) ${def.definition}`, example: def.example || '', source: 'Dictionary' });
        }
      }
    })().catch(() => {}));
    tasks.push((async () => {
      const r = await fetch('https://en.wiktionary.org/api/rest_v1/page/definition/' + encodeURIComponent(t.replace(/\s+/g, '_')));
      if (!r.ok) return;
      const d = await r.json(), strip = (h) => new DOMParser().parseFromString(h || '', 'text/html').body.textContent.trim();
      for (const e of (d.en || []).slice(0, 3)) {
        const def = strip(e.definitions.find(x => strip(x.definition))?.definition);
        if (def.length > 8) out.options.push({ text: `(${e.partOfSpeech.toLowerCase()}) ${def}`, source: 'Wiktionary' });
      }
    })().catch(() => {}));
  }
  await Promise.all(tasks);
  // AI first, then dictionary, then Wiktionary; drop near-duplicates
  const rank = { 'AI, using the page': 0, AI: 0, Dictionary: 1, Wiktionary: 2 }, seen = new Set();
  out.options = out.options.sort((a, b) => rank[a.source] - rank[b.source])
    .filter(o => { const k = o.text.toLowerCase().replace(/\W+/g, '').slice(0, 60); if (seen.has(k)) return false; seen.add(k); return true; });
  out.best = out.options[0] || null;
  return out;
}

// AI reply → [meaning, example]
function splitMeaning(a) {
  const lines = (a || '').split('\n').map(l => l.replace(/^\s*(line\s*\d\s*:|meaning\s*:|example\s*:|e\.g\.,?|[-•*]|\d[.)])\s*/i, '').replace(/^["“]|["”]$/g, '').trim()).filter(Boolean);
  return [lines[0] || '', lines.slice(1).join(' ')];
}
// One everyday sentence using the word in the given sense
async function exampleFor(word, meaning) {
  try {
    const a = await gemini(`Write ONE natural everyday-life sentence (max 15 words) that uses "${word}" in this sense: ${meaning}. Only the sentence, no quotes.`);
    return a.trim().split('\n')[0].replace(/^["“]|["”]$/g, '');
  } catch { return ''; }
}

// Fill a saved word's meaning in the background (best guess; tap "Meanings" on the card to pick another)
async function fillMeaning(n) {
  n.pending = true; refreshNoteViews();
  const t = cleanTerm(n.text); if (t && t !== n.text) n.text = t;
  const r = await lookupMeaning(n.text, n.context);
  delete n.pending;
  if (r.best && !n.answer) { n.answer = r.best.text; n.meaningSrc = r.best.source; if (r.best.example) n.example = r.best.example; }
  if (n.answer && !n.example && S.aiKey) n.example = await exampleFor(n.text, n.answer);
  if (r.phonetic) n.phonetic = r.phonetic;
  await DB.put('notes', n); refreshNoteViews();
  return !!r.best;
}
function refreshNoteViews() {
  if (currentScreen === 'notebook' && !R) renderNotebook();
  updateNoteCount();
}

/* ---- pronunciation: the phone's own text-to-speech (free, works offline) ---- */
function speak(text) {
  if (!('speechSynthesis' in window)) return toast("This browser can't speak words");
  const u = new SpeechSynthesisUtterance(cleanTerm(text).slice(0, 200));
  const lang = S.voice || 'en-IN';
  const v = speechSynthesis.getVoices().filter(v => v.lang.replace('_', '-').startsWith(lang));
  if (v.length) u.voice = v.find(x => x.localService) || v[0];
  u.lang = lang; u.rate = 0.9;
  speechSynthesis.cancel(); speechSynthesis.speak(u);
}
window.speechSynthesis?.getVoices();                      // warm up the voice list (Chrome loads it lazily)
const SPEAK_SVG = '<svg class="i" viewBox="0 0 24 24"><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/></svg>';

// Add one or many words: one per line, or "word - meaning" / "word: meaning"
async function quickAddWords(raw, extra = {}) {
  const lines = raw.split(/\n+/).map(l => l.trim()).filter(Boolean).slice(0, 60);
  const added = [];
  for (const line of lines) {
    const m = line.match(/^(.{1,80}?)\s*(?:\s[-–—]\s|:\s|=\s|\t)\s*(.+)$/);
    const text = (m ? m[1] : line).replace(/^[-•*\d.)\s]+/, '').trim(), given = m ? m[2].trim() : '';
    if (!text) continue;
    added.push(await addNote(Object.assign({ kind: 'word', text, answer: given }, extra)));
  }
  refreshNoteViews();
  const todo = added.filter(n => !n.answer);          // look up missing meanings, 3 at a time
  for (let k = 0; k < todo.length; k += 3) await Promise.all(todo.slice(k, k + 3).map(fillMeaning));
  return added;
}
function wireQuickAdd(inputSel, btnSel, extraFn, after) {
  const input = $(inputSel), btn = $(btnSel);
  const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(160, input.scrollHeight) + 'px'; };
  const go = async () => {
    const v = input.value.trim(); if (!v) return input.focus();
    input.value = ''; grow();
    const ctx = extraFn ? extraFn() : {};
    const extra = R ? { itemId: R.item.id, itemTitle: R.item.title, ...ctx } : ctx;
    const p = quickAddWords(v, extra);
    toast(v.includes('\n') ? 'Adding words… meanings coming in' : 'Added · finding meaning…', 2500);
    if (after) setTimeout(after, 150);
    await p;
  };
  btn.onclick = go;
  input.oninput = grow;
  input.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !input.value.includes('\n')) { e.preventDefault(); go(); } };
}

// Long-press found no selectable text (scanned page, image) → type the word instead
function typeWordSheet(page, scanned) {
  openSheet(`<h3>Add a word</h3>
    <p class="muted small">${scanned ? "This page is a scanned image, so there's no text to pick. Type the word and Padhai will find the meaning:" : "Couldn't find a word exactly there. Type it instead:"}</p>
    <div class="quickadd"><textarea id="twInput" rows="1" enterkeyhint="done" placeholder="word or term"></textarea><button class="btn primary" id="twBtn">Add</button></div>`);
  wireQuickAdd('#twInput', '#twBtn', () => ({ page, context: page && !scanned ? (R.pageText?.[page] || '').slice(0, 1500) : '' }), closeSheet);
  setTimeout(() => $('#twInput')?.focus(), 80);
}

// Meanings sheet: every meaning found, tap the one that fits to save it. 🔊 to hear the word.
async function showMeaning(s) {
  const term = cleanTerm(s.text);
  const body = openSheet(`<h3 class="mhead"><span>${esc(term.slice(0, 60))}</span><button class="icon-btn say" aria-label="Hear it">${SPEAK_SVG}</button></h3>
    <p class="muted small" id="mPhon"></p>
    <div id="mList"><p class="muted">Looking up…</p></div>
    <div class="actions"><button class="btn" id="mGoogle">Search Google</button></div>`);
  $('.say', body).onclick = () => speak(term);
  $('#mGoogle').onclick = () => window.open('https://www.google.com/search?q=' + encodeURIComponent(term.slice(0, 100) + ' meaning'), '_blank');
  const r = await lookupMeaning(term, s.context);
  if (r.phonetic) $('#mPhon', body).textContent = r.phonetic;
  if (!r.options.length) {
    $('#mList', body).innerHTML = `<p class="muted">${!navigator.onLine ? 'You are offline.' : S.aiKey ? 'No meaning found. Try Google, or type your own in the Notebook.' : 'Not in the free dictionaries. Add your Gemini key in Settings to get meanings of any term.'}</p>`;
    return;
  }
  $('#mList', body).innerHTML = `<p class="muted small">${r.options.length > 1 ? 'Tap the meaning that fits to save it.' : 'Tap to save it.'}</p>
    <ul class="meanings">${r.options.map((o, k) => `<li data-k="${k}"><div>${esc(o.text)}</div>${o.example ? `<span class="ex">“${esc(o.example)}”</span>` : ''}<span class="src">${esc(o.source)}</span></li>`).join('')}</ul>`;
  $$('.meanings li', body).forEach(li => li.onclick = async () => {
    const o = r.options[+li.dataset.k];
    let n;
    if (s.noteId) { n = NOTES.find(x => x.id === s.noteId); n.answer = o.text; n.example = o.example || ''; n.meaningSrc = o.source; if (r.phonetic) n.phonetic = r.phonetic; await DB.put('notes', n); }
    else n = await addNote({ kind: 'word', text: term, answer: o.text, example: o.example || '', meaningSrc: o.source, phonetic: r.phonetic, page: s.page, context: s.context });
    closeSheet(); toast('Saved'); refreshNoteViews();
    if (!n.example && S.aiKey) { n.example = await exampleFor(n.text, n.answer); if (n.example) { await DB.put('notes', n); refreshNoteViews(); } }
  });
}

// AI: Gemini (if key set) answers inside the app. Otherwise open Claude with the question pre-filled.
function buildPrompt({ question, selection, context, item, page }) {
  return [
    `I'm an MBA student studying "${item?.title || 'a document'}"${page ? ` (page ${page})` : ''}.`,
    selection ? `Selected text: "${selection}"` : '',
    context ? `Surrounding text for context:\n"""${context.slice(0, 2000)}"""` : '',
    `Question: ${question}`,
    `Answer clearly and concisely, with a simple example if it helps.`,
  ].filter(Boolean).join('\n\n');
}
async function askAI(q) {
  const prompt = buildPrompt(q);
  if (!S.aiKey) {
    await copyText(prompt);
    const body = openSheet(`<h3>Ask AI</h3><p>No Gemini key set, so I've copied the question with context. Open Claude and it should be pre-filled (paste if not).</p>
      <div class="actions"><button class="btn primary" id="toClaude">Open Claude</button><button class="btn" id="toSettings">Add free Gemini key</button></div>`);
    $('#toClaude', body).onclick = () => window.open('https://claude.ai/new?q=' + encodeURIComponent(prompt), '_blank');
    $('#toSettings', body).onclick = () => { closeSheet(); if (R) history.back(); switchScreen('settings'); };
    return;
  }
  const body = openSheet(`<h3>AI answer</h3>${q.selection ? `<div class="quote">${esc(q.selection.slice(0, 300))}</div>` : ''}
    <div class="answer" id="aiAns">Thinking…</div>
    <div class="actions"><button class="btn" id="aiCopy">Copy</button><button class="btn primary" id="aiSave">${q.noteId ? 'Save as answer' : 'Save Q&A'}</button></div>`);
  let answer = '';
  try { answer = (await gemini(prompt)) || '(empty answer)'; $('#aiAns', body).textContent = answer; }
  catch (e) {
    $('#aiAns', body).textContent = e.message;
    const row = document.createElement('div'); row.className = 'actions';
    row.innerHTML = '<button class="btn" id="aiRetry">Try again</button><button class="btn" id="aiClaude">Ask Claude instead</button>';
    $('#aiAns', body).after(row);
    $('#aiRetry', body).onclick = () => askAI(q);
    $('#aiClaude', body).onclick = async () => { await copyText(prompt); window.open('https://claude.ai/new?q=' + encodeURIComponent(prompt), '_blank'); };
  }
  $('#aiCopy', body).onclick = () => copyText(answer);
  $('#aiSave', body).onclick = async () => {
    if (q.noteId) { const n = NOTES.find(x => x.id === q.noteId); n.answer = answer; await DB.put('notes', n); }
    else await addNote({ kind: 'question', text: q.question, quote: q.selection, answer, page: q.page, context: q.context });
    closeSheet(); toast('Saved to Notebook'); if (!R) renderNotebook();
  };
}

/* ---------------- 11. SETTINGS / STORAGE / BACKUP ---------------- */
function setTheme(t) {
  S.theme = t; saveSettings();
  document.body.dataset.theme = t;
  document.body.classList.toggle('pdf-invert', !!S.pdfInvert);
  document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.body).getPropertyValue('--surface').trim() || '#1f3a5f';
  $('#themeSelect').value = t;
}
function initSettingsUI() {
  $('#themeSelect').value = S.theme; $('#themeSelect').onchange = e => setTheme(e.target.value);
  $('#voiceSel').value = S.voice || 'en-IN'; $('#voiceSel').onchange = e => { S.voice = e.target.value; saveSettings(); speak('pronunciation'); };
  $('#deviceName').value = DEVICE.name; $('#deviceName').onchange = e => { DEVICE.name = e.target.value.trim() || DEVICE.name; localStorage.setItem('padhai.device', JSON.stringify(DEVICE)); Object.keys(STATS.days).forEach(k => STATS.dirty[k] = 1); saveStats(); window.Sync?.soon(); };
  $('#userName').value = S.userName || ''; $('#userName').oninput = e => { S.userName = e.target.value.trim(); saveSettings(); };
  $('#goalMin').value = S.goalMin; $('#goalMin').onchange = e => { S.goalMin = Math.max(5, +e.target.value || 30); saveSettings(); renderToday(); };
  $('#pdfInvert').checked = S.pdfInvert; $('#pdfInvert').onchange = e => { S.pdfInvert = e.target.checked; saveSettings(); setTheme(S.theme); };
  // saves on every keystroke/paste (no need to tap elsewhere), so an app reload can't lose it
  const keyStatus = () => $('#aiStatus').textContent = S.aiKey ? `✓ Saved on this phone (…${S.aiKey.slice(-4)})` : 'No key saved';
  $('#aiKey').value = S.aiKey; keyStatus();
  ['copy', 'cut'].forEach(ev => $('#aiKey').addEventListener(ev, e => { if ($('#aiKey').classList.contains('masked')) e.preventDefault(); }));
  $('#aiShow').onclick = () => { const m = $('#aiKey').classList.toggle('masked'); $('#aiShow').textContent = m ? 'Show' : 'Hide'; };
  $('#aiKey').oninput = e => { S.aiKey = e.target.value.replace(/\s+/g, ''); saveSettings(); keyStatus(); };
  $('#aiTest').onclick = async () => {
    if (!S.aiKey) return toast('Paste a key first');
    $('#aiStatus').textContent = 'Testing…';
    try {
      await discoverModels(true); fillModels();
      const a = await gemini('Reply with just the word: OK');
      $('#aiStatus').textContent = `✓ Works — answered by ${gemini.lastModel}`;
    } catch (e) { $('#aiStatus').textContent = '✗ ' + e.message; }
  };
  const fillModels = () => {
    const list = [...new Set([...(S.aiModels || []), S.aiModel].filter(Boolean))];
    $('#aiModel').innerHTML = `<option value="">Auto — pick a working one (recommended)</option>` + list.map(m => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
    $('#aiModel').value = S.aiModel || '';
  };
  fillModels();
  const longOnes = () => NOTES.filter(n => n.kind === 'word' && (n.answer || '').length > 110);
  const updShort = window.updShort = () => { const n = longOnes().length; $('#shortenBtn').textContent = n ? `Shorten ${n} long saved meaning${n > 1 ? 's' : ''}` : 'Saved meanings are short'; $('#shortenBtn').disabled = !n; };
  updShort();
  $('#shortenBtn').onclick = async () => {
    const list = longOnes(); let k = 0;
    for (const n of list) {
      $('#shortenBtn').textContent = `Shortening ${++k} of ${list.length}…`;
      let a = n.answer.split('\n').filter(l => !/^\s*e\.g\./i.test(l)).join(' ').trim();      // drop example lines
      if (a.length > 110 && S.aiKey) { try { a = (await gemini(`Shorten this meaning of "${n.text}" to ONE plain sentence of at most 15 words. Keep the meaning. No preamble:\n${a}`)).trim() || a; } catch {} }
      else if (a.length > 110) a = a.split(/(?<=[.;])\s/)[0];
      n.answer = a; await DB.put('notes', n);
    }
    toast(`Shortened ${list.length} meaning${list.length > 1 ? 's' : ''}`); updShort();
  };
  const noEx = () => NOTES.filter(n => n.kind === 'word' && n.answer && !n.example);
  const updEx = window.updEx = () => { const n = noEx().length; $('#exampleBtn').textContent = n ? `Add everyday examples to ${n} saved word${n > 1 ? 's' : ''}` : 'All saved words have examples'; $('#exampleBtn').disabled = !n; };
  updEx();
  $('#exampleBtn').onclick = async () => {
    if (!S.aiKey) return toast('Needs your Gemini key (above)');
    const list = noEx(); let k = 0, done = 0;
    for (const n of list) {
      $('#exampleBtn').textContent = `Writing ${++k} of ${list.length}…`;
      const ex = await exampleFor(n.text, n.answer);
      if (ex) { n.example = ex; await DB.put('notes', n); done++; }
    }
    toast(`Added ${done} example${done === 1 ? '' : 's'}`); updEx();
  };
  $('#aiModel').onchange = e => { S.aiModel = e.target.value; saveSettings(); toast(S.aiModel ? 'Will try ' + S.aiModel + ' first' : 'Auto'); };
  $('#cleanCat').value = S.cleanCat; $('#cleanCat').onchange = e => { S.cleanCat = e.target.value.trim(); saveSettings(); };
  $('#cleanDays').value = S.cleanDays; $('#cleanDays').onchange = e => { S.cleanDays = e.target.value; saveSettings(); autoClean(); };
  $('#persistBtn').onclick = () => requestPersist(true);
  $('#exportBtn').onclick = exportBackup;
  $('#importBtn').onclick = () => $('#importFile').click();
  $('#importFile').onchange = importBackup;
  $('#exportMdBtn').onclick = exportMarkdown;
}

async function updateStorage() {
  if (!navigator.storage?.estimate) { $('#storageText').textContent = 'Storage info not available in this browser.'; return; }
  const { usage = 0, quota = 0 } = await navigator.storage.estimate();
  $('#storageBar').style.width = Math.min(100, (usage / quota) * 100) + '%';
  $('#storageText').textContent = `Using ${fmtSize(usage)} of ~${fmtSize(quota)} the browser allows this app.`;
  const p = await navigator.storage.persisted?.();
  $('#persistText').textContent = p ? '✓ Protected: the phone won\'t auto-delete these files when space runs low.' : '⚠ Not protected yet: if the phone runs very low on space, the browser may clear this app\'s files.';
  $('#persistBtn').classList.toggle('hidden', !!p);
}
async function requestPersist(manual) {
  if (!navigator.storage?.persist) return;
  const ok = await navigator.storage.persist();
  if (manual) toast(ok ? 'Protected ✓' : 'Browser said no — install the app to home screen and try again');
  updateStorage();
}

// Newspaper-style cleanup: drop old files from one category, keep metadata + notes.
async function autoClean() {
  const cat = (S.cleanCat || '').toLowerCase(), days = +S.cleanDays;
  if (!cat || !days) return;
  const cutoff = Date.now() - days * 864e5;
  let n = 0;
  for (const i of ITEMS) {
    if ((i.category || '').toLowerCase() === cat && i.added < cutoff && !i.fileGone && i.type !== 'link') {
      await DB.del('files', i.id); i.fileGone = true; await DB.put('items', i); n++;
    }
  }
  if (n) { toast(`Auto-clean freed space from ${n} old file(s)`); renderLibrary(); updateStorage(); }
}

function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
async function exportBackup() {
  const { aiKey, ...safeSettings } = S;   // never export the API key
  download(`padhai-backup-${new Date().toISOString().slice(0, 10)}.json`,
    JSON.stringify({ version: 1, exported: Date.now(), items: ITEMS, notes: NOTES, settings: safeSettings }, null, 1), 'application/json');
}
async function importBackup(e) {
  const f = e.target.files[0]; if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    for (const i of data.items || []) {
      const existing = ITEMS.find(x => x.id === i.id);
      // keep the file status of what's on this phone; items new to this phone have no file yet
      i.fileGone = existing ? existing.fileGone : (i.type !== 'link');
      await DB.put('items', i);
    }
    for (const n of data.notes || []) await DB.put('notes', n);
    toast('Backup imported (files themselves need re-uploading)'); await refresh();
  } catch (err) { toast('Import failed: ' + err.message, 4000); }
}
function exportMarkdown() {
  const byDoc = {};
  NOTES.forEach(n => (byDoc[n.itemTitle || 'Other'] ||= []).push(n));
  const md = Object.entries(byDoc).map(([t, ns]) => `## ${t}\n\n` + ns.map(n =>
    `- **${n.kind}${n.page ? ' (p.' + n.page + ')' : ''}:** ${n.text}${n.answer ? `\n  - ${n.answer.replace(/\n/g, '\n    ')}` : ''}`).join('\n')).join('\n\n');
  download('padhai-notebook.md', '# Padhai notebook\n\n' + md, 'text/markdown');
}

/* ---------------- 13. STUDY TIME, TODAY, TIME LEFT ---------------- */
// Time counts only while the reader is open, the app is on screen, and you touched/scrolled in the last 90 s.
const STATS_KEY = 'padhai.stats';
const STATS = JSON.parse(localStorage.getItem(STATS_KEY) || '{"days":{}}');
const dayKey = (d = new Date()) => d.toLocaleDateString('en-CA');      // YYYY-MM-DD in local time
function markActive() { if (R) R.lastActive = Date.now(); }
function startSession() {
  R.lastActive = Date.now();
  R.sess = { at: Date.now(), sec: 0, seen0: (R.item.seen || []).length };
  const evs = ['scroll', 'click', 'touchstart', 'keydown'];
  const body = $('#readerBody');
  evs.forEach(ev => body.addEventListener(ev, markActive, { passive: true, capture: true }));
  const iv = setInterval(() => {
    if (!R || document.hidden || Date.now() - R.lastActive > 90000) return;
    R.item.timeSpent = (R.item.timeSpent || 0) + 15; R.sess.sec += 15;
    addReadingTime(R.item.id, 15);
    saveProgressDebounced();
  }, 15000);
  R.cleanup.push(() => { clearInterval(iv); evs.forEach(ev => body.removeEventListener(ev, markActive, { capture: true })); });
}
function streak() {
  const min = 5 * 60; let n = 0; const d = new Date();
  if (dayTotal(dayKey(d)) < min) d.setDate(d.getDate() - 1);   // today not done yet doesn't break it
  while (dayTotal(dayKey(d)) >= min) { n++; d.setDate(d.getDate() - 1); }
  return n;
}
// Estimated time left, from your own reading speed on this item
function timeLeft(i) {
  if (!i.timeSpent || i.timeSpent < 120 || i.done) return 0;
  if (i.type === 'pdf') {
    const seen = (i.seen || []).length; if (seen < 4 || !i.totalPages) return 0;
    return Math.round((i.timeSpent / seen) * Math.max(0, i.totalPages - seen));
  }
  const f = i.maxFrac || 0; if (f < 0.05 || f >= 0.985) return 0;
  return Math.round(i.timeSpent / f * (1 - f));
}
document.getElementById('todayCard').addEventListener('click', () => switchScreen('progress'));
function renderToday() {
  if (!ITEMS.length) { $('#todayCard').innerHTML = ''; return; }
  const goal = (S.goalMin || 30) * 60, sec = dayTotal(dayKey()), st = streak();
  const days = [...Array(7)].map((_, k) => { const d = new Date(); d.setDate(d.getDate() - (6 - k)); return { v: dayTotal(dayKey(d)), d }; });
  const max = Math.max(goal, ...days.map(x => x.v));
  const bars = days.map((x, k) => `<span class="${k === 6 ? 'now' : x.v >= goal ? 'met' : ''}" style="height:${Math.max(4, Math.round(x.v / max * 40))}px"
    title="${x.d.toLocaleDateString(undefined, { weekday: 'short' })}: ${fmtDur(x.v)}"></span>`).join('');
  $('#todayCard').innerHTML = `<div class="today" role="button" tabindex="0" title="See your reading time">
    <div><div class="num">${Math.floor(sec / 60)}</div><div class="lbl">of ${S.goalMin || 30} min today</div></div>
    <div class="week" aria-label="Reading time, last 7 days">${bars}</div>
    <div class="streak">${st ? `<b>${st}</b>${st === 1 ? 'day' : 'days'} in a row` : 'Read 5 min to start a streak'}</div>
  </div>`;
}

// After a reading session: what you did, and how far today's goal is (the marker sweeps across it)
function showSessionSummary(s) {
  const today = dayTotal(dayKey()), goal = (S.goalMin || 30) * 60;
  const pct = Math.min(100, Math.round(today / goal * 100)), pages = s.type === 'pdf' ? s.seenNow - s.seen0 : null;
  const body = openSheet(`<div class="session">
    <h3>${esc(s.title)}</h3>
    <div class="big">${fmtDur(s.sec)}</div>
    <div class="facts">
      ${pages !== null ? `<div><b>${pages}</b>new ${pages === 1 ? 'page' : 'pages'}</div>` : ''}
      <div><b>${s.progress}%</b>of it read</div>
      <div><b>${s.words}</b>${s.words === 1 ? 'word' : 'words'} saved</div>
    </div>
    <p class="goal"><span class="hl" style="--p:${pct}%">${today >= goal ? "Today's goal reached" : `${fmtDur(goal - today)} left for today's goal`}</span></p>
    <div class="actions"><button class="btn primary" id="sessDone">Done</button></div></div>`);
  $('#sessDone', body).onclick = closeSheet;
}

/* ---------------- 17. PROGRESS: reading time by day, device and book ---------------- */
// Each device keeps its own minutes (STATS) and syncs them; other devices' minutes arrive in REMOTE.
const DEVICE = (() => {
  let d = JSON.parse(localStorage.getItem('padhai.device') || 'null');
  if (!d) {
    const ua = navigator.userAgent;
    const name = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Phone' : 'Tablet')
      : /Windows/.test(ua) ? 'Laptop' : /Mac/.test(ua) ? 'Mac' : /Linux|CrOS/.test(ua) ? 'Computer' : 'This device';
    d = { id: uid(), name };
    localStorage.setItem('padhai.device', JSON.stringify(d));
  }
  return d;
})();
const REMOTE_KEY = 'padhai.remoteStats';
let REMOTE = JSON.parse(localStorage.getItem(REMOTE_KEY) || '{}');     // { deviceId: { name, days: { day: { s, items: { id: { s, t } } } } } }
if (!STATS.v2) { STATS.items = STATS.items || {}; STATS.dirty = {}; Object.keys(STATS.days).forEach(k => STATS.dirty[k] = 1); STATS.v2 = true; saveStats(); }
function saveStats() { localStorage.setItem(STATS_KEY, JSON.stringify(STATS)); }
function addReadingTime(itemId, sec) {
  const k = dayKey();
  STATS.days[k] = (STATS.days[k] || 0) + sec;
  (STATS.items[k] ||= {})[itemId] = (STATS.items[k][itemId] || 0) + sec;
  STATS.dirty[k] = 1; saveStats();
}
// total across all your devices for one day
function dayTotal(k) {
  let s = STATS.days[k] || 0;
  for (const d of Object.values(REMOTE)) s += d.days?.[k]?.s || 0;
  return s;
}

// Device colours: fixed order (this device first), validated for colour-blind separation in light & dark
const DEV_COLORS = { light: ['#257de0', '#f47230', '#00b894'], dark: ['#338ced', '#e76624', '#00a888'] };
function devices() {
  const list = [{ id: DEVICE.id, name: DEVICE.name + ' (this one)', days: Object.fromEntries(Object.entries(STATS.days).map(([k, s]) => [k, { s, items: STATS.items[k] || {} }])) }];
  Object.entries(REMOTE).forEach(([id, d]) => list.push({ id, name: d.name, days: d.days || {} }));
  // same order (and so the same colour) for a device on every screen: sort by its permanent id
  list.sort((a, b) => a.id.localeCompare(b.id));
  const pal = DEV_COLORS[S.theme === 'dark' ? 'dark' : 'light'];
  list.forEach((d, k) => d.color = pal[Math.min(k, 2)]);
  return list;
}

function renderProgress() {
  const range = S.progRange || 'week', devs = devices();
  const allKeys = [...new Set(devs.flatMap(d => Object.keys(d.days)))].sort();
  const today = new Date();
  const dayList = (n) => [...Array(n)].map((_, k) => { const d = new Date(today); d.setDate(d.getDate() - (n - 1 - k)); return d; });
  // buckets: days (week/month) or weeks (all time)
  let buckets;
  if (range === 'all') {
    const first = allKeys[0] ? new Date(allKeys[0] + 'T00:00') : today;
    const weeks = Math.min(26, Math.max(4, Math.ceil((today - first) / (7 * 864e5)) + 1));
    buckets = [...Array(weeks)].map((_, w) => {
      const end = new Date(today); end.setDate(end.getDate() - 7 * (weeks - 1 - w));
      const days = [...Array(7)].map((_, k) => { const d = new Date(end); d.setDate(d.getDate() - (6 - k)); return dayKey(d); });
      return { keys: days, label: w % 4 === 0 ? end.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '', title: 'Week to ' + end.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) };
    });
  } else {
    const n = range === 'week' ? 7 : 30;
    buckets = dayList(n).map((d, k) => ({ keys: [dayKey(d)],
      label: n === 7 ? d.toLocaleDateString(undefined, { weekday: 'narrow' }) : (k % 5 === 4 || k === n - 1 ? String(d.getDate()) : ''),
      title: d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }) }));
  }
  const rangeKeys = new Set(buckets.flatMap(b => b.keys));
  const devTotal = devs.map(d => [...rangeKeys].reduce((a, k) => a + (d.days[k]?.s || 0), 0));
  const total = devTotal.reduce((a, b) => a + b, 0);
  const perBucket = buckets.map(b => devs.map(d => b.keys.reduce((a, k) => a + (d.days[k]?.s || 0), 0)));
  const max = Math.max(1, ...perBucket.map(x => x.reduce((a, b) => a + b, 0)), range !== 'all' ? (S.goalMin || 30) * 60 : 0);
  const daysCounted = range === 'all' ? Math.max(1, Math.round((today - new Date((allKeys[0] || dayKey()) + 'T00:00')) / 864e5) + 1) : rangeKeys.size;
  const best = buckets.map((b, i) => [b, perBucket[i].reduce((a, c) => a + c, 0)]).sort((a, b) => b[1] - a[1])[0];
  // books
  const books = {};
  for (const d of devs) for (const k of rangeKeys) for (const [id, v] of Object.entries(d.days[k]?.items || {})) {
    const s = typeof v === 'number' ? v : v.s, t = (typeof v === 'object' && v.t) || ITEMS.find(i => i.id === id)?.title || 'A removed book';
    (books[id] ||= { s: 0, t }).s += s;
  }
  const bookList = Object.values(books).sort((a, b) => b.s - a.s).slice(0, 8), bookMax = Math.max(1, ...bookList.map(b => b.s));
  const showDevs = devs.filter((d, k) => devTotal[k] > 0 || k === 0);
  const goalPct = range !== 'all' ? (S.goalMin || 30) * 60 / max * 100 : null;

  $('#progressBody').innerHTML = `
    <div class="seg prog-range">${[['week', 'This week'], ['month', '30 days'], ['all', 'All time']].map(([v, l]) => `<button data-r="${v}" class="${range === v ? 'on' : ''}">${l}</button>`).join('')}</div>
    ${total ? `
    <div class="prog-hero">
      <div class="big">${fmtDur(total)}</div>
      <div class="prog-facts">
        <div><b>${fmtDur(Math.round(total / daysCounted))}</b>a day on average</div>
        <div><b>${streak()}</b>${streak() === 1 ? 'day' : 'days'} in a row</div>
        ${best && best[1] ? `<div><b>${fmtDur(best[1])}</b>best: ${esc(best[0].title)}</div>` : ''}
      </div>
    </div>
    <div class="legend">${showDevs.map(d => { const k = devs.indexOf(d); return `<span><i style="background:${d.color}"></i>${esc(d.name)} <b>${fmtDur(devTotal[k])}</b>${total ? ` (${Math.round(devTotal[k] / total * 100)}%)` : ''}</span>`; }).join('')}</div>
    <div class="chart" role="img" aria-label="Reading time ${range === 'all' ? 'per week' : 'per day'}, split by device">
      ${goalPct !== null ? `<div class="goal-line" style="bottom:${goalPct}%"><span>goal ${S.goalMin || 30} min</span></div>` : ''}
      ${buckets.map((b, i) => `<button class="col" data-i="${i}" aria-label="${esc(b.title)}: ${fmtDur(perBucket[i].reduce((a, c) => a + c, 0))}">
          <span class="stack">${devs.map((d, k) => perBucket[i][k] ? `<span style="height:${perBucket[i][k] / max * 100}%;background:${d.color}"></span>` : '').reverse().join('')}</span>
          <span class="xl">${b.label}</span></button>`).join('')}
    </div>
    <p class="chart-detail muted small" id="chartDetail">Tap a bar to see that ${range === 'all' ? 'week' : 'day'}.</p>
    <h3 class="prog-h">Where the time went</h3>
    ${bookList.length ? `<ul class="book-time">${bookList.map(b => `<li><div class="bt-row"><span>${esc(b.t)}</span><b>${fmtDur(b.s)}</b></div><div class="bt-bar"><span style="width:${b.s / bookMax * 100}%"></span></div></li>`).join('')}</ul>`
      : '<p class="muted">Time from before this update was counted without book names, so books show up from now on.</p>'}
    ` : `<div class="empty"><p class="big">No reading time ${range === 'week' ? 'this week' : range === 'month' ? 'in the last 30 days' : 'yet'}</p><p>Open a book and Padhai counts the time for you, on every device you're logged in on.</p></div>`}
    <p class="muted small prog-note">Time counts while a book is open and you've touched or scrolled in the last 90 seconds. Other devices appear after they sync${window.Sync?.user ? '' : ' (log in under Settings → Cloud sync)'}.</p>`;
  $$('#progressBody [data-r]').forEach(b => b.onclick = () => { S.progRange = b.dataset.r; saveSettings(); renderProgress(); });
  $$('#progressBody .col').forEach(c => c.onclick = () => {
    const i = +c.dataset.i, parts = devs.map((d, k) => perBucket[i][k] ? `${d.name.replace(' (this one)', '')} ${fmtDur(perBucket[i][k])}` : '').filter(Boolean);
    const tot = perBucket[i].reduce((a, b) => a + b, 0);
    $$('#progressBody .col').forEach(x => x.classList.toggle('sel', x === c));
    $('#chartDetail').textContent = `${buckets[i].title}: ${tot ? fmtDur(tot) + (parts.length > 1 ? ' (' + parts.join(', ') + ')' : ' on ' + parts[0]) : 'no reading'}`;
  });
}

/* ---------------- 14. READER EXTRAS: auto-hide bars, pinch zoom ---------------- */
function enableImmersive(scrollEventTarget, scrollEl) {
  let lastY = scrollEl.scrollTop;
  const on = () => {
    const y = scrollEl.scrollTop, dy = y - lastY;
    if (Date.now() - (R?.jumpAt || 0) < 600) { lastY = y; return; }
    if (Math.abs(dy) < 8) return;
    // hide while reading down; show when scrolling up or near the top
    $('#reader').classList.toggle('immersive', dy > 0 && y > 80 && $('#sheet').classList.contains('hidden'));
    lastY = y;
  };
  scrollEventTarget.addEventListener('scroll', on, { passive: true });
  R.cleanup.push(() => scrollEventTarget.removeEventListener('scroll', on));
}
function enablePinch(body) {
  let p = null;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const target = () => R?.wrap || $('#readerBody .prose');
  const start = (e) => {
    if (e.touches.length !== 2 || !target()) return;
    const r = body.getBoundingClientRect();
    p = { d0: dist(e.touches), ratio: 1, mx: (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left, my: (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top };
    target().style.transformOrigin = `${p.mx + body.scrollLeft}px ${p.my + body.scrollTop}px`;
  };
  const move = (e) => {
    if (!p || e.touches.length !== 2) return;
    const min = R?.wrap ? 0.6 / S.zoom : 13 / S.fontSize, max = R?.wrap ? 4 / S.zoom : 30 / S.fontSize;
    p.ratio = Math.min(max, Math.max(min, dist(e.touches) / p.d0));
    target().style.transform = `scale(${p.ratio})`;
  };
  const end = (e) => {
    if (!p || e.touches.length >= 2) return;
    const { ratio, mx } = p; p = null;
    const t = target(); if (t) t.style.transform = '';
    if (Math.abs(ratio - 1) < 0.04) return;
    if (R?.wrap) {
      const left = body.scrollLeft;
      S.zoom = +(S.zoom * ratio).toFixed(2); saveSettings();
      pdfRelayout();
      body.scrollLeft = Math.max(0, (left + mx) * ratio - mx);    // keep the spot under your fingers in place
    } else {
      S.fontSize = Math.round(S.fontSize * ratio); saveSettings(); applyFontSize();
    }
  };
  body.addEventListener('touchstart', start, { passive: true });
  body.addEventListener('touchmove', move, { passive: true });
  body.addEventListener('touchend', end, { passive: true }); body.addEventListener('touchcancel', end, { passive: true });
  R.cleanup.push(() => { body.removeEventListener('touchstart', start); body.removeEventListener('touchmove', move); body.removeEventListener('touchend', end); body.removeEventListener('touchcancel', end); });
}

/* ---------------- 15. CONTENTS · BOOKMARKS · SEARCH ---------------- */
$('#readerToc').onclick = () => openToc(R?.item.type === 'pdf' && R.item.bookmarks?.length ? 'marks' : 'contents');
function openToc(tab = 'contents') {
  if (!R) return;
  const isPdf = R.item.type === 'pdf', N = R.item.totalPages;
  const body = openSheet(`
    <input id="tocSearch" type="search" placeholder="Search in this document…" enterkeyhint="search">
    ${isPdf ? `<label class="f">Jump to page</label>
      <div class="slider-row"><input type="range" id="tocSlider" min="1" max="${N}" value="${R.curPage || 1}"><b id="tocPage">${R.curPage || 1} / ${N}</b></div>` : ''}
    <div class="seg toc-tabs" style="margin-top:12px">
      <button data-tab="contents">Contents</button><button data-tab="marks">Bookmarks</button>
    </div>
    <ul class="toc-list" id="tocList"></ul>`);
  if (isPdf) {
    const sl = $('#tocSlider', body);
    sl.oninput = () => $('#tocPage').textContent = `${sl.value} / ${N}`;
    sl.onchange = () => { pdfGoTo(+sl.value); closeSheet(); };
  }
  const show = (t) => { $$('[data-tab]', body).forEach(b => b.classList.toggle('on', b.dataset.tab === t)); t === 'marks' ? renderMarks() : renderContents(); };
  $$('[data-tab]', body).forEach(b => b.onclick = () => show(b.dataset.tab));
  const search = debounce(() => { const q = $('#tocSearch').value.trim(); if (q.length >= 2) runSearch(q); else show('contents'); }, 400);
  $('#tocSearch').oninput = search;
  show(tab);
}
const tocList = () => $('#tocList');

async function renderContents() {
  const ul = tocList(); ul.innerHTML = '<li class="muted">Loading…</li>';
  if (R.item.type === 'pdf') {
    const outline = await R.pdf.getOutline().catch(() => null);
    if (!outline?.length) { ul.innerHTML = '<li class="muted">This PDF has no built-in chapter list. Use the page slider, Search or Bookmarks.</li>'; return; }
    const flat = [];
    (function walk(items, d) { for (const o of items) { if (flat.length > 400) return; flat.push({ title: o.title, dest: o.dest, d }); if (o.items?.length && d < 2) walk(o.items, d + 1); } })(outline, 0);
    ul.innerHTML = flat.map((o, k) => `<li class="d${o.d}" data-k="${k}"><span>${esc(o.title)}</span><span class="pg" data-pg="${k}"></span></li>`).join('');
    $$('li', ul).forEach(li => li.onclick = async () => { const pg = await destPage(flat[+li.dataset.k].dest); if (pg) { pdfGoTo(pg); closeSheet(); } });
    // fill in page numbers in the background
    for (let k = 0; k < flat.length && k < 150; k++) { const pg = await destPage(flat[k].dest); const el = ul.querySelector(`[data-pg="${k}"]`); if (!el) return; if (pg) el.textContent = 'p.' + pg; }
    return;
  }
  const { doc, root } = textRoot();
  const hs = [...root.querySelectorAll('h1,h2,h3')].filter(h => h.textContent.trim());
  if (!hs.length) { ul.innerHTML = '<li class="muted">No headings in this document. Use Search or Bookmarks.</li>'; return; }
  ul.innerHTML = hs.map((h, k) => `<li class="d${+h.tagName[1] - 1}" data-k="${k}"><span>${esc(h.textContent.trim().slice(0, 120))}</span></li>`).join('');
  $$('li', ul).forEach(li => li.onclick = () => { closeSheet(); R.jumpAt = Date.now(); hs[+li.dataset.k].scrollIntoView({ block: 'start' }); });
}
async function destPage(dest) {
  try {
    if (typeof dest === 'string') dest = await R.pdf.getDestination(dest);
    if (!Array.isArray(dest)) return null;
    return typeof dest[0] === 'number' ? dest[0] + 1 : (await R.pdf.getPageIndex(dest[0])) + 1;
  } catch { return null; }
}
function textRoot() {
  if (R.frameDoc) return { doc: R.frameDoc, root: R.frameDoc.body };
  return { doc: document, root: $('#readerBody .prose') };
}

function renderMarks() {
  const ul = tocList(), i = R.item, isPdf = i.type === 'pdf';
  const here = isPdf ? `Page ${R.curPage}` : `${Math.round((i.position?.frac || 0) * 100)}% point`;
  const marks = (i.bookmarks || []).slice().sort((a, b) => (a.page || a.frac) - (b.page || b.frac));
  ul.innerHTML = `<li id="addMark"><b>🔖 Bookmark ${here}</b></li>` + (marks.length ? marks.map((m, k) =>
    `<li data-k="${k}"><span>${esc(m.label)}</span><span><span class="pg">${ago(m.at)}</span> <button class="del" data-del="${k}">✕</button></span></li>`).join('')
    : '<li class="muted">No bookmarks yet.</li>');
  $('#addMark').onclick = async () => {
    const label = prompt('Name this bookmark:', isPdf ? `Page ${R.curPage}` : (R.frameDoc || document).getSelection()?.toString().slice(0, 40) || here);
    if (label === null) return;
    i.bookmarks = [...(i.bookmarks || []), isPdf ? { page: R.curPage, label: label || here, at: Date.now() } : { frac: i.position?.frac || 0, label: label || here, at: Date.now() }];
    await saveProgress(); renderMarks(); toast('Bookmarked');
  };
  $$('li[data-k]', ul).forEach(li => li.onclick = async (e) => {
    const m = marks[+li.dataset.k];
    if (e.target.dataset.del !== undefined) { i.bookmarks = i.bookmarks.filter(x => x !== m); await saveProgress(); renderMarks(); return; }
    closeSheet();
    if (isPdf) pdfGoTo(m.page); else scrollToFrac(m.frac);
  });
}
function scrollToFrac(f) {
  R.jumpAt = Date.now();
  if (R.frameDoc) { const s = R.frameDoc.scrollingElement; s.scrollTop = f * (s.scrollHeight - R.frame.contentWindow.innerHeight); }
  else { const b = $('#readerBody'); b.scrollTop = f * (b.scrollHeight - b.clientHeight); }
}

let searchRun = 0;
async function runSearch(q) {
  const run = ++searchRun, ul = tocList(), ql = q.toLowerCase();
  $$('[data-tab]').forEach(b => b.classList.remove('on'));
  const snip = (t, at) => esc(t.slice(Math.max(0, at - 40), at)) + '<mark>' + esc(t.slice(at, at + q.length)) + '</mark>' + esc(t.slice(at + q.length, at + q.length + 60));
  if (R.item.type === 'pdf') {
    const N = R.item.totalPages, hits = [];
    ul.innerHTML = '<li class="muted" id="sProg">Searching…</li>';
    R.searchText = R.searchText || {};
    for (let n = 1; n <= N; n++) {
      if (run !== searchRun || !R) return;
      if (R.searchText[n] === undefined) {
        const tc = await (await R.pdf.getPage(n)).getTextContent();
        R.searchText[n] = tc.items.map(x => x.str).join(' ').replace(/\s+/g, ' ');
      }
      const t = R.searchText[n], at = t.toLowerCase().indexOf(ql);
      if (at >= 0) { hits.push({ n, html: snip(t, at) }); if (hits.length >= 150) break; }
      if (n % 20 === 0 || n === N) {
        ul.innerHTML = `<li class="muted">${hits.length} page${hits.length === 1 ? '' : 's'} found${n < N ? ` · searched ${n}/${N}…` : ''}</li>` +
          hits.map(h => `<li data-n="${h.n}"><span>${h.html}</span><span class="pg">p.${h.n}</span></li>`).join('');
        $$('li[data-n]', ul).forEach(li => li.onclick = () => { pdfGoTo(+li.dataset.n); closeSheet(); });
      }
    }
    return;
  }
  const { doc, root } = textRoot(), hits = [];
  const w = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n && hits.length < 150; n = w.nextNode()) {
    const t = n.textContent; let at = t.toLowerCase().indexOf(ql);
    while (at >= 0 && hits.length < 150) { hits.push({ node: n, at, html: snip(t, at) }); at = t.toLowerCase().indexOf(ql, at + ql.length); }
  }
  ul.innerHTML = `<li class="muted">${hits.length} match${hits.length === 1 ? '' : 'es'}</li>` + hits.map((h, k) => `<li data-k="${k}"><span>${h.html}</span></li>`).join('');
  $$('li[data-k]', ul).forEach(li => li.onclick = () => {
    const h = hits[+li.dataset.k]; closeSheet();
    const r = doc.createRange(); r.setStart(h.node, h.at); r.setEnd(h.node, h.at + q.length);
    R.jumpAt = Date.now(); h.node.parentElement.scrollIntoView({ block: 'center' });
    const win = doc.defaultView;
    if (win.CSS?.highlights) { win.CSS.highlights.set('padhai-pick', new win.Highlight(r)); setTimeout(() => win.CSS.highlights.delete('padhai-pick'), 2500); }
  });
}

/* ---------------- 16. REVISE (flashcards) ---------------- */
// Simple Leitner boxes: "Got it" pushes a card further out (1, 3, 7, 14, 30 days), "Again" brings it back today.
const BOX_DAYS = [0, 1, 3, 7, 14, 30];
function dueCards() {
  const now = Date.now();
  return NOTES.filter(n => n.kind !== 'note' && (n.answer || '').trim() && (n.due || 0) <= now)
    .sort((a, b) => (a.due || 0) - (b.due || 0) || (a.box || 0) - (b.box || 0));
}
// Three answers, like Anki. No learning model behind it — just a fixed rule per button:
//   Again → back to the start, and you see it again at the end of this session
//   Hard  → stays at the same level, comes back in about half the usual time
//   Got it → moves up a level (1 → 3 → 7 → 14 → 30 days)
function nextReview(n, rating) {
  const box = n.box || 0;
  if (rating === 'again') return { box: 0, days: 0 };
  if (rating === 'hard') return { box, days: Math.max(1, Math.round(BOX_DAYS[box] / 2)) };
  const nb = Math.min(5, box + 1); return { box: nb, days: BOX_DAYS[nb] };
}
const inDays = (d) => d === 0 ? 'this session' : d === 1 ? 'tomorrow' : `in ${d} days`;
$('#reviseBtn').onclick = () => {
  const deck = dueCards().slice(0, 20), tally = { again: 0, hard: 0, good: 0 }, requeued = new Set();
  let k = 0;
  const show = () => {
    if (k >= deck.length) {
      const first = deck.length - requeued.size;
      openSheet(`<div class="flash"><h3>Done</h3>
        <p>${first} ${first === 1 ? 'card' : 'cards'} revised: ${tally.good} got right, ${tally.hard} hard, ${tally.again} to relearn.</p>
        <p class="muted small">Each card comes back when it's due, so tomorrow's set will be shorter.</p>
        <div class="grow"></div><div class="actions"><button class="btn primary" id="fDone">Close</button></div></div>`);
      $('#fDone').onclick = () => { closeSheet(); renderNotebook(); }; return;
    }
    const n = deck[k], opt = { again: nextReview(n, 'again'), hard: nextReview(n, 'hard'), good: nextReview(n, 'good') };
    const body = openSheet(`<div class="flash">
      <div class="count">Card ${k + 1} of ${deck.length}${n.itemTitle ? ', from ' + esc(n.itemTitle) : ''}</div>
      <div class="front">${esc(n.text)}${n.kind === 'word' ? ` <button class="icon-btn say" id="fSay" aria-label="Hear it">${SPEAK_SVG}</button>` : ''}</div>
      <div class="back hidden" id="fBack">${esc(n.answer)}${n.example ? `<div class="fex">“${esc(n.example)}”</div>` : ''}</div>
      <div class="grow"></div>
      <div class="actions" id="fShowRow"><button class="btn primary" id="fShow">Show answer</button></div>
      <div class="rate3 hidden" id="fRate">
        <button class="btn" data-r="again">Again<small>${inDays(opt.again.days)}</small></button>
        <button class="btn" data-r="hard">Hard<small>${inDays(opt.hard.days)}</small></button>
        <button class="btn primary" data-r="good">Got it<small>${inDays(opt.good.days)}</small></button>
      </div></div>`);
    $('#fSay', body) && ($('#fSay', body).onclick = () => speak(n.text));
    $('#fShow', body).onclick = () => { $('#fBack').classList.remove('hidden'); $('#fShowRow').classList.add('hidden'); $('#fRate').classList.remove('hidden'); };
    $$('#fRate [data-r]', body).forEach(b => b.onclick = async () => {
      const r = b.dataset.r, { box, days } = opt[r];
      n.box = box; n.due = Date.now() + days * 864e5 - (days ? 0 : 1); n.reviewed = Date.now();
      if (!requeued.has(n.id)) tally[r]++;
      if (r === 'again' && !requeued.has(n.id)) { requeued.add(n.id); deck.push(n); }   // see it once more this session
      await DB.put('notes', n); k++; show();
    });
  };
  show();
};

/* ---------------- quick category picker ---------------- */
function catChips(inputSel) {
  const input = $(inputSel), cats = categories().slice(1);
  if (!cats.length) return;
  const box = document.createElement('div'); box.className = 'catpick';
  box.innerHTML = cats.map(c => `<button type="button">${esc(c)}</button>`).join('');
  input.after(box);
  $$('button', box).forEach(b => b.onclick = () => { input.value = b.textContent; });
}

/* ---------------- NAV ---------------- */
function switchScreen(name) {
  currentScreen = name;
  $$('.screen').forEach(s => s.classList.toggle('active', s.id === 'screen-' + name));
  $$('.bottomnav button').forEach(b => b.classList.toggle('active', b.dataset.screen === name));
  $('#screenTitle').textContent = name === 'library' ? greeting() : { notebook: 'Notebook', settings: 'Settings', progress: 'Progress' }[name];
  $('#screenSub').textContent = name === 'library' ? new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })
    : name === 'notebook' ? `${NOTES.length} saved, ${dueCards().length} due for revision` : '';
  $('#fab').classList.toggle('hidden', name === 'settings' || name === 'progress');
  $('#searchToggle').classList.toggle('hidden', name !== 'library');
  if (name === 'notebook') renderNotebook();
  if (name === 'progress') renderProgress();
  if (name === 'settings') { updateStorage(); window.Sync?.renderSettings(); window.updShort?.(); window.updEx?.(); }
}
$$('.bottomnav button').forEach(b => b.onclick = () => switchScreen(b.dataset.screen));
$('#searchToggle').onclick = () => { const s = $('#searchBox'); s.classList.toggle('hidden'); if (!s.classList.contains('hidden')) s.focus(); else { s.value = ''; query = ''; renderLibrary(); } };
$('#searchBox').oninput = (e) => { query = e.target.value.toLowerCase().trim(); renderLibrary(); };
$('#sortSelect').onchange = (e) => { S.sort = e.target.value; saveSettings(); renderLibrary(); };

async function refresh() { await loadItems(); renderLibrary(); }

/* ---------------- 12. BOOT ---------------- */
(async function boot() {
  setTheme(S.theme);
  applyPickMode();
  $('#sortSelect').value = S.sort;
  initSettingsUI();
  await DB.open();
  await loadItems();
  NOTES = await DB.all('notes');
  renderLibrary();
  switchScreen('library');
  $('#emptyAdd').onclick = () => addLibrarySheet();
  await processInbox();
  window.Sync?.init().catch(e => console.warn('sync init', e));
  autoClean();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    // When I push an update, switch to it automatically (right away on the library, or when you close a book)
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (!hadController) return; if (R) updateReady = true; else location.reload(); });
    navigator.serviceWorker.register('sw.js').then(r => r.update()).catch(() => {});
  }
})();
