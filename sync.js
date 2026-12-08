/* =====================================================================
   PADHAI — cloud sync (Supabase)
   What syncs:  • items you switch to "☁ Keep in cloud" (file + progress + bookmarks + doc notes)
                • your whole Notebook (words, questions, notes — they're tiny)
   What doesn't: files you didn't mark, daily reading-time stats, settings.
   Rule: newest change wins (by time), except pages-read which are merged so no device loses progress.
   Security: the key below is a *publishable* key (safe in public code). Row Level Security on the
   server means a logged-in user can only ever read/write their own rows and files.
   ===================================================================== */
const SB_URL = 'https://hbcycuvndpoyegwxwmwy.supabase.co';
const SB_KEY = 'sb_publishable_jf-ywvuGIca_rPGJaFM9LQ_T77-CCk1';
const MAX_UPLOAD = 50 * 1024 * 1024;          // Supabase free plan: 50 MB per file
const LOCAL_ONLY = ['fileGone', 'syncedAt', 'uploadedAt', 'cloudError', 'cover', 'coverFailed'];   // covers are rebuilt on each device   // never sent to the cloud

const Sync = {
  sb: null, user: null, busy: false, again: false,
  state: JSON.parse(localStorage.getItem('padhai.sync') || '{"lastPull":"1970-01-01T00:00:00Z","tomb":{"items":[],"notes":[]},"lastSync":0}'),
  save() { localStorage.setItem('padhai.sync', JSON.stringify(this.state)); },

  async init() {
    if (!window.supabase) return;
    this.sb = window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true } });
    const { data } = await this.sb.auth.getSession();
    this.user = data.session?.user || null;
    this.sb.auth.onAuthStateChange((_e, session) => { this.user = session?.user || null; this.renderSettings(); });
    this.renderSettings();
    if (this.user) this.run();
  },

  // ---------- account ----------
  msg(t, bad) { const m = document.getElementById('sbMsg'); if (m) { m.textContent = t; m.style.color = bad ? '#b91c1c' : ''; } },
  busyBtns(on) { ['sbIn', 'sbUp'].forEach(id => { const b = document.getElementById(id); if (b) b.disabled = on; }); },
  explain(error) {
    const c = error.code || '', m = error.message || '';
    if (c === 'invalid_credentials' || /invalid login/i.test(m)) return 'Wrong email or password. (No account yet? Tap "Create account" once.)';
    if (c === 'email_not_confirmed' || /not confirmed/i.test(m)) return 'Account not confirmed yet. Open the email from Supabase, then log in.';
    if (c === 'user_already_exists' || /already registered/i.test(m)) return 'This email already has an account — use Log in.';
    if (/rate limit|security purposes|429/i.test(m)) return 'Too many tries — wait a minute, then try once.';
    return m;
  },
  async signIn(email, password) {
    email = email.trim().toLowerCase();
    if (!email || !password) return this.msg('Enter email and password', true);
    this.busyBtns(true); this.msg('Logging in…');
    const { error } = await this.sb.auth.signInWithPassword({ email, password });
    this.busyBtns(false);
    if (error) return this.msg(this.explain(error), true);
    toast('Logged in — syncing…'); this.run();
  },
  async signUp(email, password) {
    email = email.trim().toLowerCase();
    if (!email || password.length < 6) return this.msg('Enter your email and a password of 6+ characters', true);
    this.busyBtns(true); this.msg('Creating account…');
    const { data, error } = await this.sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin + location.pathname } });
    this.busyBtns(false);
    if (error) return this.msg(this.explain(error), true);
    if (data.session) { toast('Account created — syncing…'); this.run(); }
    else this.msg('Account created. Confirm it from the email, then tap Log in.');
  },
  async signOut() { await this.sb.auth.signOut(); this.user = null; this.renderSettings(); toast('Logged out (everything stays on this phone)'); },

  // ---------- hooks called from app.js ----------
  soon: debounce(() => Sync.run(), 1500),
  tombstone(store, id) {
    if (!this.user) return;
    this.state.tomb[store] = [...new Set([...this.state.tomb[store], id])]; this.save(); this.soon();
  },
  path(id) { return `${this.user.id}/${id}`; },

  // Turn "Keep in cloud" on/off for one item
  async setCloud(item, on) {
    if (!this.user) { toast('Log in under Settings → Cloud sync first'); return false; }
    if (this.notOwner) { toast("This account can't use the cloud. The book stays on this device."); return false; }
    if (on && item.type !== 'link' && (item.size || 0) > MAX_UPLOAD) { toast(`Too big for the free cloud (${fmtSize(item.size)} > 50 MB)`, 4000); return false; }
    item.cloud = on; delete item.cloudError;
    if (!on) { delete item.uploadedAt; this.tombstone('items', item.id); }
    await DB.put('items', item);
    this.soon(); return true;
  },

  // Get a cloud item's file onto this phone (first open on a new device)
  async download(item, onProgress) {
    if (!this.user || !item.cloud || item.type === 'link') return false;
    onProgress?.();
    const { data, error } = await this.sb.storage.from('files').download(this.path(item.id));
    if (error || !data) { toast('Download failed: ' + (error?.message || 'no file in cloud yet'), 4000); return false; }
    const ext = { pdf: '.pdf', html: '.html', md: '.md', txt: '.txt' }[item.type] || '';
    await DB.put('files', { id: item.id, blob: new File([data], item.title + ext, { type: data.type }) });
    item.fileGone = false; item.uploadedAt = item.uploadedAt || Date.now();
    await DB.put('items', item, true);
    return true;
  },

  // ---------- the sync itself: pull newer rows, then push local changes ----------
  // Is this a second account? The database only lets the owner's account store anything.
  isLocked(e) { return e && (e.code === '42501' || /row-level security|permission denied|unauthorized|not allowed/i.test(e.message || e.error || String(e))); },
  get notOwner() { return !!this.user && this.state.notOwnerFor === this.user.id; },

  async run() {
    if (!this.sb || !this.user || !navigator.onLine || this.notOwner) return;
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    try {
      await this.pull();
      await this.pushTombstones();
      await this.pushNotes();
      await this.pushItems();
      await this.syncStats();
      this.state.lastSync = Date.now(); this.save();
    } catch (e) {
      if (this.isLocked(e)) {
        this.state.notOwnerFor = this.user.id; this.save();
        toast("This account can't use Padhai's cloud — it's private to its owner. Everything still works on this device.", 6000);
      } else { console.warn('sync', e); toast('Sync problem: ' + (e.message || e), 4000); }
    }
    finally {
      this.busy = false; this.renderSettings();
      if (this.again) { this.again = false; this.run(); }
    }
  },

  async pull() {
    // 5-minute overlap guards against small clock differences between devices
    const since = new Date(new Date(this.state.lastPull).getTime() - 5 * 60e3).toISOString();
    let newest = this.state.lastPull, changed = false;
    for (const table of ['items', 'notes']) {
      const { data, error } = await this.sb.from(table).select('id,data,deleted,updated_at').gt('updated_at', since).order('updated_at').limit(1000);
      if (error) throw error;
      for (const row of data) {
        if (row.updated_at > newest) newest = row.updated_at;
        const t = new Date(row.updated_at).getTime();
        if (table === 'notes') changed = (await this.applyNote(row, t)) || changed;
        else changed = (await this.applyItem(row, t)) || changed;
      }
    }
    this.state.lastPull = newest; this.save();
    if (changed) { await refresh(); if (typeof renderNotebook === 'function' && currentScreen === 'notebook') renderNotebook(); }
  },
  async applyNote(row, t) {
    const local = NOTES.find(n => n.id === row.id);
    if (row.deleted) {
      if (!local) return false;
      await DB.del('notes', row.id); NOTES = NOTES.filter(n => n.id !== row.id); return true;
    }
    if (local && (local.updatedAt || 0) >= t) return false;
    const n = Object.assign({}, row.data, { updatedAt: t, syncedAt: t });
    await DB.put('notes', n, true);
    if (local) Object.assign(local, n); else NOTES.push(n);
    return true;
  },
  async applyItem(row, t) {
    const local = ITEMS.find(i => i.id === row.id);
    if (row.deleted) {
      // switched off or deleted on another device: keep this phone's copy, just stop syncing it
      if (!local || !local.cloud) return false;
      local.cloud = false; delete local.uploadedAt; await DB.put('items', local, true); return true;
    }
    const remote = row.data;
    let merged;
    if (!local) {
      merged = Object.assign({}, remote, { cloud: true, fileGone: false, updatedAt: t, syncedAt: t, uploadedAt: t });
    } else {
      const newer = t > (local.updatedAt || 0);
      merged = Object.assign({}, newer ? remote : local, {
        cloud: true, fileGone: local.fileGone, uploadedAt: local.uploadedAt || t,
        // never lose reading progress made on either device
        seen: [...new Set([...(local.seen || []), ...(remote.seen || [])])],
        maxPage: Math.max(local.maxPage || 0, remote.maxPage || 0),
        maxFrac: Math.max(local.maxFrac || 0, remote.maxFrac || 0),
        timeSpent: Math.max(local.timeSpent || 0, remote.timeSpent || 0),
        updatedAt: Math.max(t, local.updatedAt || 0), syncedAt: newer ? t : local.syncedAt,
      });
      if (merged.type === 'pdf' && merged.totalPages) merged.progress = merged.done ? 100 : Math.min(99, Math.round(merged.seen.length / merged.totalPages * 100));
      if (!newer && JSON.stringify(merged.seen) === JSON.stringify(local.seen || [])) return false;
    }
    if (R?.item.id === row.id) return false;        // don't yank the book you're reading right now
    await DB.put('items', merged, true);
    return true;
  },

  async pushTombstones() {
    for (const store of ['items', 'notes']) {
      const ids = this.state.tomb[store]; if (!ids.length) continue;
      const now = new Date().toISOString();
      const { error } = await this.sb.from(store).upsert(ids.map(id => ({ id, data: {}, deleted: true, updated_at: now })));
      if (error) throw error;
      if (store === 'items') await this.sb.storage.from('files').remove(ids.map(id => this.path(id)));
      this.state.tomb[store] = []; this.save();
    }
  },
  async pushNotes() {
    const dirty = NOTES.filter(n => (n.updatedAt || n.created || 0) > (n.syncedAt || 0));
    if (!dirty.length) return;
    const rows = dirty.map(n => { const t = n.updatedAt || n.created || Date.now(); return { id: n.id, data: strip(n), deleted: false, updated_at: new Date(t).toISOString() }; });
    const failed = new Set();
    for (let k = 0; k < rows.length; k += 200) {
      const batch = rows.slice(k, k + 200);
      const { error } = await this.sb.from('notes').upsert(batch);
      if (!error) continue;
      if (this.isLocked(error)) throw error;                    // not the owner's account: stop, don't retry row by row
      // one bad note shouldn't block the rest: retry one by one and skip only the broken one
      for (const row of batch) { const r = await this.sb.from('notes').upsert(row); if (r.error) { failed.add(row.id); console.warn('note sync', row.id, r.error.message); } }
    }
    for (const n of dirty) { if (failed.has(n.id)) continue; n.syncedAt = n.updatedAt || n.created; await DB.put('notes', n, true); }
    if (failed.size) toast(`${failed.size} note(s) couldn't sync and will retry`, 3500);
  },
  async pushItems() {
    for (const i of ITEMS.filter(x => x.cloud)) {
      // 1) the file (only once)
      if (!i.uploadedAt && i.type !== 'link') {
        const rec = await DB.get('files', i.id);
        if (!rec) continue;
        if (rec.blob.size > MAX_UPLOAD) { i.cloud = false; i.cloudError = 'too big'; await DB.put('items', i, true); toast(`"${i.title}" is over 50 MB, kept on this phone only`, 4500); continue; }
        toast(`Uploading "${i.title}" (${fmtSize(rec.blob.size)})…`, 60000);
        const { error } = await this.sb.storage.from('files').upload(this.path(i.id), rec.blob, { upsert: true, contentType: rec.blob.type || 'application/octet-stream' });
        if (error && this.isLocked(error)) throw error;
        if (error) { i.cloudError = error.message; await DB.put('items', i, true); toast('Upload failed: ' + error.message, 4500); continue; }
        i.uploadedAt = Date.now(); toast('Uploaded ✓');
      }
      // 2) metadata + progress
      if ((i.updatedAt || 0) > (i.syncedAt || 0) || !i.syncedAt) {
        const t = i.updatedAt || Date.now();
        const { error } = await this.sb.from('items').upsert({ id: i.id, data: strip(i), deleted: false, updated_at: new Date(t).toISOString() });
        if (error) throw error;
        i.syncedAt = t;
      }
      await DB.put('items', i, true);
    }
  },

  // Reading time: each device uploads its own days; we download the other devices' days
  async syncStats() {
    const dirty = Object.keys(STATS.dirty || {});
    if (dirty.length) {
      const title = (id) => ITEMS.find(i => i.id === id)?.title || '';
      const rows = dirty.map(k => ({
        device_id: DEVICE.id, device_name: DEVICE.name, day: k, seconds: STATS.days[k] || 0,
        by_item: clean(Object.fromEntries(Object.entries(STATS.items?.[k] || {}).map(([id, s]) => [id, { s, t: title(id) }]))),
        updated_at: new Date().toISOString(),
      }));
      for (let k = 0; k < rows.length; k += 200) { const { error } = await this.sb.from('reading_days').upsert(rows.slice(k, k + 200)); if (error) throw error; }
      dirty.forEach(k => delete STATS.dirty[k]); saveStats();
    }
    const since = new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 10);
    const { data, error } = await this.sb.from('reading_days').select('device_id,device_name,day,seconds,by_item').neq('device_id', DEVICE.id).gte('day', since).limit(5000);
    if (error) throw error;
    const next = {};
    for (const r of data) {
      const d = (next[r.device_id] ||= { name: r.device_name, days: {} });
      d.name = r.device_name; d.days[r.day] = { s: r.seconds, items: r.by_item || {} };
    }
    REMOTE = next; localStorage.setItem(REMOTE_KEY, JSON.stringify(REMOTE));
    if (!R && currentScreen === 'library') renderToday();
    if (!R && currentScreen === 'progress') renderProgress();
  },

  // ---------- Settings card ----------
  renderSettings() {
    const el = document.getElementById('syncCard'); if (!el) return;
    if (!this.sb) { el.innerHTML = '<h3>Cloud sync</h3><p class="muted">Not available offline right now.</p>'; return; }
    if (!this.user) {
      el.innerHTML = `<h3>Cloud sync</h3>
        <p class="muted">Log in to read chosen files on any device (phone, laptop). Free space: 1 GB, max 50 MB per file. Only items you switch to ☁ are uploaded.</p>
        <label class="row">Email <input id="sbEmail" type="email" autocomplete="username"></label>
        <label class="row">Password <input id="sbPass" type="password" autocomplete="current-password"></label>
        <div class="btnrow"><button class="btn primary" id="sbIn">Log in</button><button class="btn" id="sbUp">Create account</button></div>
        <p id="sbMsg" class="small" style="margin-top:8px"></p>`;
      $('#sbIn').onclick = () => this.signIn($('#sbEmail').value.trim(), $('#sbPass').value);
      $('#sbUp').onclick = () => this.signUp($('#sbEmail').value.trim(), $('#sbPass').value);
      return;
    }
    if (this.notOwner) {
      el.innerHTML = `<h3>Cloud sync</h3>
        <p>Signed in as <b>${esc(this.user.email)}</b></p>
        <p class="muted">This account can't store anything in this Padhai's cloud: it's private to its owner. Your books, notes and progress still work fully on this device; they just don't sync.</p>
        <div class="btnrow"><button class="btn" id="sbOut">Log out</button></div>`;
      $('#sbOut').onclick = () => this.signOut();
      return;
    }
    const cloudItems = ITEMS.filter(i => i.cloud), used = cloudItems.reduce((a, i) => a + (i.size || 0), 0);
    el.innerHTML = `<h3>Cloud sync</h3>
      <p>Signed in as <b>${esc(this.user.email)}</b></p>
      <div class="meter"><div style="width:${Math.min(100, used / 1e9 * 100)}%"></div></div>
      <p class="muted">${cloudItems.length} item(s) in cloud · ${fmtSize(used)} of 1 GB · last sync ${this.state.lastSync ? ago(this.state.lastSync) : 'never'}${this.busy ? ' · syncing…' : ''}</p>
      <p class="muted small">To put a file in the cloud: Library → ⋯ on the item → "☁ Keep in cloud". On another device, open this same link and log in.</p>
      <div class="btnrow"><button class="btn primary" id="sbSync">Sync now</button><button class="btn" id="sbOut">Log out</button></div>`;
    $('#sbSync').onclick = () => { toast('Syncing…'); this.run(); };
    $('#sbOut').onclick = () => this.signOut();
  },
};
// Postgres can't store the "null" character (\u0000) or half emoji pairs, which some PDFs contain in their text
const BAD_CHARS = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
function clean(v) {
  if (typeof v === 'string') return v.replace(BAD_CHARS, '');
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === 'object') { const o = {}; for (const k in v) o[k] = clean(v[k]); return o; }
  return v;
}
function strip(o) { const c = Object.assign({}, o); LOCAL_ONLY.forEach(k => delete c[k]); delete c.pending; return clean(c); }
window.Sync = Sync;
