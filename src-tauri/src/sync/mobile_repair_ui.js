  // ══ PRE-G5 MOBILE REPAIR — die Oberflaeche ═══════════════════════════════════════════════════
  //
  // Diese Datei wird woertlich IN die Seiten-IIFE eingebettet und benutzt deren Helfer ($, screen,
  // el, uuid, resizePhoto, TOKEN_KEY). Die Auftraege stellt `MobileRepair` (mobile_repair_commands.js);
  // hier steht nur, was der Benutzer sieht und anfasst.
  //
  // Der Vertrag: das Telefon LIEST ueber `repairs.list` / `repairs.get` und SCHREIBT ueber
  // `repairs.create` / `repairs.update` / `repairs.update_status` — dieselben Fernbefehle, die PC2
  // benutzt. Fotos gehen vorher in die Ablage des Primary. Nummer, Gutscheincode, Status,
  // Filiale, Mandant, Benutzer und alle Betragsableitungen macht der Primary.

  const RP_DB = 'lataif_mobile_repair', RP_STORE = 'repairIntents';
  function rpIdbOpen() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(RP_DB, 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains(RP_STORE)) db.createObjectStore(RP_STORE, { keyPath: 'key' });
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  const rpStore = {
    async get(k) { const db = await rpIdbOpen(); return idbReq(db.transaction(RP_STORE, 'readonly').objectStore(RP_STORE).get(k)); },
    async put(e) { const db = await rpIdbOpen(); return idbReq(db.transaction(RP_STORE, 'readwrite').objectStore(RP_STORE).put(e)); },
    async delete(k) { const db = await rpIdbOpen(); return idbReq(db.transaction(RP_STORE, 'readwrite').objectStore(RP_STORE).delete(k)); },
    async getAll() { const db = await rpIdbOpen(); return idbReq(db.transaction(RP_STORE, 'readonly').objectStore(RP_STORE).getAll()); },
  };
  const rpClient = MobileRepair.createClient({
    fetchFn: (u, o) => fetch(u, o),
    store: rpStore,
    genId: uuid,
    token: () => localStorage.getItem(TOKEN_KEY) || '',
  });

  // Maskenfeld je Repair-Feld — eine Zuordnung, von Lesen und Schreiben gemeinsam benutzt.
  const RP_INPUTS = {
    issueDescription: 'rpIssue', itemBrand: 'rpBrand', itemModel: 'rpModel',
    itemReference: 'rpReference', itemSerial: 'rpSerial',
    estimatedCost: 'rpEstimatedCost', chargeToCustomer: 'rpChargeToCustomer',
    estimatedReady: 'rpEstimatedReady', diagnosis: 'rpDiagnosis', notes: 'rpNotes',
    itemCategoryId: 'rpCategory',
  };
  // `slots` sind die Bilder in der Reihenfolge, die der Benutzer sieht: entweder ein GESPEICHERTES
  // (`keep` = sein Platz in der gespeicherten Liste) oder ein NEUES (Daten-URL, spaeter eine
  // Staging-Kennung). Genau daraus wird der Bildplan der Aenderung.
  const RP = { mode: 'create', repair: null, slots: [], customer: null, draftKey: null, busy: false, bildUrls: [] };

  function rpFormValues() {
    const f = {};
    for (const k in RP_INPUTS) f[k] = $(RP_INPUTS[k]).value;
    f.itemAttributes = rpReadAttrs();
    return f;
  }
  function rpFillForm(v) {
    rpKategorien(v ? v.itemCategoryId : null);
    for (const k in RP_INPUTS) $(RP_INPUTS[k]).value = (v && v[k] !== null && v[k] !== undefined) ? String(v[k]) : '';
    // REPAIR-MOBILE-PARITY — eine NEUE Reparatur beginnt mit Watch, wie am Rechner (wirklich gewaehlt).
    if (RP.mode === 'create' && !$('rpCategory').value && rpKategorieListe().some((c) => c.id === RP_DEFAULT_CATEGORY)) {
      $('rpCategory').value = RP_DEFAULT_CATEGORY;
    }
    rpRenderAttrs($('rpCategory').value, v && v.itemAttributes);
  }

  // ── REPAIR-MOBILE-PARITY (Owner 17.12.) — die Artikelfelder der Kategorie ─────────────────────
  // Dieselbe Definition wie New Repair am Rechner (`repairFields` im Feldschema, aus REPAIR_FIELDS erzeugt).
  // Gespeichert wird in `itemAttributes` — dieselbe Spalte wie am Rechner, kein neues Feld. Merkmale, die die Maske
  // nicht zeigt (z. B. die Steinliste), bleiben beim Bearbeiten unveraendert erhalten.
  const RP_DEFAULT_CATEGORY = 'cat-watch';
  function rpRepairFields(catId) {
    const all = (typeof SCHEMA !== 'undefined' && SCHEMA && SCHEMA.repairFields) || {};
    return Array.isArray(all[catId]) ? all[catId] : [];
  }
  function rpAttrSichtbar(f) {
    if (!f.dependsOn) return true;
    const dep = $('rpa_' + f.dependsOn.key);
    return !!dep && f.dependsOn.valueIncludes.indexOf(dep.value) !== -1;
  }
  function rpAttrAbhaengigkeiten(catId) {
    for (const f of rpRepairFields(catId)) {
      const row = $('rparow_' + f.key);
      if (row) row.classList.toggle('hidden', !rpAttrSichtbar(f));
    }
  }
  /** Gespeicherte Merkmale mit einer Steinliste (oder anderem Nicht-Flachen) nimmt der Primary vom Telefon nicht an. */
  function rpHatNichtFlach(werte) {
    return Object.values(werte || {}).some((x) => x !== null && typeof x === 'object');
  }
  /** Bearbeiten derselben Kategorie, deren gespeicherte Merkmale eine Steinliste tragen: Merkmale nur lesen, nie senden. */
  function rpAttrsGesperrt(catId) {
    return RP.mode !== 'create' && !!RP.repair && String(RP.repair.itemCategoryId || '') === catId
      && rpHatNichtFlach(RP.repair.itemAttributes);
  }
  function rpRenderAttrs(catId, werte) {
    const host = $('rpAttrs');
    if (!host) return;
    host.innerHTML = '';
    const v = werte || {};
    const gesperrt = rpAttrsGesperrt(catId);
    if (gesperrt) host.appendChild(el('div', { class: 'hint', 'data-rp-attrs-locked': '1' }, 'This item has a stone list — item details can be changed on the desktop.'));
    for (const f of rpRepairFields(catId)) {
      const row = el('div', { class: 'row', id: 'rparow_' + f.key });
      const lbl = el('label');
      lbl.textContent = f.label + (f.unit ? ' (' + f.unit + ')' : '');
      if (f.required) lbl.appendChild(el('span', { class: 'req' }, ' *'));
      row.appendChild(lbl);
      let c;
      const jetzt = v[f.key];
      if (f.type === 'select' || f.type === 'boolean') {
        c = el('select', { id: 'rpa_' + f.key, 'data-rp-attr': f.key });
        c.appendChild(el('option', { value: '' }, '— Select —'));
        const opts = f.type === 'boolean' ? [['true', 'Yes'], ['false', 'No']] : (f.options || []).map((o) => [o, o]);
        for (const [w, t] of opts) c.appendChild(el('option', { value: w }, t));
        // Ein gespeicherter Wert ausserhalb der Liste bleibt waehlbar — sonst leerte das Speichern ihn still.
        const s = jetzt === undefined || jetzt === null ? '' : String(jetzt);
        if (s && !opts.some(([w]) => w === s)) c.appendChild(el('option', { value: s }, s));
        c.value = s;
        c.onchange = () => rpAttrAbhaengigkeiten(catId);
      } else {
        c = el('input', { id: 'rpa_' + f.key, 'data-rp-attr': f.key, type: f.type === 'number' ? 'number' : 'text' });
        if (f.type === 'number') { c.setAttribute('inputmode', 'decimal'); c.setAttribute('step', 'any'); c.setAttribute('min', '0'); }
        c.value = jetzt === undefined || jetzt === null ? '' : String(jetzt);
      }
      if (gesperrt) c.disabled = true;
      row.appendChild(c);
      host.appendChild(row);
    }
    rpAttrAbhaengigkeiten(catId);
  }
  /** Die Merkmale fuer den Rumpf: gespeicherte (gleiche Kategorie) + die Felder der Maske; leer = entfernt. */
  function rpReadAttrs() {
    const catId = $('rpCategory').value;
    const gleich = RP.mode !== 'create' && RP.repair && String(RP.repair.itemCategoryId || '') === catId;
    const out = Object.assign({}, gleich ? (RP.repair.itemAttributes || {}) : {});
    RP.attrFehler = '';
    // Steinliste gespeichert: das Gelesene unverändert zurück — dann reist kein Merkmal, und nichts geht verloren.
    if (rpAttrsGesperrt(catId)) return out;
    for (const f of rpRepairFields(catId)) {
      const e = $('rpa_' + f.key);
      if (!e) continue;
      const roh = String(e.value || '').trim();
      if (!rpAttrSichtbar(f) || roh === '') { delete out[f.key]; continue; }
      if (f.type === 'number') {
        const n = Number(roh.replace(',', '.'));
        if (!Number.isFinite(n) || n < 0) { RP.attrFehler = f.label; continue; }
        out[f.key] = n;
      } else if (f.type === 'boolean') {
        out[f.key] = roh === 'true';
      } else {
        out[f.key] = roh;
      }
    }
    return out;
  }
  /**
   * HOTFIX F3 — die Auswahl der Kategorie: die bestehenden Kategorien des Hauses (dasselbe Feldschema wie die
   * Kollektion). Traegt eine gespeicherte Reparatur eine Kategorie, die hier nicht steht, bleibt sie als eigener
   * Eintrag waehlbar — sonst wuerde das Speichern sie still leeren.
   */
  function rpKategorieListe() {
    return (typeof SCHEMA !== 'undefined' && SCHEMA && Array.isArray(SCHEMA.categories)) ? SCHEMA.categories : [];
  }
  function rpKategorien(behalten) {
    const sel = $('rpCategory');
    if (!sel) return;
    sel.innerHTML = '';
    sel.appendChild(el('option', { value: '' }, 'Category — choose…'));
    const liste = rpKategorieListe();
    for (const c of liste) sel.appendChild(el('option', { value: c.id }, c.name));
    const id = behalten ? String(behalten) : '';
    if (id && !liste.some((c) => c.id === id)) sel.appendChild(el('option', { value: id }, id));
  }
  // REPAIR-MOBILE-PARITY — Kategorie gewechselt: die Felder der neuen Kategorie; zurück zur gespeicherten bringt deren Werte.
  $('rpCategory').onchange = () => {
    const catId = $('rpCategory').value;
    const gleich = RP.mode !== 'create' && RP.repair && String(RP.repair.itemCategoryId || '') === catId;
    rpRenderAttrs(catId, gleich ? RP.repair.itemAttributes : {});
  };
  /**
   * BUSINESS-DATE — der Tag der Annahme. Beim Erfassen heute vorbelegt und waehlbar (rueckdatierbar,
   * nicht in der Zukunft); an einer bestehenden Reparatur nur Auskunft — geaendert wird er nicht.
   */
  function rpReceivedDate(wert, waehlbar) {
    const feld = $('rpReceivedDate');
    feld.max = MobileBusinessDate.latestBusinessDate();
    feld.value = waehlbar ? MobileBusinessDate.todayIso() : String(wert || '').slice(0, 10);
    feld.disabled = !waehlbar;
  }
  function rpSay(id, text, good) {
    const el2 = $(id);
    // Eine Meldung, die ins Leere geht, waere die schlimmste Sorte Fehler: der Benutzer haelt ein
    // stummes Fenster fuer Erfolg. Fehlt das Feld, sagt es wenigstens die Konsole.
    if (!el2) { try { console.error('[repair] message target missing: ' + id + ' — ' + text); } catch (e) { /* egal */ } return; }
    el2.textContent = text || '';
    el2.classList.toggle('hidden', !text);
    // Der Knopf steht unten, die Meldung oben: auf einem Telefon liegen Welten dazwischen (gemessen
    // 2498 px). Wer speichert und nichts sieht, haelt den Knopf fuer tot und tippt weiter. Also holt
    // die Meldung den Blick zu sich.
    if (text && typeof el2.scrollIntoView === 'function') {
      try { el2.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { /* aeltere Form, egal */ }
    }
    if (good !== undefined && id === 'rpAiMsg') el2.style.color = good ? '#7FA87F' : '#AA6E6E';
  }
  function rpClearMsgs() { rpSay('rpError', ''); rpSay('rpSuccess', ''); rpSay('rpAiMsg', ''); }

  // ── Bilder ───────────────────────────────────────────────────────────────────────────────────
  /** Objekt-URLs der gespeicherten Fotos wieder freigeben (eine Maske, ein Satz). */
  function rpGibBilderFrei() {
    for (const u of RP.bildUrls || []) { try { URL.revokeObjectURL(u); } catch (e) { /* schon weg */ } }
    RP.bildUrls = [];
  }

  /** Die Bytes eines gespeicherten Fotos einmalig als Daten-URL — nur fuer die KI-Anfrage. */
  async function rpBytesAlsDatenUrl(key) {
    try {
      const res = await fetch('/api/media?key=' + encodeURIComponent(key), {
        headers: { Authorization: 'Bearer ' + (localStorage.getItem(TOKEN_KEY) || '') },
      });
      if (!res.ok) return '';
      const blob = await res.blob();
      return await new Promise((fertig) => {
        const leser = new FileReader();
        leser.onload = () => fertig(String(leser.result || ''));
        leser.onerror = () => fertig('');
        leser.readAsDataURL(blob);
      });
    } catch (e) { return ''; }
  }

  /** Ein gespeichertes Foto ANGEMELDET holen und als Objekt-URL in die Vorschau geben. */
  async function rpMalGespeicherteBilder() {
    let gemalt = 0;
    for (const slot of RP.slots) {
      if (slot.src || !slot.key) continue;
      try {
        const res = await fetch('/api/media?key=' + encodeURIComponent(slot.key), {
          headers: { Authorization: 'Bearer ' + (localStorage.getItem(TOKEN_KEY) || '') },
        });
        if (!res.ok) continue;
        const url = URL.createObjectURL(await res.blob());
        RP.bildUrls.push(url);
        slot.src = url;
        gemalt += 1;
      } catch (err) { /* ein fehlendes Foto darf die Maske nicht aufhalten */ }
    }
    if (gemalt) rpRenderPhotos();
  }

  function rpRenderPhotos() {
    const strip = $('rpPhotoStrip'), hint = $('rpPhotoHint'), status = $('rpPhotoStatus');
    strip.innerHTML = '';
    const has = RP.slots.length > 0;
    strip.classList.toggle('hidden', !has);
    hint.classList.toggle('hidden', !has);
    status.classList.toggle('hidden', !has);
    if (has) status.textContent = RP.slots.length + ' / ' + MobileRepair.MAX_PHOTOS;
    // MOBILE-REPAIR-GALLERY — Kamera und Galerie sind ZWEI Wege in DIESELBE Liste: voll heisst beide zu.
    const max = MobileRepair.MAX_PHOTOS, n = RP.slots.length, voll = n >= max;
    for (const id of ['rpTakePhoto', 'rpChooseGallery']) { const b = $(id); if (b) b.classList.toggle('is-full', voll); }
    for (const id of ['rpPhotoInput', 'rpGalleryInput']) { const i = $(id); if (i) i.disabled = voll; }
    $('rpPhotoCount').textContent = voll ? max + ' of ' + max + ' photos — remove one to add another.'
      : n ? n + ' of ' + max + ' — ' + (max - n) + ' more possible.'
        : 'The item as handed in — up to ' + max + '. The first photo is the cover.';
    RP.slots.forEach((slot, i) => {
      const t = el('div', { class: 'photo-thumb' + (i === 0 ? ' is-primary' : '') });
      const im = el('img');
      // Ohne Quelle bleibt das Feld leer, bis die angemeldete Medienroute geantwortet hat — nie ein
      // nacktes <img src="/api/media/…">, das ohne Ausweis nur ein Fragezeichen zeigt.
      const quelle = slot.src || slot.dataUrl;
      if (quelle) im.src = quelle;
      t.appendChild(im);
      if (i === 0) t.appendChild(el('div', { class: 'cover' }, 'FIRST'));
      const rm = el('button', { type: 'button', class: 'rm' }, '✕');
      rm.onclick = (ev) => { ev.stopPropagation(); ev.preventDefault(); RP.slots.splice(i, 1); rpRenderPhotos(); };
      t.appendChild(rm);
      t.onclick = () => { if (i === 0) return; const [p] = RP.slots.splice(i, 1); RP.slots.unshift(p); rpRenderPhotos(); };
      strip.appendChild(t);
    });
    $('rpAiBtn').classList.toggle('hidden', !has);
  }
  // MOBILE-REPAIR-GALLERY — EIN Handler fuer Kamera und Galerie (wie beim Einkauf): ein Galeriebild ist genau ein
  // neues Bild wie ein Kamerabild — es kommt hinten DAZU, gespeicherte Fotos und das Titelbild bleiben, nichts wird
  // ersetzt. Jeder Grund wird benannt: voll, nicht lesbar oder schon dabei (dasselbe Foto zweimal aus der Galerie
  // gewaehlt — es wuerde sonst zweimal hochgeladen und zweimal an der Reparatur haengen).
  async function rpAddPhotos(e) {
    const input = (e && e.target) || null;
    const files = Array.from((input && input.files) || []);
    if (input) input.value = '';
    // Eine abgebrochene Auswahl liefert keine Dateien — dann bleibt alles, wie es war.
    if (!files.length) return;
    let zuViele = 0, unlesbar = 0, doppelt = 0;
    for (const f of files) {
      if (RP.slots.length >= MobileRepair.MAX_PHOTOS) { zuViele += 1; continue; }
      let dataUrl;
      try { dataUrl = await resizePhoto(f, 1600, 0.85); } catch (err) { unlesbar += 1; continue; }
      if (RP.slots.some((s) => s.dataUrl === dataUrl)) { doppelt += 1; continue; }
      RP.slots.push({ dataUrl: dataUrl, src: dataUrl });
    }
    rpRenderPhotos();
    const gruende = [];
    if (zuViele) gruende.push(zuViele + ' photo(s) not added — at most ' + MobileRepair.MAX_PHOTOS + ' per repair.');
    if (unlesbar) gruende.push(unlesbar + ' photo(s) could not be read.');
    if (doppelt) gruende.push(doppelt + ' photo(s) already added.');
    if (gruende.length) rpSay('rpError', gruende.join(' '));
  }
  $('rpPhotoInput').onchange = rpAddPhotos;
  $('rpGalleryInput').onchange = rpAddPhotos;

  // ── Kunde ────────────────────────────────────────────────────────────────────────────────────
  function rpSetCustomer(id, name) {
    RP.customer = id ? { id: id, name: name || id } : null;
    const badge = $('rpCustomerPicked');
    badge.textContent = RP.customer ? RP.customer.name : '';
    badge.classList.toggle('hidden', !RP.customer);
  }
  $('rpCustomerSearchBtn').onclick = async () => {
    const box = $('rpCustomerResults');
    box.innerHTML = '';
    const r = await rpClient.read('customers.list', { q: $('rpCustomerSearch').value, limit: 10 });
    if (!r.ok) { rpSay('rpError', 'Customer search failed (' + r.code + ')'); return; }
    const items = (r.value && r.value.items) || [];
    if (!items.length) { box.appendChild(el('div', { class: 'hint' }, 'No customer found.')); return; }
    items.forEach((c) => {
      const name = [c.firstName, c.lastName].filter(Boolean).join(' ') || c.company || c.id;
      const b = el('button', { type: 'button', class: 'secondary' }, name + (c.phone ? ' · ' + c.phone : ''));
      b.onclick = () => { rpSetCustomer(c.id, name); box.innerHTML = ''; };
      box.appendChild(b);
    });
  };
  // MEDIA-IDENTITY §5 — das optionale Ausweisfoto des neuen Kunden. Es liegt NUR hier, bis der
  // Auftrag hinausgeht: kein Entwurf speichert es, keine Wiederherstellung bringt es zurueck.
  RP.idPhoto = null;
  // MOBILE-REPAIR-GALLERY — dasselbe Ausweisfoto aus der Kamera ODER der Galerie (ein Handler, wie beim Einkauf).
  async function rpPickIdPhoto(e) {
    const input = (e && e.target) || null;
    const f = (input && input.files && input.files[0]) || null;
    if (input) input.value = '';
    if (!f) return;
    try {
      RP.idPhoto = await resizePhoto(f, 1600, 0.85);
      const p = $('rpCustomerIdPreview');
      p.src = RP.idPhoto; p.classList.remove('hidden');
    } catch (err) { RP.idPhoto = null; rpSay('rpError', 'That ID photo could not be read.'); }
  }
  $('rpCustomerIdPhoto').onchange = rpPickIdPhoto;
  $('rpCustomerIdPhotoGallery').onchange = rpPickIdPhoto;
  function rpClearIdPhoto() {
    RP.idPhoto = null;
    const p = $('rpCustomerIdPreview');
    p.removeAttribute('src'); p.classList.add('hidden');
  }
  // MOBILE-CONTACT — Vorwahl, Nummer und Ausweisnummer wie am Rechner und beim Einkauf: EINE Regel (`MobileContact`).
  // Die Hinweise sind weich — nie eine Sperre.
  MobileContact.COUNTRIES.forEach((c) => $('rpCustomerPhoneIso').appendChild(el('option', { value: c.iso }, MobileContact.optionLabel(c))));
  function rpContactHints() {
    const iso = $('rpCustomerPhoneIso').value || MobileContact.DEFAULT_ISO;
    $('rpCustomerPhone').placeholder = MobileContact.countryOf(iso).example || '';
    $('rpCustomerPhoneHint').textContent = MobileContact.phoneHint(iso, $('rpCustomerPhone').value);
    $('rpCustomerPersonalIdHint').textContent = MobileContact.personalIdHint($('rpCustomerPersonalId').value);
  }
  function rpContactReset() {
    $('rpCustomerPhoneIso').value = MobileContact.DEFAULT_ISO;
    $('rpCustomerPhone').value = ''; $('rpCustomerPersonalId').value = '';
    rpContactHints();
  }
  $('rpCustomerPhoneIso').onchange = rpContactHints;
  $('rpCustomerPhone').oninput = rpContactHints;
  $('rpCustomerPersonalId').oninput = rpContactHints;
  rpContactReset();
  $('rpCustomerCreateBtn').onclick = async () => {
    const first = $('rpCustomerFirst').value.trim(), last = $('rpCustomerLast').value.trim();
    if (!first && !last) { rpSay('rpError', 'A new customer needs a name.'); return; }
    const key = 'customer:' + (RP.draftKey || 'draft');
    const body = { firstName: first, lastName: last };
    Object.assign(body, MobileContact.contactFields($('rpCustomerPhoneIso').value, $('rpCustomerPhone').value, $('rpCustomerPersonalId').value));
    // Erst die Bytes in die Ablage, dann der Auftrag mit ihrer Kennung. Scheitert die Ablage,
    // geht GAR NICHTS hinaus — sonst entstuende ein Kunde ohne das Dokument, das jemand gerade
    // aufgenommen hat, und niemand wuesste, dass es fehlt.
    if (RP.idPhoto) {
      const s = await rpClient.stagePhoto(RP.idPhoto);
      if (!s.ok) { rpSay('rpError', 'The ID photo could not be sent (' + s.code + '). Nothing was created.'); return; }
      body.idPhotoStagingId = s.stagingId;
    }
    const r = await rpClient.mutate(key, 'customers.create', body);
    if (r.kind === 'ok' && r.value && r.value.customerId) {
      rpSetCustomer(r.value.customerId, r.value.name || (first + ' ' + last).trim());
      rpSay('rpSuccess', 'Customer created.');
      $('rpCustomerFirst').value = ''; $('rpCustomerLast').value = '';
      rpContactReset();
      rpClearIdPhoto();
    } else {
      rpSay('rpError', rpMessageFor(r, 'The customer was not created'));
    }
  };

  // ── Antworten in Worte ───────────────────────────────────────────────────────────────────────
  function rpMessageFor(r, what) {
    if (r.kind === 'rejected') return what + ': ' + (r.code || 'refused by the main computer') + '.';
    if (r.kind === 'conflict') {
      return 'The main computer holds this save number for different content. Open "Unresolved saves" '
        + 'and clarify it there — do not enter it twice.';
    }
    if (r.kind === 'changed_while_open') {
      return 'An earlier save of this is still open and your changes were NOT sent. Clarify it under '
        + '"Unresolved saves" first, then save your change.';
    }
    if (r.kind === 'not_sent') return 'Nothing was sent — this phone could not store the save number.';
    if (r.kind === 'unauthorized') return 'Your session ended. Please sign in again.';
    return 'No answer from the main computer — it MAY have been saved. It stays under "Unresolved saves"; '
      + 'clarify it there before entering it again.';
  }

  // ── Offene Vorhaben ──────────────────────────────────────────────────────────────────────────
  async function rpRenderOpen() {
    const list = await rpClient.openIntents();
    const box = $('rpOpenBox'), ul = $('rpOpenList');
    ul.innerHTML = '';
    box.classList.toggle('hidden', list.length === 0);
    list.forEach((rec) => {
      const line = el('div', { class: 'row' });
      line.appendChild(el('div', { class: 'hint' }, rec.op + ' · ' + rec.state + (rec.lastCode ? ' · ' + rec.lastCode : '')));
      const b = el('button', { type: 'button', class: 'secondary' }, 'Clarify now');
      b.onclick = async () => {
        b.disabled = true;
        const r = await rpClient.mutate(rec.key, rec.op, rec.payload, { clarify: true });
        b.disabled = false;
        if (r.kind === 'ok') rpSay('rpHomeError', '');
        else rpSay('rpHomeError', rpMessageFor(r, 'Still not settled'));
        await rpRenderOpen();
        await rpLoadList($('rpSearch').value);
      };
      line.appendChild(b);
      ul.appendChild(line);
    });
  }

  // ── Liste ────────────────────────────────────────────────────────────────────────────────────
  // REPAIR-PREVIEW-PARITY — dieselben Filter wie am Rechner; gefiltert wird am Primary (`repairs.list`).
  const RP_FILTER = { workType: '', source: '' };
  const RP_ART_CHIPS = [['', 'All work'], ['polishing', 'Polishing'], ['service', 'Service'], ['gold_work', 'Gold Work'], ['engraving', 'Engraving']];
  const RP_QUELLE_CHIPS = [['', 'All sources'], ['inhouse', 'In-house'], ['external', 'Workshop'], ['hybrid', 'Hybrid']];
  function rpChips() {
    const mal = (id, liste, feld, attr) => {
      const box = $(id);
      box.innerHTML = '';
      liste.forEach(([wert, text]) => {
        const an = RP_FILTER[feld] === wert;
        const b = el('button', { type: 'button', class: 'secondary', [attr]: wert || 'all', 'aria-pressed': String(an) }, text);
        b.style.cssText = 'flex: none; width: auto; margin: 0; min-height: 36px; padding: 8px 12px; font-size: 12px;'
          + (an ? ' background: #715DE3; border-color: #715DE3; color: #FFFFFF;' : '');
        b.onclick = () => { RP_FILTER[feld] = wert; rpChips(); rpLoadList($('rpSearch').value); };
        box.appendChild(b);
      });
    };
    mal('rpWorkTypeChips', RP_ART_CHIPS, 'workType', 'data-rp-filter-worktype');
    mal('rpSourceChips', RP_QUELLE_CHIPS, 'source', 'data-rp-filter-source');
  }

  function rpArtWort(t) { return String(t || '').split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' '); }

  async function rpLoadList(q) {
    const box = $('rpList');
    box.innerHTML = '';
    rpChips();
    const r = await rpClient.read('repairs.list', { q: q || '', limit: 25, workType: RP_FILTER.workType, source: RP_FILTER.source });
    if (!r.ok) {
      rpSay('rpHomeError', r.status === 503
        ? 'The main computer is not answering right now (is LATAIF open on it?).'
        : 'Could not load repairs (' + r.code + ').');
      return;
    }
    rpSay('rpHomeError', '');
    const items = (r.value && r.value.items) || [];
    if (!items.length) { box.appendChild(el('div', { class: 'hint' }, 'No repairs found.')); return; }
    items.forEach((it) => {
      const card = el('div', { class: 'card' });
      // REPAIR-REDESIGN — wer arbeitet (In-house / External workshop / Hybrid), fertig vom Primary (`repairs.list`).
      const wer = it.work && it.work.label ? ' · ' + it.work.label + (it.work.savedLabel ? ' (saved as ' + it.work.savedLabel + ')' : '') : '';
      const b = el('button', { type: 'button', class: 'secondary', 'data-rp-work-source': (it.work && it.work.kind) || '' },
        it.repairNumber + ' · ' + (it.itemBrand || '') + ' ' + (it.itemModel || '') + ' · ' + it.status + wer);
      b.onclick = () => rpOpen(it.id);
      card.appendChild(b);
      // Wie die Karte der Vorschau: Problem, Arbeitsarten, Kosten und Preis — alles fertig vom Primary.
      const w = it.work || {};
      card.appendChild(el('div', { class: 'hint', 'data-rp-card-issue': it.repairNumber }, 'Issue: ' + (it.issueDescription || '—')));
      if ((w.workTypes || []).length || it.viaIssue) {
        card.appendChild(el('div', { class: 'hint', 'data-rp-card-types': it.repairNumber },
          (w.workTypes || []).map(rpArtWort).join(', ') + (it.viaIssue ? ' Found via Issue' : '')));
      }
      card.appendChild(el('div', { class: 'hint', 'data-rp-card-money': it.repairNumber },
        'Cost ' + Number(w.totalCost || 0).toFixed(3) + ' · Charge ' + Number(it.chargeToCustomer || 0).toFixed(3)));
      box.appendChild(card);
    });
  }

  // ── Eine Reparatur oeffnen ───────────────────────────────────────────────────────────────────
  // `keepMsgs`: nach einem Speichern wird die Reparatur sofort neu geladen — die Bestaetigung darf
  // dabei NICHT verschwinden, sonst hat der Benutzer gespeichert und sieht nie, dass es geklappt hat.
  async function rpOpen(id, opts) {
    if (!opts || !opts.keepMsgs) rpClearMsgs();
    // `keepForm`: nach einer Werkstatt- oder Statushandlung wird der Stand neu gelesen — aber was der
    // Mensch in die Kopffelder getippt und NOCH NICHT gespeichert hat, darf dabei nicht verschwinden.
    // Vorher loeschte das Neuladen es still; danach sah „Save Changes" keine Aenderung mehr und sagte
    // „Nothing changed." — die Arbeit war weg, ohne dass es jemand gemerkt haette.
    const vorherRep = RP.repair;
    const getippt = (opts && opts.keepForm && vorherRep) ? rpFormValues() : null;
    const neueFotos = (opts && opts.keepForm) ? RP.slots.filter((s) => !s.keep && !s.legacy) : [];
    const r = await rpClient.read('repairs.get', { id: id });
    if (!r.ok) { rpSay('rpHomeError', 'Could not open the repair (' + r.code + ').'); return; }
    const rep = r.value || {};
    RP.mode = 'edit';
    RP.repair = rep;
    RP.customer = null;
    // MEDIA-REPAIR — gespeicherte Fotos sind Referenzen: die Kennung bleibt im Platz, die Bytes
    // holt die Maske gleich ueber die angemeldete Medienroute (nie ein nacktes <img src=…>).
    rpGibBilderFrei();
    RP.slots = (rep.mediaIds || []).map((mediaId, i) => ({ keep: mediaId, key: (rep.mediaKeys || [])[i], src: '' }));
    if (!RP.slots.length) RP.slots = (rep.images || []).map((src) => ({ keep: '', src: src, legacy: true }));
    void rpMalGespeicherteBilder();
    rpFillForm(rep);
    rpReceivedDate(rep.receivedAt, false);
    if (getippt) {
      // Nur die Felder zurueckholen, die gegenueber dem ZULETZT GELESENEN Stand getippt waren — der
      // Rest kommt frisch vom Primary (er hat vielleicht gerechnet, etwa Kosten und Marge).
      let offen = 0;
      for (const k in RP_INPUTS) {
        const alt = (vorherRep[k] === null || vorherRep[k] === undefined) ? '' : String(vorherRep[k]);
        if (getippt[k] !== alt) { $(RP_INPUTS[k]).value = getippt[k]; offen += 1; }
      }
      for (const foto of neueFotos) {
        if (RP.slots.length < MobileRepair.MAX_PHOTOS) { RP.slots.push(foto); offen += 1; }
      }
      if (offen) {
        rpSay('rpSuccess', 'Your unsaved entries are still here — press "Save Changes" to store them.');
      }
    }
    $('rpHeadline').textContent = rep.repairNumber || 'Repair';
    $('rpSubline').textContent = (rep.itemBrand || '') + ' ' + (rep.itemModel || '')
      + (rep.work && rep.work.label ? ' · ' + rep.work.label + (rep.work.savedLabel ? ' (saved as ' + rep.work.savedLabel + ')' : '') : '');
    $('rpCustomerCard').classList.add('hidden');
    $('rpDiagnosisRow').classList.remove('hidden');
    $('rpSaveBtn').textContent = 'Save Changes';
    rpRenderPhotos();
    rpRenderLines(rep);
    rpRenderGoldHistory(rep);
    rpRenderStatus(rep);
    // Werkstattwege gibt es nur an einer BESTEHENDEN Reparatur — und die Rechnung nur, solange es
    // keine gibt (der Primary wuerde eine zweite ohnehin abweisen; hier steht sie gar nicht erst).
    $('rpWorkCard').classList.remove('hidden');
    $('rpInvoiceBtn').classList.toggle('hidden', !!rep.invoiceId);
    $('rpTaxScheme').classList.toggle('hidden', !!rep.invoiceId);
    rpSay('rpWorkMsg', rep.invoiceId ? 'This repair is invoiced — its cost lines are frozen.' : '', true);
    await rpLadeLieferanten();
    screen('formRepair');
  }

  function rpRenderLines(rep) {
    const lines = rep.lines || [];
    $('rpLinesCard').classList.remove('hidden');
    $('rpLinesTotal').textContent = 'open ' + (rep.openLineTotal || 0);
    const box = $('rpLines');
    box.innerHTML = '';
    // REPAIR-REDESIGN — Arbeit und Material getrennt, je mit Summe (die Summen rechnet der Primary: `work`).
    const arbeit = lines.filter((l) => !l.materialKind);
    const material = lines.filter((l) => !!l.materialKind);
    const w = rep.work || {};
    const gruppen = [
      { titel: 'Work / Labour', summe: w.workCost, zeilen: arbeit, key: 'work' },
      { titel: 'Materials / Parts', summe: w.materialCost, zeilen: material, key: 'material' },
    ];
    gruppen.forEach((g) => {
      box.appendChild(el('div', { class: 'hint', 'data-rp-line-group': g.key },
        g.titel + (g.summe !== undefined ? ' — ' + g.summe : '')));
      if (!g.zeilen.length) {
        box.appendChild(el('div', { class: 'hint' }, g.key === 'work' ? 'No work line yet.' : 'No material.'));
        return;
      }
      g.zeilen.forEach(rpZeile);
    });
    // Die Summen und die Marge rechnet der Primary (`work`); hier stehen sie nur.
    const sum = $('rpTotals');
    sum.innerHTML = '';
    const reihe = (titel, wert, key) => {
      const z = el('div', { 'data-rp-total': key }, titel + ': ' + (wert === null || wert === undefined ? '—' : Number(wert).toFixed(3)));
      sum.appendChild(z);
    };
    reihe('Work cost', w.workCost, 'work');
    reihe('Material cost', w.materialCost, 'material');
    reihe('Total actual cost', w.totalCost, 'total');
    reihe('Charge to client', rep.chargeToCustomer, 'charge');
    reihe('Margin', w.margin, 'margin');
  }

  function rpZeile(l) {
    const box = $('rpLines');
    const zeile = el('div', { class: 'row' });
    // Quelle, Art, Erfasstes, Text, Betrag, Stand — die Beschriftung baut MobileRepair, damit am
    // Telefon und am Rechner dieselbe Schreibweise steht.
    zeile.appendChild(el('div', { class: 'hint' }, MobileRepair.lineText(l)));
    // Zuruecknehmen nur, wo der PRIMARY es erlaubt: `editable` heisst offen und ohne gebuchte
    // Zahlung. Das entscheidet er, nicht eine Nachbildung hier.
    if (l.editable) {
      const b = el('button', { type: 'button', class: 'secondary', 'data-line-cancel': l.id }, 'Cancel line');
      let sicher = false;
      b.onclick = async () => {
        if (!sicher) { sicher = true; b.textContent = 'Really cancel?'; return; }
        b.disabled = true;
        await rpWerkstatt('repairs.cancel_line', 'line-cancel:' + l.id,
          () => MobileRepair.cancelLineBody(RP.repair, l.id, null), 'The line was taken back.');
        b.disabled = false;
      };
      zeile.appendChild(b);
    }
    box.appendChild(zeile);
  }

  /**
   * Der Fachverlauf der Goldeinsaetze — NUR lesen. Er kommt fertig vom Primary (`repairs.get`);
   * gebucht wird weiterhin ueber „Record gold". Eine zweite Goldlogik gibt es hier nicht.
   */
  function rpRenderGoldHistory(rep) {
    const eintraege = (rep && rep.goldUsage) || [];
    $('rpGoldHistoryCard').classList.toggle('hidden', eintraege.length === 0);
    $('rpGoldHistoryCount').textContent = String(eintraege.length);
    const box = $('rpGoldHistory');
    box.innerHTML = '';
    eintraege.forEach((h) => {
      const wer = h.source === 'workshop'
        ? 'Workshop' + (h.supplierName ? ' · ' + h.supplierName : '')
        : 'Customer';
      const zeile = el('div', { class: 'row' });
      zeile.appendChild(el('div', { class: 'hint' },
        wer + ' · ' + (h.karat || '') + ' · ' + MobileRepair.goldUsageLine(h)));
      box.appendChild(zeile);
    });
  }

  // ── Werkstatt ────────────────────────────────────────────────────────────────────────────────
  //
  // Vier vorhandene Fernbefehle, ein Muster: Rumpf bauen (fehlt etwas, sagt es die Maske), unter
  // der Kennung DIESES Vorhabens senden, danach den Stand neu lesen. Gebucht wird am Primary.
  const RP_GRUND = {
    COST_REQUIRED: 'Please enter the cost — a workshop line needs a cost above zero (own work may be 0).',
    WORK_TYPE_INVALID: 'Please choose a work type.',
    MATERIAL_KIND_REQUIRED: 'Please choose a material kind.',
    CARAT_REQUIRED: 'Please enter the carat per piece (diamond and stone are priced by carat).',
    WEIGHT_REQUIRED: 'Please enter the weight in grams.',
    QUANTITY_INVALID: 'A quantity, if you give one, is greater than zero.',
    DESCRIPTION_REQUIRED: 'Please describe the material.',
    SUPPLIER_REQUIRED: 'Please choose a supplier (or the own workshop).',
    SOURCE_REQUIRED: 'Please choose where the gold came from.',
    KARAT_REQUIRED: 'Please enter the karat.',
    RECEIVED_REQUIRED: 'Please enter the received grams.',
    LEFTOVER_REQUIRED: 'Please say what happens to the leftover.',
    SETTLEMENT_INVALID: 'Please choose how the workshop gold is settled.',
    TAX_SCHEME_INVALID: 'Please choose a tax scheme.',
    INVOICE_DATE_INVALID: 'The invoice date is not a valid date.',
    LINE_REQUIRED: 'This line has no id.',
  };
  async function rpWerkstatt(op, zweck, bau, erfolgstext) {
    if (RP.busy || !RP.repair) return false;
    rpSay('rpWorkMsg', '', true);
    const res = bau();
    if (!res.ok) { rpSay('rpWorkMsg', RP_GRUND[res.code] || res.code, false); return false; }
    RP.busy = true;
    try {
      // Dieselbe Kennung, solange dasselbe Vorhaben offen ist — eine Wiederholung nach einer
      // verlorenen Antwort bucht deshalb nicht ein zweites Mal.
      RP.werkKeys = RP.werkKeys || {};
      if (!RP.werkKeys[zweck]) RP.werkKeys[zweck] = uuid();
      const key = zweck + ':' + RP.repair.id + ':' + RP.werkKeys[zweck];
      const r = await rpClient.mutate(key, op, res.body);
      if (r.kind === 'ok') {
        delete RP.werkKeys[zweck];
        const id = RP.repair.id;
        await rpOpen(id, { keepMsgs: true, keepForm: true });
        rpSay('rpWorkMsg', erfolgstext, true);
        return true;
      }
      rpSay('rpWorkMsg', r.code === 'RECORD_CHANGED'
        ? 'Someone changed this repair in the meantime. Nothing was booked — open it again.'
        : rpMessageFor(r, 'Not booked'), false);
      return false;
    } finally {
      RP.busy = false;
      await rpRenderOpen();
    }
  }

  /** Eine Auswahl fuellen. `leer` ist der Eintrag „nichts gewaehlt", falls es ihn geben darf. */
  function rpFuelle(id, werte, leer) {
    const sel = $(id);
    if (!sel) return;
    sel.innerHTML = '';
    if (leer !== undefined) sel.appendChild(el('option', { value: '' }, leer));
    werte.forEach((w) => sel.appendChild(el('option', { value: w.wert }, w.text)));
  }
  const RP_WORT = (w) => String(w).replace(/_/g, ' ');

  /**
   * Die Lieferanten des Hauses — einmal je geoeffneter Reparatur, ueber den vorhandenen Leseweg.
   *
   * REPAIR-WORKSHOP-FILTER — dieselbe Regel wie am Rechner: Arbeitszeile und Gold vom Workshop bieten NUR aktive, als
   * Werkstatt markierte Lieferanten (der Primary filtert: `workshop: true`), Material bietet ALLE aktiven (Ersatzteile
   * kommen oft vom normalen Haendler). Gespeicherte Zeilen zeigen ihren Lieferanten weiter (`supplierName` vom Primary).
   */
  async function rpLadeLieferanten() {
    const eigene = [{ wert: MobileRepair.INHOUSE, text: 'Own workshop (in-house)' }];
    const alsWahl = (s) => ({ wert: s.id, text: s.name || s.company || s.id });
    const [alle, werk] = await Promise.all([
      rpClient.read('suppliers.list', { limit: 500 }),
      rpClient.read('suppliers.list', { limit: 500, workshop: true }),
    ]);
    const material = alle.ok ? ((alle.value && alle.value.items) || []).filter((s) => s.active !== false).map(alsWahl) : [];
    const werkstaetten = werk.ok ? ((werk.value && werk.value.items) || []).map(alsWahl) : [];
    rpFuelle('rpLineSupplier', eigene.concat(werkstaetten), undefined);
    rpFuelle('rpMatSupplier', eigene.concat(material), undefined);
    rpFuelle('rpGoldSupplier', werkstaetten, 'Workshop…');
    // Noch keine Werkstatt markiert: die Maske sagt es, statt eine leere Auswahl zu zeigen.
    RP.keineWerkstatt = werk.ok && werkstaetten.length === 0;
    const hinweis = 'No workshops marked yet — mark them on the computer under Suppliers → Edit → “Is Workshop”.';
    for (const id of ['rpLineSupplierHint', 'rpGoldSupplierHint']) {
      $(id).textContent = RP.keineWerkstatt ? hinweis : '';
    }
    $('rpLineSupplierHint').classList.toggle('hidden', !RP.keineWerkstatt);
    rpGoldFelder();
  }

  function rpWerkstattVorbereiten() {
    rpFuelle('rpLineType', MobileRepair.WORK_TYPES.map((w) => ({ wert: w, text: RP_WORT(w) })), undefined);
    // NUR die Arten, die eine Reparatur annimmt (`labor` weist der Primary dort immer ab).
    rpFuelle('rpMatKind', MobileRepair.REPAIR_MATERIAL_KINDS.map((w) => ({ wert: w, text: RP_WORT(w) })), undefined);
    rpFuelle('rpGoldSource', MobileRepair.GOLD_SOURCES.map((w) => ({ wert: w, text: w === 'workshop' ? 'From the workshop' : 'From the customer' })), undefined);
    rpFuelle('rpGoldLeftover', MobileRepair.GOLD_LEFTOVER.map((w) => ({ wert: w, text: RP_WORT(w) })), 'Leftover…');
    rpFuelle('rpGoldSettlement', MobileRepair.GOLD_SETTLEMENT.map((w) => ({ wert: w, text: RP_WORT(w) })), 'Settlement…');
    rpFuelle('rpTaxScheme', MobileRepair.TAX_SCHEMES.map((w) => ({ wert: w, text: w === 'ZERO' ? 'Zero-rated' : 'VAT 10%' })), 'As stored…');
    rpGoldFelder();
    rpMatFelder();
  }
  /** Werkstattgold und Kundengold brauchen VERSCHIEDENE Felder — die anderen werden ausgeblendet. */
  function rpGoldFelder() {
    const werkstatt = $('rpGoldSource').value === 'workshop';
    $('rpGoldSupplier').classList.toggle('hidden', !werkstatt);
    $('rpGoldSupplierHint').classList.toggle('hidden', !werkstatt || !RP.keineWerkstatt);
    $('rpGoldSettlement').classList.toggle('hidden', !werkstatt);
    $('rpGoldUsed').classList.toggle('hidden', werkstatt);
    $('rpGoldLeftover').classList.toggle('hidden', werkstatt);
  }
  $('rpGoldSource').onchange = rpGoldFelder;
  /**
   * Material: die Felder haengen an der Art. Ein Karat je Stueck gehoert zu Diamant und Stein,
   * Gewicht und Karat zum Goldstueck — der Primary weist die jeweils andere Angabe ab
   * (`MATERIAL_FIELD_NOT_APPLICABLE`). Sichtbar ist deshalb nur, was die Art wirklich braucht.
   */
  function rpMatFelder() {
    const art = $('rpMatKind').value;
    const stein = art === 'diamond' || art === 'stone';
    $('rpMatCarat').classList.toggle('hidden', !stein);
    $('rpMatWeight').classList.toggle('hidden', stein);
    $('rpMatKarat').classList.toggle('hidden', stein);
  }
  $('rpMatKind').onchange = rpMatFelder;

  $('rpLineAddBtn').onclick = async () => {
    const gut = await rpWerkstatt('repairs.add_line', 'line-add', () => MobileRepair.lineBody(RP.repair, {
      costAmount: $('rpLineCost').value, workType: $('rpLineType').value,
      supplierId: $('rpLineSupplier').value, description: $('rpLineText').value,
    }), 'The work line was added.');
    if (gut) { $('rpLineCost').value = ''; $('rpLineText').value = ''; }
  };
  $('rpMatAddBtn').onclick = async () => {
    const gut = await rpWerkstatt('repairs.add_material', 'material-add', () => MobileRepair.materialBody(RP.repair, {
      materialKind: $('rpMatKind').value, description: $('rpMatText').value,
      supplierId: $('rpMatSupplier').value, totalCost: $('rpMatCost').value,
      quantity: $('rpMatQty').value, caratPerPiece: $('rpMatCarat').value,
      weightGrams: $('rpMatWeight').value, karat: $('rpMatKarat').value,
    }), 'The material was added.');
    if (gut) {
      $('rpMatText').value = ''; $('rpMatCost').value = ''; $('rpMatQty').value = '';
      $('rpMatCarat').value = ''; $('rpMatWeight').value = ''; $('rpMatKarat').value = '';
    }
  };
  $('rpGoldAddBtn').onclick = async () => {
    const gut = await rpWerkstatt('repairs.record_gold_usage', 'gold-add', () => MobileRepair.goldBody(RP.repair, {
      source: $('rpGoldSource').value, supplierId: $('rpGoldSupplier').value, karat: $('rpGoldKarat').value,
      receivedGrams: $('rpGoldReceived').value, usedGrams: $('rpGoldUsed').value,
      leftover: $('rpGoldLeftover').value, settlementType: $('rpGoldSettlement').value,
    }), 'The gold was recorded.');
    if (gut) { $('rpGoldKarat').value = ''; $('rpGoldReceived').value = ''; $('rpGoldUsed').value = ''; }
  };
  $('rpInvoiceBtn').onclick = async () => {
    await rpWerkstatt('repairs.create_invoice', 'invoice',
      () => MobileRepair.invoiceBody(RP.repair, $('rpTaxScheme').value, $('rpInvoiceDate').value),
      'The invoice was created.');
  };

  function rpRenderStatus(rep) {
    // REPAIR-PICKUP-DATE — das Rechnungsdatum gilt nur für DIESE Reparatur: beim Öffnen leer (= Abholtag bzw. heute).
    const rd = $('rpInvoiceDate');
    if (rd) { rd.max = MobileBusinessDate.latestBusinessDate(); rd.value = ''; }
    const targets = rep.allowedStatusTargets || [];
    $('rpStatusCard').classList.remove('hidden');
    $('rpStatusNow').textContent = rep.status || '';
    const row = $('rpStatusRow');
    row.innerHTML = '';
    if (!targets.length) { row.appendChild(el('div', { class: 'hint' }, 'No next step from here on a phone.')); return; }
    // REPAIR-REOPEN — von „Returned" geht es zurück (die Stufen nennt der Primary); sonst vorwärts.
    const reopen = rep.status === 'returned';
    // REPAIR-PICKUP-DATE — „Picked Up" mit dem TATSÄCHLICHEN Abholtag (Standard heute; verbindlich prüft der Primary).
    let abholtag = null;
    if (!reopen && targets.indexOf('picked_up') >= 0) {
      abholtag = el('input', { type: 'date', id: 'rpPickupDate' });
      abholtag.max = MobileBusinessDate.latestBusinessDate();
      abholtag.value = MobileBusinessDate.todayIso();
      if (rep.receivedAt) abholtag.min = String(rep.receivedAt).slice(0, 10);
      row.appendChild(el('div', { class: 'hint' }, 'Pickup date — the day the client actually collected the item:'));
      row.appendChild(abholtag);
    }
    if (reopen) row.appendChild(el('div', { class: 'hint' }, 'Returned by mistake? Reopen it — photos, costs, lines and history stay; invoices and payments are not changed.'));
    targets.forEach((t) => {
      const b = el('button', { type: 'button', class: 'secondary' }, (reopen ? 'Reopen as ' : 'Mark as ') + t);
      b.onclick = async () => {
        if (RP.busy) return;
        const body = { repairId: rep.id, status: t, expectedRevision: rep.revision };
        if (t === 'picked_up' && abholtag) {
          const d = MobileBusinessDate.pickDate(abholtag.value, 'Pickup date');
          if (!d.ok) { rpSay('rpError', d.message); return; }
          body.pickedUpDate = d.date;
        }
        // „Returned" erst beim zweiten Antippen (die Seite kennt keine Rückfrage-Dialoge; rückgängig geht über Reopen).
        if (t === 'returned' && b.dataset.armed !== '1') {
          b.dataset.armed = '1'; b.textContent = 'Tap again: return without repair';
          return;
        }
        RP.busy = true; b.disabled = true;
        // Der Abholtag gehört zum Auftrag: ein anderer Tag ist ein anderer Auftrag (eigene Kennung).
        const key = 'status:' + rep.id + ':' + rep.revision + ':' + t + (body.pickedUpDate ? ':' + body.pickedUpDate : '');
        const r = await rpClient.mutate(key, 'repairs.update_status', body);
        RP.busy = false; b.disabled = false;
        if (r.kind === 'ok') { await rpOpen(rep.id, { keepMsgs: true, keepForm: true }); rpSay('rpSuccess', 'Status is now ' + t + '.'); }
        else rpSay('rpError', rpMessageFor(r, 'The status was not changed'));
        await rpRenderOpen();
      };
      row.appendChild(b);
    });
  }

  // ── Neu erfassen ─────────────────────────────────────────────────────────────────────────────
  function rpNewIntake() {
    rpClearMsgs();
    RP.mode = 'create';
    RP.repair = null;
    RP.slots = [];
    RP.draftKey = uuid();
    rpSetCustomer(null, '');
    rpFillForm({});
    rpReceivedDate('', true);
    $('rpHeadline').textContent = 'New Repair Intake';
    $('rpSubline').textContent = 'Customer item handed in for repair';
    $('rpCustomerCard').classList.remove('hidden');
    $('rpCustomerResults').innerHTML = '';
    $('rpDiagnosisRow').classList.add('hidden');
    $('rpLinesCard').classList.add('hidden');
    $('rpGoldHistoryCard').classList.add('hidden');
    $('rpStatusCard').classList.add('hidden');
    $('rpWorkCard').classList.add('hidden');
    $('rpSaveBtn').textContent = 'Save Repair';
    rpRenderPhotos();
    screen('formRepair');
  }

  // ── Fotos in die Ablage des Primary ──────────────────────────────────────────────────────────
  //
  // Nur NEUE Fotos werden hochgeladen; gespeicherte bleiben `{keep:i}` und werden nie neu gerechnet.
  // Die Kennung ist der Hash der Bytes: dasselbe Foto zweimal hochgeladen ergibt dieselbe Kennung,
  // also entsteht bei einer Wiederholung kein zweites Bild.
  async function rpStageSlots() {
    for (const slot of RP.slots) {
      // Ein Foto aus der Zeit vor dem Medienkern hat noch keine Kennung: es wird beim ersten
      // Speichern MIT hochgeladen und damit übernommen — sonst ginge es verloren, sobald die
      // Reparatur eine Galerie hat.
      if (slot.stagingId || slot.keep) continue;
      const r = await rpClient.stagePhoto(slot.dataUrl || slot.src);
      if (!r.ok) return { ok: false, code: r.code };
      slot.stagingId = r.stagingId;
    }
    return { ok: true };
  }

  // ── Speichern ────────────────────────────────────────────────────────────────────────────────
  $('rpSaveBtn').onclick = async () => {
    if (RP.busy) return;
    rpClearMsgs();
    const form = rpFormValues();
    if (RP.attrFehler) { rpSay('rpError', RP.attrFehler + ': please enter a valid number.'); return; }
    if (!MobileRepair.textOrNull(form.issueDescription)) { rpSay('rpError', 'Please describe the issue.'); return; }
    if (RP.mode === 'create' && !RP.customer) { rpSay('rpError', 'Please choose or create a customer.'); return; }
    // BUSINESS-DATE — dieselbe Regel wie am Primary; ein leeres Feld heisst heute, und der Tag steht im Auftrag.
    const annahme = RP.mode === 'create' ? MobileBusinessDate.pickDate($('rpReceivedDate').value, 'Received date') : null;
    if (annahme && !annahme.ok) { rpSay('rpError', annahme.message + '.'); return; }
    RP.busy = true;
    $('rpSaveBtn').disabled = true;
    $('rpSaveBtn').textContent = 'Saving…';
    try {
      const staged = await rpStageSlots();
      if (!staged.ok) { rpSay('rpError', 'A photo could not be uploaded (' + staged.code + ') — nothing was saved.'); return; }
      let r;
      if (RP.mode === 'create') {
        const body = MobileRepair.createBody(
          Object.assign({}, form, { customerId: RP.customer.id, receivedAt: annahme.date }),
          RP.slots.map((s) => s.stagingId).filter(Boolean),
        );
        r = await rpClient.mutate('create:' + RP.draftKey, 'repairs.create', body);
        if (r.kind === 'ok') {
          if (r.value && r.value.repairId) await rpOpen(r.value.repairId, { keepMsgs: true });
          rpSay('rpSuccess', 'Saved as ' + ((r.value && r.value.repairNumber) || 'a new repair') + '.');
        }
      } else {
        const plan = MobileRepair.photoPlan(RP.slots);
        const body = MobileRepair.editBody(RP.repair, form, plan);
        if (!MobileRepair.editHasChanges(body)) { rpSay('rpError', 'Nothing changed.'); return; }
        const id = RP.repair.id;
        r = await rpClient.mutate('edit:' + id + ':' + RP.repair.revision, 'repairs.update', body);
        if (r.kind === 'ok') { await rpOpen(id, { keepMsgs: true }); rpSay('rpSuccess', 'Changes saved.'); }
      }
      if (r && r.kind !== 'ok') {
        rpSay('rpError', r.code === 'RECORD_CHANGED'
          ? 'Someone changed this repair in the meantime. Nothing was overwritten — open it again to see the current state.'
          : rpMessageFor(r, 'The repair was not saved'));
      }
    } catch (err) {
      // Ein Fehler beim ANZEIGEN darf nicht aussehen wie ein Fehler beim SPEICHERN — und er darf vor
      // allem nicht stumm bleiben: sonst steht der Benutzer vor einer Maske, die nichts sagt.
      try { console.error('[repair] save/refresh failed: ' + ((err && err.stack) || String(err))); } catch (e) { /* egal */ }
      rpSay('rpError', 'Saved, but this screen could not be refreshed: ' + ((err && err.message) || String(err)));
    } finally {
      RP.busy = false;
      $('rpSaveBtn').disabled = false;
      $('rpSaveBtn').textContent = RP.mode === 'create' ? 'Save Repair' : 'Save Changes';
      await rpRenderOpen();
    }
  };

  // ── AI ───────────────────────────────────────────────────────────────────────────────────────
  //
  // Sie liest das erste Foto und fuellt NUR leere beschreibende Felder. Sie speichert nichts, und
  // sie kann nichts vorschlagen, was es nicht gibt: der Primary filtert die Antwort auf genau die
  // sechs erlaubten Repair-Felder.
  $('rpAiBtn').onclick = async () => {
    if (RP.busy || !RP.slots.length) { rpSay('rpAiMsg', 'Take a photo first.', false); return; }
    const first = RP.slots[0];
    // MEDIA-REPAIR — die KI bekommt die Bytes nur voruebergehend, fuer diesen einen Aufruf. Ein
    // gespeichertes Foto wird dafuer angemeldet geholt und NIE wieder als Daten-URL abgelegt.
    const image = first.dataUrl || (first.key ? await rpBytesAlsDatenUrl(first.key) : first.src);
    if (!image) { rpSay('rpAiMsg', 'The photo could not be read.', false); return; }
    RP.busy = true;
    $('rpAiBtn').textContent = 'Identifying…';
    rpSay('rpAiMsg', 'Reading the photo…', true);
    try {
      const res = await fetch('/api/ai/identify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (localStorage.getItem(TOKEN_KEY) || '') },
        body: JSON.stringify({
          kind: 'repair',
          category_id: 'repair',
          image: image,
          // HOTFIX F3 — dazu die erlaubten Kategorienamen: die AI nennt genau einen oder keinen (`itemCategory`).
          hints: [[$('rpBrand').value, $('rpModel').value].filter(Boolean).join(' ').trim(), MobileRepair.categoryHint(rpKategorieListe())]
            .filter(Boolean).join('\n') || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) {
        rpSay('rpAiMsg', data.error ? String(data.error) : ('Identify failed (' + res.status + ').'), false);
      } else {
        const form = rpFormValues();
        const filled = MobileRepair.applyAiSuggestions(form, data.result || {}, rpKategorieListe());
        rpFillForm(form);
        rpSay('rpAiMsg', filled
          ? ('Filled ' + filled + ' empty field' + (filled === 1 ? '' : 's') + ' — please check before saving.')
          : 'Nothing new recognised — your entries are unchanged.', filled > 0);
      }
    } catch (e) {
      rpSay('rpAiMsg', 'Identify unavailable — you can still fill the form in by hand.', false);
    } finally {
      RP.busy = false;
      $('rpAiBtn').textContent = '✨  AI Identify';
    }
  };

  // ── Einstiege ────────────────────────────────────────────────────────────────────────────────
  rpWerkstattVorbereiten();
  $('rpNewBtn').onclick = rpNewIntake;
  $('rpSearchBtn').onclick = () => rpLoadList($('rpSearch').value);
  $('rpSearch').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); rpLoadList($('rpSearch').value); } };
  document.querySelectorAll('[data-back-repair]').forEach((btn) => {
    btn.onclick = () => { screen('repairHome'); rpRenderOpen(); rpLoadList($('rpSearch').value); };
  });
  async function rpHomeOpen() {
    screen('repairHome');
    rpClearMsgs();
    await rpRenderOpen();
    await rpLoadList($('rpSearch').value);
  }
