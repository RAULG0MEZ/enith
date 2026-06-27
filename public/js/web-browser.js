// web-browser.js — Navegador interno de Enith, MULTI-PESTAÑA. Ella lo controla
// para buscar, abrir varias páginas a la vez (multitasking), interactuar como
// humano (clic/escribir/seleccionar) y VER su contenido (captura visual además
// del código). El usuario lo ve como un panel con pestañas. Solo en Electron.

export class WebBrowser {
  constructor() {
    this.panel = document.getElementById('browser-panel');
    this.tabsEl = document.getElementById('browser-tabs');
    this.viewsEl = document.getElementById('browser-views');
    this.urlEl = document.getElementById('browser-url');
    this.tabs = [];        // { id, view, title, url }
    this.active = -1;
    this._id = 0;
    document.getElementById('browser-newtab')?.addEventListener('click', () => this.newTab('https://www.google.com'));
  }

  available() { return Boolean(window.api && window.api.isDesktop && this.viewsEl); }

  show() { this.panel?.classList.remove('hidden'); }
  hide() { this.panel?.classList.add('hidden'); }
  isOpen() { return this.panel && !this.panel.classList.contains('hidden'); }

  // ---------- Pestañas ----------
  // Crea el <webview> y lo registra, SIN cargar todavía (el src se fija una sola
  // vez en _load, para no romper el guest con un doble seteo about:blank→url).
  _createTab() {
    const view = document.createElement('webview');
    view.className = 'bview';
    view.setAttribute('allowpopups', '');
    this.viewsEl.appendChild(view);
    const tab = { id: ++this._id, view, title: 'Nueva pestaña', url: '' };
    view.addEventListener('page-title-updated', (e) => { tab.title = e.title || tab.title; this._renderTabs(); });
    view.addEventListener('did-navigate', (e) => { if (e.url) { tab.url = e.url; if (tab === this._active() && this.urlEl) this.urlEl.textContent = e.url; this._renderTabs(); } });
    this.tabs.push(tab);
    this.switchTab(this.tabs.length - 1);
    this.show();
    return tab;
  }

  // Carga una URL en una pestaña fijando el src UNA vez; resuelve al terminar.
  _load(tab, url) {
    const view = tab.view;
    tab.url = url;
    if (tab === this._active() && this.urlEl) this.urlEl.textContent = url;
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return; done = true;
        clearTimeout(to);
        view.removeEventListener('did-finish-load', finish);
        view.removeEventListener('did-fail-load', onFail);
        resolve();
      };
      const onFail = (e) => { if (e && e.errorCode === -3) return; finish(); };
      view.addEventListener('did-finish-load', finish);
      view.addEventListener('did-fail-load', onFail);
      const to = setTimeout(finish, 9000);
      try { view.src = url; } catch (e) { try { view.loadURL(url); } catch (_) {} }
    });
  }

  newTab(url) {
    const tab = this._createTab();
    this._load(tab, url || 'https://www.google.com');
    return tab;
  }

  switchTab(i) {
    if (i < 0 || i >= this.tabs.length) return;
    this.active = i;
    // NO tocar display: en un <webview>, display:block lo hace ignorar inset:0 y
    // colapsar a su alto intrínseco (~150px). Mostramos/ocultamos con la clase
    // .active (visibility), así cada pestaña sigue VIVA (multitasking real) y la
    // activa llena todo el panel.
    this.tabs.forEach((t, idx) => { t.view.classList.toggle('active', idx === i); });
    if (this.urlEl) this.urlEl.textContent = this.tabs[i].url || '';
    this._renderTabs();
  }

  closeTab(i) {
    const t = this.tabs[i];
    if (!t) return;
    try { t.view.remove(); } catch {}
    this.tabs.splice(i, 1);
    if (!this.tabs.length) { this.active = -1; this.hide(); this._renderTabs(); return; }
    this.switchTab(Math.min(i, this.tabs.length - 1));
  }

  listTabs() { return this.tabs.map((t, i) => ({ n: i + 1, titulo: t.title, url: t.url, activa: i === this.active })); }

  // Cierra DE VERDAD todo el navegador: destruye los <webview> (lo que DETIENE
  // su audio/video) en vez de solo esconder el panel.
  closeAll() {
    this.tabs.forEach((t) => { try { t.view.remove(); } catch {} });
    this.tabs = [];
    this.active = -1;
    this._renderTabs();
    this.hide();
  }

  _active() { return this.tabs[this.active]; }
  _ensureTab() { if (!this.tabs.length) this.newTab('about:blank'); return this._active(); }

  _renderTabs() {
    if (!this.tabsEl) return;
    this.tabsEl.innerHTML = '';
    this.tabs.forEach((t, idx) => {
      const chip = document.createElement('div');
      chip.className = 'btab' + (idx === this.active ? ' active' : '');
      chip.onclick = () => this.switchTab(idx);
      const label = document.createElement('span');
      label.textContent = (t.title || 'Pestaña').slice(0, 24);
      chip.appendChild(label);
      const x = document.createElement('button');
      x.className = 'btab-close'; x.textContent = '×';
      x.onclick = (e) => { e.stopPropagation(); this.closeTab(idx); };
      chip.appendChild(x);
      this.tabsEl.appendChild(chip);
    });
  }

  // ---------- Navegación (sobre la pestaña activa) ----------
  navigate(url, enNuevaPestania) {
    if (!this.available()) return Promise.resolve();
    this.show();
    // Pestaña nueva (o ninguna abierta): crearla y cargar; si no, navegar la activa.
    const tab = (enNuevaPestania || !this.tabs.length) ? this._createTab() : this._active();
    return this._load(tab, url);
  }

  async search(query, enNuevaPestania) {
    const url = 'https://www.google.com/search?hl=es&q=' + encodeURIComponent(query);
    await this.navigate(url, enNuevaPestania);
    await wait(1100);
    return this.readText();
  }

  _run(code) {
    const t = this._active();
    if (!t) return Promise.resolve('no hay pestaña abierta');
    try { return t.view.executeJavaScript(code, true).catch((e) => 'error: ' + (e?.message || e)); }
    catch (e) { return Promise.resolve('error: ' + (e?.message || e)); }
  }

  async readText(max = 4500) {
    if (!this.available()) return '';
    const txt = await this._run('(document.body && document.body.innerText) || ""');
    return String(txt || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
  }

  // Enlaces principales de la página (para que tras buscar pueda abrir el correcto).
  async links(max = 8) {
    if (!this.available()) return '[]';
    const json = await this._run(`(function(){
      const out=[]; const seen=new Set();
      for (const a of document.querySelectorAll('a[href]')) {
        let h=a.href; const t=(a.innerText||'').trim().replace(/\\s+/g,' ').slice(0,90);
        if(!/^https?:/.test(h)) continue;
        if(h.includes('google.com/') || h.includes('/search?') || h.includes('accounts.google')) continue;
        if(!t) continue;
        if(seen.has(h)) continue; seen.add(h);
        out.push({ url:h, texto:t });
        if(out.length>=${Number(max)}) break;
      }
      return JSON.stringify(out);
    })()`);
    return json || '[]';
  }

  // VER el contenido de la pestaña como imagen (no solo el código).
  async screenshot() {
    const t = this._active();
    if (!t) return null;
    try { const img = await t.view.capturePage(); return img.toDataURL().split(',')[1]; }
    catch (e) { return null; }
  }

  // ---------- Interacción tipo humano ----------
  async controls() {
    const json = await this._run(`(function(){
      const sel='a,button,input,textarea,select,[role=button],[contenteditable=""],[contenteditable=true]';
      const out=[]; let i=0;
      for (const el of document.querySelectorAll(sel)) {
        const r=el.getBoundingClientRect(); const st=getComputedStyle(el);
        if (r.width<3||r.height<3||st.visibility==='hidden'||st.display==='none') continue;
        if (r.bottom<-50 || r.top>innerHeight*4) continue;
        el.setAttribute('data-enith-idx', i);
        let label=(el.getAttribute('aria-label')||el.placeholder||el.value||el.innerText||el.name||el.title||el.alt||'').trim().replace(/\\s+/g,' ').slice(0,70);
        let t=el.tagName.toLowerCase(); if(el.type) t+=':'+el.type;
        out.push({ i, t, label });
        if (++i>70) break;
      }
      return JSON.stringify(out);
    })()`);
    return json || '[]';
  }

  async click(idx) {
    return this._run(`(function(){
      const el=document.querySelector('[data-enith-idx="${Number(idx)}"]');
      if(!el) return 'no encontré ese elemento';
      el.scrollIntoView({block:'center'}); el.focus && el.focus(); el.click();
      return 'clic en: '+((el.innerText||el.value||el.getAttribute('aria-label')||el.tagName)+'').slice(0,50);
    })()`);
  }

  async type(idx, text, enter) {
    const t = JSON.stringify(String(text ?? ''));
    return this._run(`(function(){
      const el=document.querySelector('[data-enith-idx="${Number(idx)}"]');
      if(!el) return 'no encontré ese campo';
      el.scrollIntoView({block:'center'}); el.focus();
      const proto = el.tagName==='TEXTAREA'?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto,'value') && Object.getOwnPropertyDescriptor(proto,'value').set;
      if ((el.tagName==='INPUT'||el.tagName==='TEXTAREA') && setter) setter.call(el, ${t});
      else if (el.isContentEditable) el.textContent = ${t};
      else el.value = ${t};
      el.dispatchEvent(new Event('input',{bubbles:true}));
      el.dispatchEvent(new Event('change',{bubbles:true}));
      ${enter ? `
        for (const ev of ['keydown','keypress','keyup']) el.dispatchEvent(new KeyboardEvent(ev,{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true}));
        if (el.form) { try { el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit(); } catch(e){} }
      ` : ''}
      return 'escribí ${'"'}'+${t}+'${'"'}'+${enter ? `' y di Enter'` : `''`};
    })()`);
  }

  async key(k) {
    const key = String(k || 'Enter');
    return this._run(`(function(){
      const el=document.activeElement||document.body;
      for (const ev of ['keydown','keypress','keyup']) el.dispatchEvent(new KeyboardEvent(ev,{key:${JSON.stringify(key)},bubbles:true}));
      return 'tecla ${'"'}'+${JSON.stringify(key)}+'${'"'}';
    })()`);
  }

  async scroll(dir, amount) {
    const d = (dir === 'arriba' || dir === 'up') ? -1 : 1;
    const amt = Math.max(1, Math.min(10, Number(amount) || 5));
    return this._run(`(function(){ window.scrollBy({top:${d * amt * 0.12} * innerHeight, behavior:'smooth'}); return 'me desplacé'; })()`);
  }

  async selectOption(idx, option) {
    const opt = JSON.stringify(String(option ?? ''));
    return this._run(`(function(){
      const el=document.querySelector('[data-enith-idx="${Number(idx)}"]');
      if(!el || el.tagName!=='SELECT') return 'ese no es un menú';
      const o=[...el.options].find(o=> (o.text||'').toLowerCase().includes(${opt}.toLowerCase()) || o.value===${opt});
      if(!o) return 'no hallé esa opción'; el.value=o.value; el.dispatchEvent(new Event('change',{bubbles:true}));
      return 'elegí: '+o.text;
    })()`);
  }
}

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
