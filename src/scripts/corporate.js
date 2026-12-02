/**
 * DwarfVault — Corporate spreadsheet view (visual layer)
 *
 * Lee y escribe en el MISMO IndexedDB que la versión dwarven (store
 * `databases`, schema `{ name, parentDatabase?, data: [{text,url,favicon}] }`).
 * Esto significa que el backend (service worker, esquema, menú contextual)
 * no se toca. Después de cada mutación enviamos el mensaje
 * `{action:'updateContextMenu'}` que background.js ya maneja, para
 * mantener el menú contextual sincronizado.
 *
 * UX:
 *  - Top toolbar: dropdown de vault padre + CRUD + search + CSV import/export
 *  - Grid central: # | Icon | Text | URL llenan el ancho; Note | Type quedan
 *    a la derecha y se ven con el scroll horizontal. Type se deduce del texto
 *    (DwarfEntryType); clic copia, doble-click abre REFORGE ENTRY
 *  - Bottom tabs: si el padre tiene hijos, se navega entre ellos. Si el padre
 *    tiene entradas propias, aparece su propia tab con el badge PARENT.
 *    Si solo existe el padre sin hijos, no se muestran tabs.
 */
(function () {
    'use strict';

    // ── State ───────────────────────────────────────────────────
    let allDbs        = [];
    let currentParent = '';
    let currentSheet  = '';

    // ── DOM refs ────────────────────────────────────────────────
    const vaultSelect = document.getElementById('vaultSelect');
    const gridBody    = document.getElementById('sheetGridBody');
    const sheetEmpty  = document.getElementById('sheetEmpty');
    const sheetTabs   = document.getElementById('sheetTabs');
    const searchInput = document.getElementById('searchInput');
    const typeFilter  = document.getElementById('typeFilter');
    const importInput = document.getElementById('importInput');
    const importFullInput = document.getElementById('importFullInput');
    const toastEl     = document.getElementById('sheetToast');

    // ── IndexedDB helpers (Promise wrappers sobre db.js) ────────
    function getDb() {
        return new Promise((resolve, reject) => {
            try { openDatabase(resolve); } catch (e) { reject(e); }
        });
    }

    async function loadAll() {
        const db = await getDb();
        return new Promise((resolve, reject) => {
            const tx  = db.transaction('databases', 'readonly');
            const req = tx.objectStore('databases').getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror   = () => reject(req.error);
        });
    }

    async function putRecord(record) {
        const db = await getDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('databases', 'readwrite');
            tx.objectStore('databases').put(record);
            tx.oncomplete = () => resolve();
            tx.onerror    = () => reject(tx.error);
        });
    }

    async function deleteRecord(name) {
        const db = await getDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('databases', 'readwrite');
            tx.objectStore('databases').delete(name);
            tx.oncomplete = () => resolve();
            tx.onerror    = () => reject(tx.error);
        });
    }

    /** Reutiliza el handler existente del background; no toca background.js. */
    function notifyBackground() {
        try { chrome.runtime.sendMessage({ action: 'updateContextMenu' }); }
        catch (_e) { /* contexto no-extensión (dev directo) */ }
    }

    // ── Domain queries ──────────────────────────────────────────
    function parents()              { return allDbs.filter(d => !d.parentDatabase); }
    function children(parentName)   { return allDbs.filter(d => d.parentDatabase === parentName); }
    function getRecord(name)        { return allDbs.find(d => d.name === name); }
    function parentHasData(name) {
        const r = getRecord(name);
        return !!(r && Array.isArray(r.entries) && r.entries.length > 0);
    }

    // Nº mínimo de filas que renderiza la rejilla siempre — replica el feel
    // "siempre veo la cuadrícula" de Excel/Sheets. Si hay más entradas que esto,
    // la tabla simplemente crece. Si hay menos, rellenamos con filas vacías.
    const MIN_VISIBLE_ROWS = 18;

    // Filas abiertas a lo alto para leer el dato completo (indices de entrada).
    // Vive fuera del render porque `renderGrid` reconstruye el <tbody> entero:
    // sin esto, guardar una edicion colapsaria lo que el usuario tenia abierto.
    const expandedRows = new Set();
    let lastRenderedSheet = null;

    // ── Toast ───────────────────────────────────────────────────
    let toastTimer = null;
    function showToast(msg, isError) {
        toastEl.textContent = msg;
        toastEl.classList.toggle('toast-error', !!isError);
        toastEl.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2200);
    }

    // ── Copia al portapapeles ───────────────────────────────────
    // Gesto central de la app ("Copy Text" en dwarven). Copia el valor,
    // avisa con un toast y, si las notificaciones están activas, lanza
    // también una notificación nativa.
    async function copyToClipboard(text, label) {
        const value = (text == null ? '' : String(text));
        if (!value.trim()) { showToast('Nothing to copy', true); return; }
        try {
            await navigator.clipboard.writeText(value);
            showToast((label || 'Copied') + ' ✓');
            window.DwarfNotify?.send({
                type: 'basic',
                iconUrl: chrome.runtime.getURL('assets/images/Logo-Corporate.png'),
                title: 'DwarfVault',
                message: 'Copied to clipboard',
            });
        } catch (e) {
            console.error('[Corporate] Copy failed:', e);
            showToast('Copy failed', true);
        }
    }

    // Un clic copia, doble clic edita. Un timer corto evita que el doble
    // clic dispare también la copia.
    function attachCopyOrEdit(td, getValue, label, onEdit) {
        let clickTimer = null;
        td.classList.add('cell-copyable');
        td.addEventListener('click', () => {
            if (clickTimer) return;
            clickTimer = setTimeout(() => {
                clickTimer = null;
                copyToClipboard(getValue(), label);
            }, 220);
        });
        td.addEventListener('dblclick', () => {
            if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
            onEdit();
        });
    }

    // ── Abrir link en pestaña nueva ─────────────────────────────
    function openLink(rawUrl) {
        let url = (rawUrl || '').trim();
        if (!url) { showToast('No link to open', true); return; }
        // Normaliza dominios "pelados" (foo.com) a https:// para abrir bien.
        if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
        if (window.DwarfSecurity && !DwarfSecurity.isSafeUrl(url)) {
            showToast('Unsafe link blocked', true);
            return;
        }
        try {
            if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.create) {
                chrome.tabs.create({ url });
            } else {
                window.open(url, '_blank', 'noopener');
            }
        } catch (e) {
            console.error('[Corporate] Open link failed:', e);
            showToast('Could not open link', true);
        }
    }

    // Un clic abre el link; doble clic edita. Mismo timer anti-doble-clic.
    function attachOpenOrEdit(td, getUrl, onEdit) {
        let clickTimer = null;
        td.addEventListener('click', () => {
            if (clickTimer) return;
            clickTimer = setTimeout(() => {
                clickTimer = null;
                openLink(getUrl());
            }, 220);
        });
        td.addEventListener('dblclick', () => {
            if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
            onEdit();
        });
    }

    // ── Render: vault dropdown ──────────────────────────────────
    function renderVaultDropdown() {
        const list = parents();
        vaultSelect.innerHTML = '';

        if (list.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = 'No vaults yet — create one →';
            vaultSelect.appendChild(opt);
            vaultSelect.disabled = true;
            return;
        }
        vaultSelect.disabled = false;

        list.forEach(p => {
            const opt = document.createElement('option');
            opt.value = p.name;
            opt.textContent = p.name;
            vaultSelect.appendChild(opt);
        });
        if (currentParent) vaultSelect.value = currentParent;
    }

    // ── Render: bottom tabs ─────────────────────────────────────
    function renderTabs() {
        sheetTabs.innerHTML = '';
        if (!currentParent) { sheetTabs.hidden = true; return; }

        const kids = children(currentParent);

        sheetTabs.hidden = false;

        // El tab del parent se muestra SIEMPRE: aunque no tenga entradas y ya
        // existan child sheets, debe seguir accesible para poder añadirle datos.
        sheetTabs.appendChild(buildTab(currentParent, true));
        kids.forEach(c => sheetTabs.appendChild(buildTab(c.name, false)));

        // "+" para crear nueva child sheet rápidamente.
        const addBtn = document.createElement('button');
        addBtn.type        = 'button';
        addBtn.className   = 'sheet-tab-add';
        addBtn.textContent = '+';
        addBtn.title       = 'New child sheet';
        addBtn.addEventListener('click', onCreateChild);
        sheetTabs.appendChild(addBtn);
    }

    function buildTab(name, isParent) {
        const btn = document.createElement('button');
        btn.type      = 'button';
        btn.className = 'sheet-tab' + (isParent ? ' parent-tab' : '') + (name === currentSheet ? ' active' : '');
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', String(name === currentSheet));
        btn.title = name;

        const label = document.createElement('span');
        label.className   = 'tab-label';
        label.textContent = name;
        btn.appendChild(label);

        if (isParent) {
            const badge = document.createElement('span');
            badge.className   = 'tab-badge';
            badge.textContent = 'PARENT';
            btn.appendChild(badge);
        }

        btn.addEventListener('click', () => {
            if (currentSheet === name) return;
            currentSheet = name;
            renderTabs();
            renderGrid();
            updateToolbarState();
        });
        return btn;
    }

    // ── Render: grid ────────────────────────────────────────────
    // Política: la rejilla SIEMPRE se ve. Si no hay sheet seleccionada,
    // mostramos solo filas vacías. Si hay sheet, mostramos sus entradas y
    // rellenamos hasta MIN_VISIBLE_ROWS con filas placeholder.
    function renderGrid() {
        // Cambiar de hoja invalida los indices abiertos: son de otra tabla.
        if (lastRenderedSheet !== currentSheet) {
            expandedRows.clear();
            lastRenderedSheet = currentSheet;
        }

        gridBody.innerHTML = '';

        const sheet   = currentSheet ? getRecord(currentSheet) : null;
        const entries = (sheet && Array.isArray(sheet.entries)) ? sheet.entries : [];

        // Solo mostramos el hint flotante cuando no hay ningún vault todavía.
        sheetEmpty.hidden = parents().length > 0;

        // Un solo insert al DOM: un reflow en vez de uno por fila.
        const frag = document.createDocumentFragment();
        entries.forEach((entry, idx) => frag.appendChild(buildRow(entry, idx)));

        const padTo = Math.max(MIN_VISIBLE_ROWS, entries.length);
        for (let i = entries.length; i < padTo; i++) {
            frag.appendChild(buildEmptyRow(i));
        }
        gridBody.appendChild(frag);

        markExpandableCells();
        applySearchFilter();
    }

    function buildRow(entry, idx) {
        const tr   = document.createElement('tr');
        const type = DwarfEntryType.detect(entry.text);
        tr.dataset.idx  = String(idx);
        tr.dataset.type = type.key;

        // # — no editable
        const tdIdx = document.createElement('td');
        tdIdx.className   = 'cell-index';
        tdIdx.textContent = String(idx + 1);
        tr.appendChild(tdIdx);

        // Favicon — columna propia, no editable (metadato derivado de la URL).
        const tdFav = document.createElement('td');
        tdFav.className = 'cell-favicon';
        renderFaviconCell(tdFav, entry);
        tr.appendChild(tdFav);

        // Text — doble-click abre el modal REFORGE ENTRY enfocando textarea.
        const tdText = document.createElement('td');
        tdText.className     = 'cell-text';
        tdText.dataset.field = 'text';
        renderTextCell(tdText, entry);
        attachCopyOrEdit(tdText, () => entry.text || '', 'Text copied',
                         () => openEditModal(entry, idx, 'text'));
        tr.appendChild(tdText);

        // URL — doble-click abre el mismo modal, enfocando el input URL.
        const tdUrl = document.createElement('td');
        tdUrl.className     = 'cell-url';
        tdUrl.dataset.field = 'url';
        if (entry.url) {
            tdUrl.textContent = entry.url;
            tdUrl.title       = entry.url;
        } else {
            // Sin link: marcador on-theme (los links son "cadenas" en esta app).
            // Avisa que falta un link e invita a agregarlo.
            tdUrl.classList.add('cell-url-unchained');
            tdUrl.textContent = '⛓ Unchained';
            tdUrl.title       = 'No link — double-click to forge one';
        }
        // Clic abre el link en una pestaña nueva (error si no hay); doble
        // clic edita la entrada.
        tdUrl.classList.add('cell-openable');
        attachOpenOrEdit(tdUrl, () => entry.url || '',
                         () => openEditModal(entry, idx, 'url'));
        tr.appendChild(tdUrl);

        // Note — clic copia la nota, doble-click abre el modal en el campo Note.
        const tdNote = document.createElement('td');
        tdNote.className     = 'cell-note';
        tdNote.dataset.field = 'note';
        if (entry.note) {
            tdNote.textContent = entry.note;
            tdNote.title       = entry.note;
        } else {
            tdNote.classList.add('cell-note-empty');
            tdNote.textContent = '—';
            tdNote.title       = 'No note — double-click to add one';
        }
        attachCopyOrEdit(tdNote, () => entry.note || '', 'Note copied',
                         () => openEditModal(entry, idx, 'note'));
        tr.appendChild(tdNote);

        // Type — deducido del texto, no editable.
        const tdType = document.createElement('td');
        tdType.className = 'cell-type';
        const badge = document.createElement('span');
        badge.className   = `cell-type-badge cell-type-${type.key}`;
        badge.textContent = type.icon;
        badge.title       = type.label;
        tdType.appendChild(badge);
        tr.appendChild(tdType);

        return tr;
    }

    function buildEmptyRow(idx) {
        const tr = document.createElement('tr');
        tr.className = 'row-empty';

        const tdIdx = document.createElement('td');
        tdIdx.className   = 'cell-index';
        tdIdx.textContent = String(idx + 1);
        tr.appendChild(tdIdx);

        const tdFav = document.createElement('td');
        tdFav.className = 'cell-favicon cell-empty';
        tr.appendChild(tdFav);

        // Celda Text de una fila vacía: clickeable para escribir una entrada
        // nueva inline (texto o link, autodetectado al guardar). Solo si hay
        // una hoja activa donde guardar.
        const tdText = document.createElement('td');
        tdText.className = 'cell-text cell-empty';
        if (currentSheet) {
            tdText.classList.add('cell-addable');
            tdText.title = 'Click to add an entry';
            tdText.addEventListener('click', () => startInlineNewEntry(tdText));
        }
        tr.appendChild(tdText);

        // Celda URL de una fila vacía: clickeable para agregar un LINK.
        // A diferencia de la celda Text, aquí el valor DEBE ser una URL
        // válida — si no, se rechaza con error (no se crea la entrada).
        const tdUrl = document.createElement('td');
        tdUrl.className = 'cell-url cell-empty';
        if (currentSheet) {
            tdUrl.classList.add('cell-addable');
            tdUrl.title = 'Click to add a link';
            tdUrl.addEventListener('click', () => startInlineNewUrl(tdUrl));
        }
        tr.appendChild(tdUrl);

        const tdNote = document.createElement('td');
        tdNote.className = 'cell-note cell-empty';
        tr.appendChild(tdNote);

        const tdType = document.createElement('td');
        tdType.className = 'cell-type cell-empty';
        tr.appendChild(tdType);

        return tr;
    }

    // ── Inline new-entry (escribir directo en una fila vacía) ───
    // Detecta si el valor es un link o texto plano:
    //   · "http(s)://…"  o  "dominio.com[/…]"  → link (favicon de Google,
    //     y el texto mostrado = la propia URL, opción A).
    //   · cualquier otra cosa                  → texto plano, sin favicon.
    function toUrl(raw) {
        const s = (raw || '').trim();
        if (!s) return null;
        if (/^https?:\/\//i.test(s)) {
            return (window.DwarfSecurity && DwarfSecurity.isSafeUrl(s)) ? s : null;
        }
        // Dominio "pelado" sin espacios: foo.com, sub.foo.co/path
        if (!/\s/.test(s) && /^[\w-]+(\.[\w-]+)+(\/.*)?$/.test(s)) {
            const candidate = 'https://' + s;
            return (window.DwarfSecurity && DwarfSecurity.isSafeUrl(candidate)) ? candidate : null;
        }
        return null;
    }

    function faviconFor(url) {
        try {
            const host = new URL(url).hostname;
            return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`;
        } catch { return ''; }
    }

    // Reemplaza la celda vacía por un <input>; Enter/blur guarda, Esc cancela.
    function startInlineNewEntry(td) {
        if (!currentSheet) { showToast('Pick or create a sheet first', true); return; }
        if (td.querySelector('input')) return;

        const input = document.createElement('input');
        input.type        = 'text';
        input.className   = 'cell-editor';
        input.placeholder = 'Type text or paste a link…';
        td.classList.add('editing');
        td.textContent = '';
        td.appendChild(input);
        input.focus();

        let done = false;
        const finish = async (save) => {
            if (done) return;
            done = true;
            input.removeEventListener('blur', onBlur);
            const val = input.value.trim();
            if (!save || !val) { renderGrid(); return; }
            await addEntryFromInput(val);
        };
        const onBlur = () => finish(true);

        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter')       { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
        });
        input.addEventListener('blur', onBlur);
    }

    async function addEntryFromInput(val) {
        const url = toUrl(val);
        const entry = url
            ? { text: url, url, favicon: faviconFor(url), date: new Date().toISOString() }
            : { text: val, url: '', favicon: '',          date: new Date().toISOString() };
        await pushEntry(entry, url ? 'Link added' : 'Text added');
    }

    // Editor de la celda URL (fila vacía): SOLO acepta links válidos.
    // Enter con un valor que no es URL → error y sigue editando (no agrega).
    // Esc o salir del campo → descarta sin error.
    function startInlineNewUrl(td) {
        if (!currentSheet) { showToast('Pick or create a sheet first', true); return; }
        if (td.querySelector('input')) return;

        const input = document.createElement('input');
        input.type        = 'text';
        input.className   = 'cell-editor';
        input.placeholder = 'Paste a URL (https://…)';
        td.classList.add('editing');
        td.textContent = '';
        td.appendChild(input);
        input.focus();

        let done = false;
        const cleanup = () => input.removeEventListener('blur', abandon);
        const abandon = () => { if (done) return; done = true; cleanup(); renderGrid(); };
        const commit  = async () => {
            if (done) return;
            const val = input.value.trim();
            if (!val) { abandon(); return; }
            const url = toUrl(val);
            if (!url) {
                showToast('That doesn’t look like a valid URL', true);
                input.select();
                return;   // no marca done: el usuario sigue editando
            }
            done = true;
            cleanup();
            await pushEntry(
                { text: url, url, favicon: faviconFor(url), date: new Date().toISOString() },
                'Link added'
            );
        };

        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter')       { e.preventDefault(); commit(); }
            else if (e.key === 'Escape') { e.preventDefault(); abandon(); }
        });
        input.addEventListener('blur', abandon);
    }

    // Helper compartido: añade una entrada al final de la hoja activa y refresca.
    async function pushEntry(entry, okMsg) {
        const record = getRecord(currentSheet);
        if (!record) { showToast('Pick or create a sheet first', true); return; }
        try {
            record.entries = record.entries || [];
            record.entries.push(entry);
            await putRecord(record);
            notifyBackground();
            await refresh({ selectParent: currentParent, selectSheet: currentSheet });
            showToast(okMsg);
        } catch (e) {
            console.error('[Corporate] Inline add failed:', e);
            showToast('Could not add entry', true);
        }
    }

    function renderFaviconCell(td, entry) {
        td.innerHTML = '';
        const safeFav = (window.DwarfSecurity && DwarfSecurity.safeFaviconOrEmpty)
            ? DwarfSecurity.safeFaviconOrEmpty(entry.favicon)
            : '';
        if (!safeFav) return;

        const img = document.createElement('img');
        img.className = 'cell-favicon-img';
        img.src       = safeFav;
        img.alt       = '';
        img.title     = entry.url || '';
        img.addEventListener('error', () => img.remove());
        td.appendChild(img);
    }

    // La celda Text tiene DOS vistas que conviven en el DOM; el CSS decide
    // cual se ve segun `tr.row-expanded`:
    //   · .cell-text-line → solo la primera linea (celda nowrap + ellipsis,
    //     igual que siempre). Era lo UNICO que se renderizaba antes, y por eso
    //     un dato con saltos de linea parecia truncado sin remedio.
    //   · .cell-text-full → el texto COMPLETO con `white-space: pre-wrap`, que
    //     respeta saltos de linea, sangrias y espacios tal como se guardaron.
    // Tenerlas siempre montadas hace que expandir/colapsar sea solo una clase:
    // no repinta la fila ni pierde el estado de nada.
    function renderTextCell(td, entry) {
        td.innerHTML = '';
        const text = entry.text || '';

        const span = document.createElement('span');
        span.className   = 'cell-text-line';
        span.textContent = text.split('\n')[0];
        td.appendChild(span);

        const full = document.createElement('div');
        full.className   = 'cell-text-full';
        full.textContent = text;
        td.appendChild(full);

        // El title sigue siendo el texto completo: applySearchFilter busca
        // sobre `td.title`, asi que la busqueda ve TODAS las lineas.
        td.title = text;
    }

    // ── Expansion de filas ──────────────────────────────────────
    // Badge que avisa de que la celda esconde contenido y a la vez hace de
    // interruptor. Va posicionado absoluto contra el borde derecho de la celda
    // porque una primera linea larga, al ser nowrap + ellipsis, se comeria un
    // badge colocado en el flujo normal.
    function addExpandBadge(td, label) {
        const btn = document.createElement('button');
        btn.type          = 'button';
        btn.className     = 'cell-expand';
        btn.dataset.label = label;
        btn.textContent   = label;
        btn.title         = 'Show full text';
        btn.setAttribute('aria-expanded', 'false');

        // La celda ya usa click → copiar y dblclick → editar. El badge detiene
        // ambos para que expandir no copie ni abra el modal por accidente.
        const swallow = (e) => { e.stopPropagation(); e.preventDefault(); };
        btn.addEventListener('dblclick', swallow);
        btn.addEventListener('click', (e) => {
            swallow(e);
            toggleRowExpansion(td.closest('tr'));
        });

        td.classList.add('has-more');
        td.appendChild(btn);
        return btn;
    }

    function toggleRowExpansion(tr, force) {
        if (!tr) return;
        const idx = Number(tr.dataset.idx);
        const on  = (force == null) ? !tr.classList.contains('row-expanded') : force;

        tr.classList.toggle('row-expanded', on);
        if (on) expandedRows.add(idx); else expandedRows.delete(idx);

        const btn = tr.querySelector('.cell-expand');
        if (btn) {
            btn.setAttribute('aria-expanded', String(on));
            btn.title       = on ? 'Collapse' : 'Show full text';
            btn.textContent = on ? '▲' : btn.dataset.label;
        }
    }

    // Decide que filas pueden expandirse. Corre DESPUES de insertar las filas
    // porque el segundo motivo para expandir (una unica linea que no cabe a lo
    // ancho) solo se sabe midiendo la celda ya renderizada.
    function markExpandableCells() {
        // Fase 1 solo LEE (un reflow), fase 2 solo ESCRIBE. Intercalar
        // medir/escribir por fila forzaba un reflow por fila. Se mide ANTES
        // de anadir badges: el badge reserva padding y falsearia el recorte.
        const marks = [];
        gridBody.querySelectorAll('tr:not(.row-empty) > .cell-text').forEach((td) => {
            const lines = (td.title || '').split('\n').length;
            if (lines > 1 || td.scrollWidth > td.clientWidth + 1) marks.push([td, lines]);
        });

        for (const [td, lines] of marks) {
            addExpandBadge(td, lines > 1 ? `⏎ ${lines}` : '⋯');
            // Reaplica lo que el usuario tenia abierto antes del repintado.
            const tr = td.parentElement;
            if (expandedRows.has(Number(tr.dataset.idx))) toggleRowExpansion(tr, true);
        }
    }

    // Abre una fila concreta (la que llega del menu contextual). Si no tiene
    // badge no hay nada escondido que mostrar, asi que no se toca.
    function expandEntryRow(idx) {
        if (idx == null || Number.isNaN(idx)) return;
        const tr = gridBody.querySelector(`tr[data-idx="${idx}"]`);
        if (!tr || !tr.querySelector('.cell-expand')) return;
        toggleRowExpansion(tr, true);
    }

    // ── Edit modal (reciclado del REFORGE ENTRY dwarven) ────────
    // Abre un modal con textarea (preserva \n) + input de URL + nota. Save
    // escribe los campos a IndexedDB de una sola pasada y refresca
    // la rejilla. focusField controla a qué campo va el foco inicial.
    function openEditModal(entry, idx, focusField) {
        // Si hubiera uno abierto (race condition), lo cerramos primero.
        document.querySelector('.edit-modal-backdrop')?.remove();

        const backdrop = document.createElement('div');
        backdrop.className = 'edit-modal-backdrop';

        const modal = document.createElement('div');
        modal.className = 'edit-modal';

        const title = document.createElement('h3');
        title.className   = 'edit-modal-title';
        title.textContent = '✏️ REFORGE ENTRY';
        modal.appendChild(title);

        // 🗑 Delete sutil — papelera anclada arriba a la derecha del modal.
        // En reposo es discreta (gris tenue); al pasar el mouse se enciende en
        // rojo y despliega la etiqueta "Delete" (mismo barrido que el wordmark
        // del header). Separada de Save/Cancel para evitar clics accidentales.
        const deleteBtn = document.createElement('button');
        deleteBtn.type      = 'button';
        deleteBtn.className  = 'entry-delete';
        deleteBtn.title      = 'Delete entry';
        deleteBtn.setAttribute('aria-label', 'Delete entry');

        const delLabel = document.createElement('span');
        delLabel.className   = 'entry-delete-label';
        delLabel.textContent = 'Delete';

        const delIcon = document.createElement('span');
        delIcon.className   = 'entry-delete-icon';
        delIcon.textContent = '🗑';

        deleteBtn.appendChild(delLabel);
        deleteBtn.appendChild(delIcon);
        modal.appendChild(deleteBtn);

        // Textarea: white-space:pre-wrap garantiza que se vean los saltos
        // de línea exactamente como están guardados.
        const textLabel = document.createElement('label');
        textLabel.className   = 'edit-modal-label';
        textLabel.textContent = 'Text';
        modal.appendChild(textLabel);

        const textarea = document.createElement('textarea');
        textarea.className  = 'edit-modal-textarea';
        textarea.value      = entry.text || '';
        textarea.spellcheck = false;
        modal.appendChild(textarea);

        const urlLabel = document.createElement('label');
        urlLabel.className   = 'edit-modal-label';
        urlLabel.textContent = 'URL';
        modal.appendChild(urlLabel);

        const urlInput = document.createElement('input');
        urlInput.type      = 'url';
        urlInput.className = 'edit-modal-url';
        urlInput.value     = entry.url || '';
        modal.appendChild(urlInput);

        const noteLabel = document.createElement('label');
        noteLabel.className   = 'edit-modal-label';
        noteLabel.textContent = 'Note';
        modal.appendChild(noteLabel);

        const noteInput = document.createElement('textarea');
        noteInput.className   = 'edit-modal-textarea edit-modal-note';
        noteInput.value       = entry.note || '';
        noteInput.placeholder = 'Why did you save this?';
        noteInput.maxLength   = DwarfSecurity.MAX_NOTE_LENGTH;
        noteInput.spellcheck  = false;
        modal.appendChild(noteInput);

        const btnRow = document.createElement('div');
        btnRow.className = 'edit-modal-actions';

        const saveBtn       = document.createElement('button');
        saveBtn.textContent = '💾 Save';
        saveBtn.className   = 'save-btn';

        const cancelBtn       = document.createElement('button');
        cancelBtn.textContent = '✖ Cancel';
        cancelBtn.className   = 'cancel-btn';

        btnRow.appendChild(saveBtn);
        btnRow.appendChild(cancelBtn);
        modal.appendChild(btnRow);

        backdrop.appendChild(modal);
        document.body.appendChild(backdrop);

        // Foco al campo correspondiente a la celda clickeada.
        if (focusField === 'url') {
            urlInput.focus();
            urlInput.select();
        } else if (focusField === 'note') {
            noteInput.focus();
        } else {
            textarea.focus();
            // No select() para no perder el caret si el texto es largo.
        }

        const close = () => {
            backdrop.remove();
            document.removeEventListener('keydown', onKey);
        };

        // Esc cierra sin guardar; Ctrl/Cmd+Enter guarda.
        const onKey = (e) => {
            if (e.key === 'Escape') { e.preventDefault(); close(); }
            else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                saveBtn.click();
            }
        };
        document.addEventListener('keydown', onKey);

        // Click fuera del modal cierra sin guardar.
        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) close();
        });

        cancelBtn.addEventListener('click', close);

        saveBtn.addEventListener('click', async () => {
            const newText = textarea.value;
            const newUrl  = urlInput.value;
            const newNote = DwarfSecurity.sanitizeNote(noteInput.value);
            try {
                const record = getRecord(currentSheet);
                const stored = record.entries[idx];
                stored.text = newText;
                stored.url  = newUrl;
                if (newNote) stored.note = newNote;
                else         delete stored.note;
                await putRecord(record);
                notifyBackground();
                close();
                await refresh({ selectParent: currentParent, selectSheet: currentSheet });
                showToast('Saved');
            } catch (err) {
                console.error('[Corporate] Save (modal) failed:', err);
                showToast('Save failed', true);
            }
        });

        // Borrado de la entrada actual. Confirma, quita el elemento del array
        // de la hoja, persiste, sincroniza el menú contextual y refresca.
        deleteBtn.addEventListener('click', async () => {
            if (!confirm(`Delete entry #${idx + 1}? This cannot be undone.`)) return;
            try {
                const record = getRecord(currentSheet);
                if (record && Array.isArray(record.entries) && record.entries[idx]) {
                    record.entries.splice(idx, 1);
                    await putRecord(record);
                    notifyBackground();
                }
                close();
                await refresh({ selectParent: currentParent, selectSheet: currentSheet });
                showToast('Entry deleted');
            } catch (err) {
                console.error('[Corporate] Delete entry failed:', err);
                showToast('Delete failed', true);
            }
        });
    }

    // ── Emoji picker (reutiliza emojis.json de la vista dwarven) ─
    // Se carga una sola vez y se cachea. Si falla, el modal de nombre
    // simplemente no muestra rejilla (no rompe el flujo de crear/renombrar).
    let emojiCache = null;
    async function loadEmojis() {
        if (emojiCache) return emojiCache;
        try {
            const res  = await fetch(chrome.runtime.getURL('src/data/emojis.json'));
            const list = await res.json();
            // Dedup + quita vacíos (emojis.json trae repetidos y líneas en blanco).
            emojiCache = [...new Set(list.filter(e => e && e.trim()))];
        } catch (e) {
            console.error('[Corporate] Could not load emojis:', e);
            emojiCache = [];
        }
        return emojiCache;
    }

    // ── Name modal (crear parent / child / rename) ──────────────
    // Ventana al estilo del REFORGE ENTRY: input de nombre + rejilla de
    // emojis siempre visible. Al clickear un emoji se inserta en la
    // posición del cursor del input (permite varios y en cualquier lugar).
    //   onSubmit(name) → Promise. Si devuelve false la ventana NO se cierra
    //   (validación fallida; el caller ya mostró el toast).
    function openNameModal({ title, initialValue = '', confirmLabel = '💾 Save', onSubmit }) {
        document.querySelector('.edit-modal-backdrop')?.remove();

        const backdrop = document.createElement('div');
        backdrop.className = 'edit-modal-backdrop';

        const modal = document.createElement('div');
        modal.className = 'edit-modal';

        const titleEl = document.createElement('h3');
        titleEl.className   = 'edit-modal-title';
        titleEl.textContent = title;
        modal.appendChild(titleEl);

        const nameLabel = document.createElement('label');
        nameLabel.className   = 'edit-modal-label';
        nameLabel.textContent = 'Name';
        modal.appendChild(nameLabel);

        const nameInput = document.createElement('input');
        nameInput.type      = 'text';
        nameInput.className  = 'edit-modal-url';   // reutiliza el estilo del input URL
        nameInput.value      = initialValue;
        nameInput.spellcheck = false;
        modal.appendChild(nameInput);

        const emojiLabel = document.createElement('label');
        emojiLabel.className   = 'edit-modal-label';
        emojiLabel.textContent = 'Emoji';
        modal.appendChild(emojiLabel);

        const grid = document.createElement('div');
        grid.className = 'name-modal-emojis';
        modal.appendChild(grid);

        // Recuerda dónde estaba el cursor: el input pierde el foco al
        // clickear un emoji, así que guardamos la posición en cada cambio.
        let caret = nameInput.value.length;
        const trackCaret = () => { caret = nameInput.selectionStart ?? nameInput.value.length; };
        nameInput.addEventListener('keyup', trackCaret);
        nameInput.addEventListener('click', trackCaret);
        nameInput.addEventListener('select', trackCaret);

        loadEmojis().then(emojis => {
            emojis.forEach(emoji => {
                const span = document.createElement('button');
                span.type        = 'button';
                span.className   = 'name-modal-emoji';
                span.textContent = emoji;
                span.tabIndex    = -1;   // no rompe el tab-flow del input/botones
                // mousedown (no click) evita el blur previo → caret se conserva.
                span.addEventListener('mousedown', (e) => {
                    e.preventDefault();
                    const v = nameInput.value;
                    const pos = Math.min(caret, v.length);
                    nameInput.value = v.slice(0, pos) + emoji + v.slice(pos);
                    const next = pos + emoji.length;
                    nameInput.focus();
                    nameInput.setSelectionRange(next, next);
                    caret = next;
                });
                grid.appendChild(span);
            });
        });

        const btnRow = document.createElement('div');
        btnRow.className = 'edit-modal-actions';

        const saveBtn       = document.createElement('button');
        saveBtn.textContent = confirmLabel;
        saveBtn.className   = 'save-btn';

        const cancelBtn       = document.createElement('button');
        cancelBtn.textContent = '✖ Cancel';
        cancelBtn.className   = 'cancel-btn';

        btnRow.appendChild(saveBtn);
        btnRow.appendChild(cancelBtn);
        modal.appendChild(btnRow);

        backdrop.appendChild(modal);
        document.body.appendChild(backdrop);

        nameInput.focus();
        nameInput.setSelectionRange(nameInput.value.length, nameInput.value.length);

        const close = () => {
            backdrop.remove();
            document.removeEventListener('keydown', onKey);
        };

        const submit = async () => {
            const name = nameInput.value.trim();
            const result = await onSubmit(name);
            if (result !== false) close();
        };

        const onKey = (e) => {
            if (e.key === 'Escape') { e.preventDefault(); close(); }
            else if (e.key === 'Enter') { e.preventDefault(); submit(); }
        };
        document.addEventListener('keydown', onKey);

        backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
        cancelBtn.addEventListener('click', close);
        saveBtn.addEventListener('click', submit);
    }

    // ── Options dialog (Quick Access — context menu bindings) ───
    // Configuración GLOBAL (no por hoja): qué vault alimenta Favorites y
    // Links del menú contextual del navegador, y si ambos se sincronizan.
    // Se guarda en chrome.storage.local (mismas claves que la vista dwarven:
    // activeFavoritesDb / activeLinksDb / quickAccessLinked) y al guardar se
    // notifica a background.js con {action:'updateContextMenu'}.
    //
    // Cambios pendientes en memoria → se aplican TODOS al pulsar Save; Cancel
    // descarta sin tocar storage. Sync mirror funciona en vivo dentro del modal.

    // Llena un <select> con (None) + padres y sus hijos indentados.
    function fillVaultOptions(select, activeValue) {
        select.innerHTML = '';
        const none = document.createElement('option');
        none.value = '';
        none.textContent = '(None)';
        select.appendChild(none);

        const parents = allDbs.filter(d => !d.parentDatabase);
        parents.forEach(p => {
            const opt = document.createElement('option');
            opt.value = p.name;
            opt.textContent = p.name;
            select.appendChild(opt);
            allDbs.filter(c => c.parentDatabase === p.name).forEach(c => {
                const co = document.createElement('option');
                co.value = c.name;
                co.textContent = `  ↳ ${c.name}`;
                select.appendChild(co);
            });
        });
        select.value = activeValue || '';
    }

    function onContextMenu() {
        chrome.storage.local.get(
            ['activeFavoritesDb', 'activeLinksDb', 'quickAccessLinked'],
            (s) => openContextMenuModal(s.activeFavoritesDb, s.activeLinksDb, !!s.quickAccessLinked)
        );
    }

    function openContextMenuModal(favVal, linksVal, linked) {
        document.querySelector('.edit-modal-backdrop')?.remove();

        const backdrop = document.createElement('div');
        backdrop.className = 'edit-modal-backdrop';
        const modal = document.createElement('div');
        modal.className = 'edit-modal';

        const title = document.createElement('h3');
        title.className   = 'edit-modal-title';
        title.textContent = '🗂 Context Menu';
        modal.appendChild(title);

        const section = document.createElement('p');
        section.className   = 'options-section-title';
        section.textContent = 'Context menu';
        modal.appendChild(section);

        // ── ⭐ Favorites | 🔗 Links en dos columnas (mismo layout que el
        //    "QUICK ACCESS" de la vista vieja: selects lado a lado). ──
        const grid = document.createElement('div');
        grid.className = 'qa-grid';

        const favCol = document.createElement('div');
        favCol.className = 'qa-col';
        const favLabel = document.createElement('label');
        favLabel.className   = 'edit-modal-label';
        favLabel.textContent = '⭐ FAVORITES';
        const favSelect = document.createElement('select');
        favSelect.className = 'toolbar-select options-select';
        fillVaultOptions(favSelect, favVal);
        favCol.appendChild(favLabel);
        favCol.appendChild(favSelect);

        const linksCol = document.createElement('div');
        linksCol.className = 'qa-col';
        const linksLabel = document.createElement('label');
        linksLabel.className   = 'edit-modal-label';
        linksLabel.textContent = '🔗 LINKS';
        const linksSelect = document.createElement('select');
        linksSelect.className = 'toolbar-select options-select';
        fillVaultOptions(linksSelect, linksVal);
        linksCol.appendChild(linksLabel);
        linksCol.appendChild(linksSelect);

        grid.appendChild(favCol);
        grid.appendChild(linksCol);
        modal.appendChild(grid);

        // ── Botón Sync full-width debajo (estilo viejo: verde al enlazar). ──
        // Toggle pendiente: se aplica al pulsar Save junto con los selects.
        let linkedState = linked;
        const syncBtn = document.createElement('button');
        syncBtn.type     = 'button';
        syncBtn.className = 'dwarf-btn qa-sync';
        const paintSync = (on) => {
            syncBtn.classList.toggle('link-btn-active', on);
            syncBtn.textContent = on
                ? '⛓️ LINKED ✓ — Favorites & Links in sync'
                : '⛓️ LINK — Sync Favorites & Links';
        };
        paintSync(linkedState);
        modal.appendChild(syncBtn);

        // Mirror en vivo dentro del modal (igual que la vista dwarven).
        favSelect.addEventListener('change', () => {
            if (linkedState) linksSelect.value = favSelect.value;
        });
        linksSelect.addEventListener('change', () => {
            if (linkedState) favSelect.value = linksSelect.value;
        });
        syncBtn.addEventListener('click', () => {
            linkedState = !linkedState;
            paintSync(linkedState);
            if (linkedState) linksSelect.value = favSelect.value; // al enlazar: Links ← Favorites
        });

        // ── 🔒 Native Click (toggle por-pestaña, aplica al instante) ──
        // Delegado en contextUnlock.js: lee/pinta/escucha el click solo.
        // No depende del botón Save (es un estado de la pestaña activa).
        const pageTitle = document.createElement('p');
        pageTitle.className   = 'options-section-title';
        pageTitle.textContent = 'Active page';
        modal.appendChild(pageTitle);

        const nativeBtn = document.createElement('button');
        nativeBtn.type      = 'button';
        nativeBtn.className  = 'dwarf-btn ctx-toggle';
        nativeBtn.textContent = '🔒 NATIVE CLICK — OFF';
        modal.appendChild(nativeBtn);
        if (window.DwarfContextUnlock) {
            DwarfContextUnlock.init(nativeBtn);
        } else {
            nativeBtn.disabled = true;
            nativeBtn.title    = 'Native click module not loaded.';
        }

        const btnRow = document.createElement('div');
        btnRow.className = 'edit-modal-actions';
        const saveBtn = document.createElement('button');
        saveBtn.textContent = '💾 Save';
        saveBtn.className   = 'save-btn';
        const cancelBtn = document.createElement('button');
        cancelBtn.textContent = '✖ Cancel';
        cancelBtn.className   = 'cancel-btn';
        btnRow.appendChild(saveBtn);
        btnRow.appendChild(cancelBtn);
        modal.appendChild(btnRow);

        backdrop.appendChild(modal);
        document.body.appendChild(backdrop);

        const close = () => {
            backdrop.remove();
            document.removeEventListener('keydown', onKey);
        };
        const onKey = (e) => {
            if (e.key === 'Escape') { e.preventDefault(); close(); }
            else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveBtn.click(); }
        };
        document.addEventListener('keydown', onKey);
        backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
        cancelBtn.addEventListener('click', close);

        saveBtn.addEventListener('click', () => {
            chrome.storage.local.set({
                activeFavoritesDb: favSelect.value || null,
                activeLinksDb:     linksSelect.value || null,
                quickAccessLinked: linkedState
            }, () => {
                notifyBackground();
                close();
                showToast('Options saved');
            });
        });
    }

    // ── Settings dialog (preferencias generales) ────────────────
    // Por ahora solo el toggle de Notifications (🔔/🔕). Es un toggle vivo
    // (aplica al instante vía DwarfNotify), por eso la ventana solo necesita
    // un botón "Close", no Save/Cancel.
    function onSettings() {
        document.querySelector('.edit-modal-backdrop')?.remove();

        const backdrop = document.createElement('div');
        backdrop.className = 'edit-modal-backdrop';
        const modal = document.createElement('div');
        modal.className = 'edit-modal';

        const title = document.createElement('h3');
        title.className   = 'edit-modal-title';
        title.textContent = '⚙ Settings';
        modal.appendChild(title);

        const section = document.createElement('p');
        section.className   = 'options-section-title';
        section.textContent = 'General';
        modal.appendChild(section);

        const notifBtn = document.createElement('button');
        notifBtn.type     = 'button';
        notifBtn.className = 'dwarf-btn';
        modal.appendChild(notifBtn);

        const paintNotif = (enabled) => {
            notifBtn.classList.toggle('notif-btn-off', !enabled);
            notifBtn.textContent = enabled ? '🔔 NOTIFICATIONS — ON' : '🔕 NOTIFICATIONS — OFF';
        };
        if (window.DwarfNotify) {
            DwarfNotify.isEnabled().then(paintNotif);
            notifBtn.addEventListener('click', async () => {
                const current = await DwarfNotify.isEnabled();
                await DwarfNotify.setEnabled(!current);
                paintNotif(!current);
            });
        } else {
            paintNotif(true);
            notifBtn.disabled = true;
            notifBtn.title    = 'Notifications module not loaded.';
        }

        // Native Click: restaura el menú contextual nativo del navegador en
        // la pestaña activa. DwarfContextUnlock.init() lee el estado, pinta el
        // botón y registra el toggle por sí mismo.
        const ctxBtn = document.createElement('button');
        ctxBtn.type     = 'button';
        ctxBtn.className = 'dwarf-btn';
        ctxBtn.title     = 'Restaura el menú contextual nativo del navegador en la pestaña activa.';
        modal.appendChild(ctxBtn);
        if (window.DwarfContextUnlock) {
            DwarfContextUnlock.init(ctxBtn);
        } else {
            ctxBtn.textContent = '🔒 NATIVE CLICK — OFF';
            ctxBtn.disabled    = true;
            ctxBtn.title       = 'Context-unlock module not loaded.';
        }

        const btnRow = document.createElement('div');
        btnRow.className = 'edit-modal-actions';
        const closeBtn = document.createElement('button');
        closeBtn.textContent = '✖ Close';
        closeBtn.className   = 'cancel-btn';
        btnRow.appendChild(closeBtn);
        modal.appendChild(btnRow);

        backdrop.appendChild(modal);
        document.body.appendChild(backdrop);

        const close = () => {
            backdrop.remove();
            document.removeEventListener('keydown', onKey);
        };
        const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
        document.addEventListener('keydown', onKey);
        backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
        closeBtn.addEventListener('click', close);
    }

    // ── CRUD ────────────────────────────────────────────────────
    function onCreateParent() {
        openNameModal({
            title: '⛏️ New Parent Vault',
            onSubmit: async (name) => {
                if (!name)           { showToast('Name cannot be empty', true); return false; }
                if (getRecord(name)) { showToast('A vault with that name already exists', true); return false; }
                try {
                    await putRecord({ name, parentDatabase: null, entries: [] });
                    notifyBackground();
                    await refresh({ selectParent: name, selectSheet: name });
                    showToast(`Vault "${name}" created`);
                } catch (e) {
                    console.error('[Corporate] Create parent failed:', e);
                    showToast('Could not create vault', true);
                    return false;
                }
            }
        });
    }

    function onCreateChild() {
        if (!currentParent) { showToast('Pick a parent vault first', true); return; }
        openNameModal({
            title: `🔨 New Child inside "${currentParent}"`,
            onSubmit: async (name) => {
                if (!name)           { showToast('Name cannot be empty', true); return false; }
                if (getRecord(name)) { showToast('A vault with that name already exists', true); return false; }
                try {
                    await putRecord({ name, parentDatabase: currentParent, entries: [] });
                    notifyBackground();
                    await refresh({ selectParent: currentParent, selectSheet: name });
                    showToast(`Sheet "${name}" created`);
                } catch (e) {
                    console.error('[Corporate] Create child failed:', e);
                    showToast('Could not create sheet', true);
                    return false;
                }
            }
        });
    }

    function onRename() {
        if (!currentSheet) return;
        openNameModal({
            title: `✎ Rename "${currentSheet}"`,
            initialValue: currentSheet,
            onSubmit: (newName) => doRename(newName)
        });
    }

    async function doRename(newName) {
        if (!newName)                  { showToast('Name cannot be empty', true); return false; }
        if (newName === currentSheet)  return; // sin cambios → cierra silenciosamente
        if (getRecord(newName))        { showToast('A vault with that name already exists', true); return false; }

        try {
            const record         = getRecord(currentSheet);
            const isParentVault  = !record.parentDatabase;
            const oldName        = currentSheet;

            // 1) Crear el registro renombrado primero (no perdemos data si algo falla).
            await putRecord({ ...record, name: newName });

            // 2) Re-apuntar los hijos si era un padre.
            if (isParentVault) {
                const kids = children(oldName);
                for (const kid of kids) {
                    await putRecord({ ...kid, parentDatabase: newName });
                }
            }

            // 3) Borrar el registro viejo.
            await deleteRecord(oldName);

            notifyBackground();
            const nextParent = isParentVault ? newName : currentParent;
            await refresh({ selectParent: nextParent, selectSheet: newName });
            showToast('Renamed');
        } catch (e) {
            console.error('[Corporate] Rename failed:', e);
            showToast('Rename failed', true);
        }
    }

    async function onDelete() {
        if (!currentSheet) return;
        const record = getRecord(currentSheet);
        if (!record) return;
        const isParentVault = !record.parentDatabase;

        let msg = `Delete "${currentSheet}"? This cannot be undone.`;
        if (isParentVault) {
            const kids = children(currentSheet);
            if (kids.length > 0) {
                msg += `\n\nWARNING: ${kids.length} child sheet(s) will also be deleted:\n` +
                       kids.map(k => `- ${k.name}`).join('\n');
            }
        }
        if (!confirm(msg)) return;

        try {
            const kids = isParentVault ? children(currentSheet) : [];
            await deleteRecord(currentSheet);
            for (const kid of kids) await deleteRecord(kid.name);
            notifyBackground();
            await refresh({});
            showToast('Deleted');
        } catch (e) {
            console.error('[Corporate] Delete failed:', e);
            showToast('Delete failed', true);
        }
    }

    // ── Search ──────────────────────────────────────────────────
    // Búsqueda (texto, nota, URL) + filtro por Type. Con filtro activo las
    // filas placeholder se ocultan: no tienen tipo.
    function applySearchFilter() {
        const q    = (searchInput.value || '').trim().toLowerCase();
        const type = typeFilter.value;
        const rows = gridBody.querySelectorAll('tr');

        if (!q && !type) {
            rows.forEach(tr => tr.classList.remove('row-hidden'));
            return;
        }
        rows.forEach(tr => {
            const matchType = !type || tr.dataset.type === type;
            const matchText = !q || searchHaystack(tr).some(t => t.includes(q));
            tr.classList.toggle('row-hidden', !(matchType && matchText));
        });
    }

    // Texto buscable por fila: se calcula una vez por fila renderizada, no
    // en cada tecla. renderGrid recrea las filas → el WeakMap se limpia solo.
    // Selectores por clase — sobreviven a reordenar columnas.
    const haystackCache = new WeakMap();
    function searchHaystack(tr) {
        let hay = haystackCache.get(tr);
        if (!hay) {
            hay = ['.cell-text', '.cell-note', '.cell-url'].map((cls) => {
                const td = tr.querySelector(cls);
                return (td && !td.classList.contains('cell-note-empty') && (td.title || td.textContent) || '').toLowerCase();
            });
            haystackCache.set(tr, hay);
        }
        return hay;
    }

    // ── CSV / Excel ─────────────────────────────────────────────
    function saveFile(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a   = document.createElement('a');
        a.href     = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        // Revocar en el mismo tick puede cortar la descarga en algunos navegadores.
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    // Separador según idioma para que Excel lo abra en columnas.
    function onExport() {
        if (!currentSheet) return;
        const record = getRecord(currentSheet);
        if (!record) return;

        const csv = DwarfImport.entriesToCsv(record.entries, DwarfImport.csvDelimiterForLocale(navigator.language));
        saveFile(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `${currentSheet}.csv`);
        showToast('Exported');
    }

    async function exportXlsx(records, filename) {
        try {
            const { bytes, truncated } = await DwarfXlsx.buildXlsx(DwarfImport.recordsToSheets(records));
            saveFile(new Blob([bytes], { type: DwarfXlsx.MIME }), filename);
            showToast(truncated
                ? `Exported — ${truncated} cell(s) cut to Excel's ${DwarfXlsx.MAX_CELL_CHARS} char limit`
                : 'Exported to Excel', !!truncated);
        } catch (e) {
            console.error('[Corporate] Excel export failed:', e);
            showToast('Excel export failed', true);
        }
    }

    function onExportXlsx() {
        const record = currentSheet && getRecord(currentSheet);
        if (record) exportXlsx([record], `${currentSheet}.xlsx`);
    }

    /** Padre + hijas en un solo libro: una hoja por tabla. */
    function onExportVaultXlsx() {
        const parent = currentParent && getRecord(currentParent);
        if (!parent) { showToast('Pick a parent vault first', true); return; }
        exportXlsx([parent, ...children(currentParent)], `${currentParent}_vault.xlsx`);
    }

    async function onImport(event) {
        const file = event.target.files && event.target.files[0];
        event.target.value = '';
        if (!file) return;

        let tables;
        try {
            tables = await DwarfImport.readImportFile(file);
        } catch (e) {
            console.error('[Corporate] Import failed:', e);
            showToast('Import failed: unreadable file', true);
            return;
        }
        if (tables.length === 0) { showToast('No rows to import', true); return; }

        // Nunca se escribe sin preguntar destino: tabla sola, hija de un
        // padre, o (explícito) añadir/reemplazar la hoja actual.
        DwarfImportDialog.open({
            tables,
            takenNames:    allDbs.map(d => d.name),
            parents:       parents().map(p => p.name),
            currentParent,
            currentSheet,
            onSubmit:      async (choice) => {
                const entries = tables[choice.table].entries;
                const plan = DwarfImport.planCsvImport(allDbs, entries, choice);
                if (!plan.ok) { showToast(plan.error, true); return false; }
                if (choice.mode === 'replace' && !confirm(
                    `Replace ALL ${(getRecord(choice.target).entries || []).length} entries of "${choice.target}"?`
                )) return false;
                try {
                    await putRecord(plan.record);
                    notifyBackground();
                    await refresh({ selectParent: plan.select.parent, selectSheet: plan.select.sheet });
                    showToast(`Imported ${entries.length} row(s) into "${plan.record.name}"`);
                } catch (e) {
                    console.error('[Corporate] Import failed:', e);
                    showToast('Import failed', true);
                    return false;
                }
            }
        });
    }

    // ── Full Vault export / import (JSON: padre + hijas) ─────────
    // Mismo formato que la versión dwarven (popup.js): así un backup hecho
    // en cualquiera de las dos vistas es importable en la otra.
    function onExportFull() {
        if (!currentParent) { showToast('Pick a parent vault first', true); return; }
        const parent = getRecord(currentParent);
        if (!parent) { showToast('Vault not found', true); return; }

        const childDbs = children(currentParent);
        const data = {
            version:        '1.0',
            exportDate:     new Date().toISOString(),
            parentDatabase: parent,
            childDatabases: childDbs,
        };

        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url  = URL.createObjectURL(blob);
        const a    = document.createElement('a');
        a.href     = url;
        a.download = `${currentParent}_complete.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        // Revocar en el mismo tick puede cortar la descarga en algunos navegadores.
        setTimeout(() => URL.revokeObjectURL(url), 1000);

        const total = (parent.entries || []).length +
            childDbs.reduce((s, c) => s + (c.entries || []).length, 0);
        showToast(`Exported vault: ${childDbs.length} child(ren), ${total} entries`);
    }

    async function onImportFull(event) {
        const file = event.target.files && event.target.files[0];
        event.target.value = '';
        if (!file) return;

        try {
            const data = JSON.parse(await file.text());
            const parent = data && data.parentDatabase;
            if (!parent || !parent.name || parent.parentDatabase) {
                showToast('Invalid vault file', true);
                return;
            }
            // Colisión de nombre: padre con sufijo libre; las hijas que choquen
            // también se renombran (antes se pisaban y quedaban reapuntadas).
            let name = parent.name;
            if (allDbs.some(d => d.name === name)) {
                name = DwarfImport.uniqueName(allDbs.map(d => d.name), `${parent.name}_imported`);
                const ok = confirm(
                    `"${parent.name}" already exists.\n\n` +
                    `OK = Import as "${name}"\nCancel = Abort import`
                );
                if (!ok) return;
            }

            const plan = DwarfImport.planFullImport(allDbs, data, name);
            if (!plan.ok) { showToast(plan.error, true); return; }
            for (const r of plan.records) await putRecord(r);
            const childDbs = plan.records.slice(1);

            notifyBackground();
            await refresh({ selectParent: name });
            showToast(`Imported vault "${name}": ${childDbs.length} child(ren)`);
        } catch (e) {
            console.error('[Corporate] Full import failed:', e);
            showToast('Import failed: invalid JSON', true);
        }
    }

    // ── Orchestration ───────────────────────────────────────────
    async function refresh(target) {
        // Los datos pueden haber cambiado (borrados, imports): los indices
        // abiertos ya no son de fiar, se descartan y se vuelve a decidir.
        expandedRows.clear();

        target = target || {};
        try {
            allDbs = await loadAll();
        } catch (e) {
            console.error('[Corporate] Could not load databases:', e);
            showToast('Could not load vaults', true);
            allDbs = [];
        }

        // Deep-link desde la vista Schema (`corporate.html?open=<hoja>`):
        // el nodo sólo conoce su propio nombre, así que aquí resolvemos el
        // vault padre (si es un chest, su `parentDatabase`; si es un vault,
        // él mismo) y dejamos ese registro como hoja activa.
        if (target.openSheet) {
            const rec = getRecord(target.openSheet);
            if (rec) {
                target.selectParent = rec.parentDatabase || rec.name;
                target.selectSheet  = rec.name;
            }
        }

        // Petición "ver entrada" desde el menú contextual: resolvemos la hoja
        // (y su padre) a partir del nombre del registro que guardó background.
        // Si el registro es hijo → padre = su parentDatabase; si es padre →
        // padre = él mismo. En ambos casos la hoja activa es el propio registro.
        if (target.viewTarget) {
            const rec = getRecord(target.viewTarget.dbName);
            if (rec) {
                target.selectParent = rec.parentDatabase || rec.name;
                target.selectSheet  = rec.name;
            }
        }

        const parentList = parents();

        // Decide qué padre mostrar.
        if (target.selectParent && parentList.some(p => p.name === target.selectParent)) {
            currentParent = target.selectParent;
        } else if (!parentList.some(p => p.name === currentParent)) {
            currentParent = parentList.length ? parentList[0].name : '';
        }

        // Decide qué sheet activa dentro de ese padre.
        const candidateSheets = currentParent
            ? [currentParent].concat(children(currentParent).map(c => c.name))
            : [];

        if (target.selectSheet && candidateSheets.includes(target.selectSheet)) {
            currentSheet = target.selectSheet;
        } else if (!candidateSheets.includes(currentSheet)) {
            if (currentParent) {
                currentSheet = parentHasData(currentParent)
                    ? currentParent
                    : (children(currentParent)[0] && children(currentParent)[0].name) || currentParent;
            } else {
                currentSheet = '';
            }
        }

        renderVaultDropdown();
        renderTabs();
        renderGrid();
        updateToolbarState();

        // Tras render: la entrada que llega del menu contextual se abre
        // COMPLETA (si esconde algo) y ademas se resalta. Se abre primero para
        // que el scrollIntoView del resaltado ya cuente con el alto expandido.
        if (target.viewTarget) {
            expandEntryRow(target.viewTarget.entryIndex);
            highlightEntryRow(target.viewTarget.entryIndex);
        }
    }

    // ── Resaltado de "ver entrada" ──────────────────────────────
    // Ilumina la fila indicada con un glow dorado que late (CSS: .row-highlight)
    // hasta que el usuario pasa el mouse por encima o hace clic/edita — lo que
    // ocurra primero. Solo se dispara al abrir el popup desde el menú contextual.
    function highlightEntryRow(idx) {
        if (idx == null || Number.isNaN(idx)) return;
        const tr = gridBody.querySelector(`tr[data-idx="${idx}"]`);
        if (!tr) return;

        tr.classList.add('row-highlight');
        try { tr.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
        catch (_e) { tr.scrollIntoView(); }

        // Quitar el brillo con hover O clic (incluye el doble-clic de editar,
        // que también emite un 'click'). Listener de una sola vez.
        const clear = () => {
            tr.classList.remove('row-highlight');
            tr.removeEventListener('mouseenter', clear);
            tr.removeEventListener('click', clear);
        };
        tr.addEventListener('mouseenter', clear);
        tr.addEventListener('click', clear);
    }

    function updateToolbarState() {
        const hasParent = !!currentParent;
        const hasSheet  = !!currentSheet;
        setMenuItemDisabled('new-child', !hasParent);
        setMenuItemDisabled('rename',    !hasSheet);
        setMenuItemDisabled('delete',    !hasSheet);
        setMenuItemDisabled('export',    !hasSheet);
        setMenuItemDisabled('export-xlsx',       !hasSheet);
        setMenuItemDisabled('export-vault-xlsx', !hasParent);
    }

    function setMenuItemDisabled(action, disabled) {
        const item = document.querySelector(`.menu-item[data-action="${action}"]`);
        if (item) item.disabled = disabled;
    }

    // ── Menubar (Excel/Sheets style dropdowns) ──────────────────
    let openMenuEl = null;

    function openMenu(menuEl) {
        if (openMenuEl === menuEl) return;
        closeMenu();
        menuEl.classList.add('is-open');
        const dropdown = menuEl.querySelector('.menu-dropdown');
        const trigger  = menuEl.querySelector('.menu-trigger');
        if (dropdown) dropdown.hidden = false;
        if (trigger)  trigger.setAttribute('aria-expanded', 'true');
        openMenuEl = menuEl;
    }

    function closeMenu() {
        if (!openMenuEl) return;
        const dropdown = openMenuEl.querySelector('.menu-dropdown');
        const trigger  = openMenuEl.querySelector('.menu-trigger');
        openMenuEl.classList.remove('is-open');
        if (dropdown) dropdown.hidden = true;
        if (trigger)  trigger.setAttribute('aria-expanded', 'false');
        openMenuEl = null;
    }

    // Mapeo data-action → función. Centralizado para que añadir nuevos
    // items a futuro sea agregar una entrada y un <button> en el HTML.
    const MENU_ACTIONS = {
        'new-parent': onCreateParent,
        'new-child':  onCreateChild,
        'rename':     onRename,
        'delete':     onDelete,
        'import':      () => importInput.click(),
        'export':      onExport,
        'export-xlsx': onExportXlsx,
        'import-full': () => importFullInput.click(),
        'export-full': onExportFull,
        'export-vault-xlsx': onExportVaultXlsx
    };

    function setupMenuBar() {
        const triggers = document.querySelectorAll('.menu-trigger');
        const items    = document.querySelectorAll('.menu-item');

        triggers.forEach(trigger => {
            // Triggers de diálogo directo (Context Menu / Settings): un clic
            // abre la ventana al instante, sin desplegable intermedio.
            if (trigger.dataset.dialog) {
                trigger.addEventListener('click', (e) => {
                    e.stopPropagation();
                    closeMenu();
                    if (trigger.dataset.dialog === 'context')  onContextMenu();
                    else if (trigger.dataset.dialog === 'settings') onSettings();
                });
                return;
            }

            trigger.addEventListener('click', (e) => {
                e.stopPropagation();
                const menuEl = trigger.closest('.menu');
                if (openMenuEl === menuEl) closeMenu();
                else                       openMenu(menuEl);
            });

            // Patrón Excel/Sheets: si un menú ya está abierto, al pasar
            // el cursor sobre otro trigger se conmuta automáticamente.
            trigger.addEventListener('mouseenter', () => {
                if (openMenuEl) openMenu(trigger.closest('.menu'));
            });
        });

        items.forEach(item => {
            item.addEventListener('click', (e) => {
                e.stopPropagation();
                if (item.disabled) return;
                const action = item.dataset.action;
                closeMenu();
                const fn = MENU_ACTIONS[action];
                if (fn) fn();
            });
        });

        // Click fuera del menubar cierra cualquier menú abierto.
        document.addEventListener('click', () => closeMenu());

        // Escape cierra. No bloqueamos otros atajos.
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && openMenuEl) closeMenu();
        });
    }

    // ── Bind / init ─────────────────────────────────────────────
    function bind() {
        vaultSelect.addEventListener('change', (e) => {
            currentParent = e.target.value;
            currentSheet  = '';
            refresh({ selectParent: currentParent });
        });

        // Menubar (Vault | Data) — todas las acciones de CRUD + import/export
        // viven aquí ahora, mapeadas vía data-action.
        setupMenuBar();

        importInput.addEventListener('change', onImport);
        importFullInput.addEventListener('change', onImportFull);
        searchInput.addEventListener('input', applySearchFilter);
        typeFilter.addEventListener('change', applySearchFilter);
    }

    function init() {
        bind();

        // Deep-link de la vista Schema: ?open=<hoja>. Se lee de la URL (no de
        // chrome.storage) porque es SÍNCRONO: la hoja pedida entra en el primer
        // refresh y no se ve un salto desde el vault por defecto.
        let openSheet = '';
        try {
            openSheet = new URLSearchParams(location.search).get('open') || '';
        } catch (_e) { /* URL sin querystring válido → apertura normal */ }

        // Si el popup se abrió desde el menú contextual para VER una entrada,
        // background.js dejó en storage.local {dbName, entryIndex, viewEntryAt}.
        // Abrimos en esa hoja y resaltamos su fila. La marca de tiempo (ventana
        // de 8s) evita resaltar entradas viejas en aperturas normales del icono.
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
            chrome.storage.local.get(['viewEntryAt', 'dbName', 'entryIndex'], (s) => {
                const fresh = s.viewEntryAt && (Date.now() - s.viewEntryAt < 8000);
                if (fresh && s.dbName) {
                    // Consumimos la marca para que no vuelva a dispararse.
                    chrome.storage.local.remove('viewEntryAt');
                    refresh({ openSheet, viewTarget: { dbName: s.dbName, entryIndex: Number(s.entryIndex) } });
                } else {
                    refresh({ openSheet });
                }
            });
        } else {
            refresh({ openSheet });
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
