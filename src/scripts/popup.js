/**
 * DwarfVault - Popup Script
 *
 * Gestiona la interfaz principal:
 *  - Panel de entrada seleccionada (desde menú contextual).
 *  - Selector y CRUD de bases de datos (FORGE).
 *  - Lista de entradas con búsqueda en tiempo real (RELICS).
 *  - Importación/exportación CSV y JSON.
 *  - Selector de emojis.
 *
 * Depende de scripts/db.js para openDatabase().
 */

document.addEventListener('DOMContentLoaded', () => {

    // Cargar el selector de bases de datos al abrir el popup
    openDatabase(loadDatabases);

    // ── Panel de entrada seleccionada ────────────────────────────────────────

    // Mostrar la última entrada guardada desde el menú contextual
    chrome.storage.local.get(
        ['entryIndex', 'selectedText', 'selectedURL', 'dbName', 'favicon'],
        (result) => { if (result.selectedText) updateSelectedEntryPanel(result); }
    );

    // Actualizar el panel si el background abre el popup programáticamente
    chrome.runtime.onMessage.addListener((message) => {
        if (message.action === 'openPopup') {
            chrome.storage.local.get(
                ['entryIndex', 'selectedText', 'selectedURL', 'dbName', 'favicon'],
                (result) => { if (result.selectedText) updateSelectedEntryPanel(result); }
            );
        }
    });

    // Botón "Copy Text" del panel superior
    const copyButton      = document.getElementById('copyButton');
    const entryTextEl     = document.getElementById('entryText');

    if (copyButton && entryTextEl) {
        copyButton.addEventListener('click', () => {
            // Usar el texto original guardado en dataset para preservar saltos de línea
            // y espacios exactos. textContent.trim() los eliminaría.
            const text = entryTextEl.dataset.rawText;
            if (!text || text === 'No text selected yet.') {
                alert('No text to copy.');
                return;
            }
            navigator.clipboard.writeText(text)
                .then(() => window.close())
                .catch(err => {
                    console.error('[DwarfVault] Error al copiar:', err);
                    alert('There was a problem copying the text.');
                });
        });
    }

    // ── FORGE: gestión de bases de datos ────────────────────────────────────

    // Crear BD padre
    document.getElementById('createParentDatabase').addEventListener('click', () => {
        const raw  = prompt('Enter the name of the new PARENT database:');
        const name = DwarfSecurity.sanitizeDbName(raw);
        if (!name) {
            if (raw !== null) alert('Invalid name. Use visible characters (max 100).');
            return;
        }
        createDatabase(name, null);
    });

    // Crear BD hija
    document.getElementById('createChildDatabase').addEventListener('click', () => {
        const raw    = prompt('Enter the name of the new database:');
        const dbName = DwarfSecurity.sanitizeDbName(raw);
        if (!dbName) {
            if (raw !== null) alert('Invalid name. Use visible characters (max 100).');
            return;
        }

        const addToParent = confirm(
            `Do you want to add "${dbName}" inside a PARENT database?\n\n` +
            `OK = Yes (choose parent)\nCancel = No (create as independent)`
        );

        if (!addToParent) {
            createDatabase(dbName, null);
            return;
        }

        openDatabase((db) => {
            const store = db.transaction('databases', 'readonly').objectStore('databases');
            store.getAll().onsuccess = (event) => {
                const parents = event.target.result.filter(d => !d.parentDatabase);
                if (parents.length === 0) {
                    alert('No parent databases available. Creating as independent.');
                    createDatabase(dbName, null);
                    return;
                }
                const list   = parents.map((d, i) => `${i + 1}. ${d.name}`).join('\n');
                const choice = prompt(`Available parent databases:\n\n${list}\n\nEnter the number:`);
                const idx    = parseInt(choice, 10) - 1;
                if (idx >= 0 && idx < parents.length) {
                    createDatabase(dbName, parents[idx].name);
                } else {
                    alert('Invalid selection. Creating as independent.');
                    createDatabase(dbName, null);
                }
            };
        });
    });

    // Cambio de BD en el selector principal → recargar entradas y limpiar búsqueda.
    // Se persiste la elección en storage.local para que el popup la recuerde
    // entre aperturas (cambios manuales + clics en "📂 Vault" del menú contextual).
    document.getElementById('databaseSelect').addEventListener('change', (e) => {
        document.getElementById('searchBar').value = '';
        chrome.storage.local.set({ dbName: e.target.value || null });
        loadEntries(e.target.value);
    });

    // ── Quick Access: selección de BD activa para Favorites y Links ──────────

    const linkBtn          = document.getElementById('linkQuickAccess');
    const favSelect        = document.getElementById('favoritesDbSelect');
    const linksSelect      = document.getElementById('linksDbSelect');

    // Restaurar el estado del botón de enlace al abrir el popup
    chrome.storage.local.get('quickAccessLinked', ({ quickAccessLinked }) => {
        setLinkButtonState(linkBtn, !!quickAccessLinked);
    });

    // Toggle del botón ⛓ LINK — activa/desactiva la sincronización
    linkBtn.addEventListener('click', () => {
        chrome.storage.local.get('quickAccessLinked', ({ quickAccessLinked }) => {
            const newLinked = !quickAccessLinked;
            chrome.storage.local.set({ quickAccessLinked: newLinked }, () => {
                setLinkButtonState(linkBtn, newLinked);

                // Al activar el enlace, sincroniza Links con el valor actual de Favorites
                if (newLinked) {
                    const favValue = favSelect.value;
                    linksSelect.value = favValue;
                    chrome.storage.local.set({ activeLinksDb: favValue || null }, () => {
                        chrome.runtime.sendMessage({ action: 'updateContextMenu' });
                    });
                }
            });
        });
    });

    // Cambio de ⭐ Favorites — si está vinculado, arrastra a Links también
    favSelect.addEventListener('change', (e) => {
        const value = e.target.value || null;
        chrome.storage.local.get('quickAccessLinked', ({ quickAccessLinked }) => {
            const updates = { activeFavoritesDb: value };
            if (quickAccessLinked) {
                updates.activeLinksDb = value;
                linksSelect.value = e.target.value;
            }
            chrome.storage.local.set(updates, () => {
                chrome.runtime.sendMessage({ action: 'updateContextMenu' });
            });
        });
    });

    // Cambio de 🔗 Links — si está vinculado, arrastra a Favorites también
    linksSelect.addEventListener('change', (e) => {
        const value = e.target.value || null;
        chrome.storage.local.get('quickAccessLinked', ({ quickAccessLinked }) => {
            const updates = { activeLinksDb: value };
            if (quickAccessLinked) {
                updates.activeFavoritesDb = value;
                favSelect.value = e.target.value;
            }
            chrome.storage.local.set(updates, () => {
                chrome.runtime.sendMessage({ action: 'updateContextMenu' });
            });
        });
    });

    // Renombrar BD seleccionada
    document.getElementById('editDatabase').addEventListener('click', () => {
        const select  = document.getElementById('databaseSelect');
        const oldName = select.value;
        if (!oldName) return;
        const raw     = prompt('Enter the new database name:', oldName);
        const newName = DwarfSecurity.sanitizeDbName(raw);
        if (!newName) {
            if (raw !== null) alert('Invalid name. Use visible characters (max 100).');
            return;
        }
        if (newName !== oldName) editDatabase(oldName, newName);
    });

    // Eliminar BD seleccionada (y sus hijas)
    document.getElementById('deleteDatabase').addEventListener('click', () => {
        const dbName = document.getElementById('databaseSelect').value;
        if (!dbName) return;

        openDatabase((db) => {
            const store = db.transaction('databases', 'readonly').objectStore('databases');
            store.getAll().onsuccess = (event) => {
                const children = event.target.result.filter(d => d.parentDatabase === dbName);
                let msg = `Are you sure you want to delete "${dbName}" and all its entries?`;
                if (children.length > 0) {
                    msg += `\n\nWARNING: ${children.length} child database(s) will also be deleted:\n`;
                    msg += children.map(c => `- ${c.name}`).join('\n');
                }
                if (confirm(msg)) deleteDatabase(dbName);
            };
        });
    });

    // ── Exportar / Importar ──────────────────────────────────────────────────

    document.getElementById('export-csv').addEventListener('click', exportDataAsCSV);
    document.getElementById('export-parent').addEventListener('click', exportParentDatabase);
    document.getElementById('export-xlsx').addEventListener('click', exportDataAsXlsx);
    document.getElementById('export-vault-xlsx').addEventListener('click', exportVaultAsXlsx);

    // Importar CSV / Excel (base de datos individual)
    document.getElementById('importDatabase').addEventListener('click', () => {
        document.getElementById('importCSV').click();
    });
    document.getElementById('importCSV').addEventListener('change', (event) => {
        const file = event.target.files[0];
        event.target.value = ''; // permitir reimportar el mismo archivo
        if (file) processImportFile(file);
    });

    // Importar JSON (padre + hijas)
    document.getElementById('importParent').addEventListener('click', () => {
        document.getElementById('importParentFile').click();
    });
    document.getElementById('importParentFile').addEventListener('change', (event) => {
        const file = event.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (e) => {
            try {
                importParentDatabase(JSON.parse(e.target.result));
            } catch {
                alert('Error reading file: Invalid JSON format.');
            }
        };
        reader.readAsText(file);
        event.target.value = '';
    });

    // ── RELICS: búsqueda en tiempo real ──────────────────────────────────────

    // Texto e índice + filtro por TYPE: loadEntries lee ambos controles.
    const reloadSelected = () => {
        const dbName = document.getElementById('databaseSelect').value;
        if (dbName) loadEntries(dbName);
    };
    document.getElementById('searchBar').addEventListener('input', reloadSelected);
    document.getElementById('typeFilter').addEventListener('change', reloadSelected);

    // ── Toggle global de notificaciones 🔔 / 🔕 ────────────────────────────
    // Persiste en chrome.storage.local vía DwarfNotify. Afecta tanto a las
    // notificaciones de sistema (chrome.notifications) como a los toasts
    // in-app (feedback de emoji, toast de "Text copied!" en View Board).
    const notifBtn = document.getElementById('toggleNotifications');
    if (notifBtn) {
        const paintNotifBtn = (enabled) => {
            if (enabled) {
                notifBtn.classList.remove('notif-btn-off');
                notifBtn.textContent = '🔔 NOTIFICATIONS — ON';
            } else {
                notifBtn.classList.add('notif-btn-off');
                notifBtn.textContent = '🔕 NOTIFICATIONS — OFF';
            }
        };

        DwarfNotify.isEnabled().then(paintNotifBtn);

        notifBtn.addEventListener('click', async () => {
            const current = await DwarfNotify.isEnabled();
            await DwarfNotify.setEnabled(!current);
            paintNotifBtn(!current);
        });
    }

    // ── Toggle Native Click 🔒/🔓 — delegado en scripts/contextUnlock.js ────
    DwarfContextUnlock.init(document.getElementById('toggleContextUnlock'));

    // ── Selector de emojis ───────────────────────────────────────────────────

    fetch(chrome.runtime.getURL('src/data/emojis.json'))
        .then(r => r.json())
        .then(emojis => {
            const emojiList = document.getElementById('emojiList');
            const feedback  = document.getElementById('emojiCopyFeedback');

            emojis.forEach(emoji => {
                const span    = document.createElement('span');
                span.textContent = emoji;
                span.className   = 'emoji-item';
                span.title       = 'Click to copy';
                span.addEventListener('click', () => {
                    navigator.clipboard.writeText(emoji).then(() => {
                        // Respetar el toggle 🔔/🔕. La caché es síncrona.
                        if (!DwarfNotify.isEnabledSync()) return;
                        feedback.style.display = 'block';
                        setTimeout(() => { feedback.style.display = 'none'; }, 1000);
                    });
                });
                emojiList.appendChild(span);
            });
        })
        .catch(err => console.error('[DwarfVault] Error al cargar emojis:', err));

}); // fin DOMContentLoaded

// ── Panel de entrada seleccionada ────────────────────────────────────────────

/**
 * Rellena el panel superior con los datos de la última entrada copiada
 * desde el menú contextual.
 *
 * @param {Object} result - Objeto con { entryIndex, selectedText, selectedURL, dbName, favicon }
 */
function updateSelectedEntryPanel(result) {
    document.getElementById('entryIndex').textContent =
        `INDEX: ${parseInt(result.entryIndex, 10) + 1}`;
    document.getElementById('dbName').textContent =
        `Database: ${result.dbName}`;
    // Guardar el texto original en dataset.rawText para que el botón "Copy Text"
    // copie exactamente lo guardado (con saltos de línea, espacios, etc.).
    // textContent lo renderiza visualmente gracias a white-space:pre-wrap en CSS.
    const entryTextEl2 = document.getElementById('entryText');
    entryTextEl2.textContent    = result.selectedText;
    entryTextEl2.dataset.rawText = result.selectedText;

    // Texto corto → centrado; texto largo/multilínea → izquierda.
    const txt = result.selectedText || '';
    const isShort = txt.length <= 80 && !txt.includes('\n');
    entryTextEl2.style.textAlign = isShort ? 'center' : 'left';

    // Favicon — validar antes de asignar a src. Si el esquema no es
    // http(s) o data:image/, se oculta el <img> en lugar de cargarlo.
    // Importante: asignar src="" o no tenerlo provoca que el navegador
    // intente resolver la URL de la página actual (ruido en la consola),
    // por eso usamos removeAttribute cuando no hay favicon seguro.
    const faviconImg = document.getElementById('faviconImg');
    if (faviconImg) {
        const safeFavicon = DwarfSecurity.safeFaviconOrEmpty(result.favicon);
        if (safeFavicon) {
            faviconImg.src           = safeFavicon;
            faviconImg.style.display = 'inline-block';
        } else {
            faviconImg.removeAttribute('src');
            faviconImg.style.display = 'none';
        }
    }

    // Enlace — construido con DOM (sin innerHTML) para prevenir XSS.
    // Además validamos el esquema: solo http(s) llega al href real.
    const entryUrlEl = document.getElementById('entryUrl');
    entryUrlEl.innerHTML = '';
    const safeLinkUrl = DwarfSecurity.safeUrlOrEmpty(result.selectedURL);
    if (safeLinkUrl) {
        const link       = document.createElement('a');
        link.href        = safeLinkUrl;
        link.target      = '_blank';
        link.rel         = 'noopener noreferrer';
        link.textContent = 'Open Link';
        entryUrlEl.appendChild(link);
    } else {
        entryUrlEl.textContent = 'No link available';
    }
}

// ── CRUD de bases de datos ────────────────────────────────────────────────────

/**
 * Crea una nueva base de datos.
 *
 * @param {string}      dbName         - Nombre de la nueva BD.
 * @param {string|null} parentDatabase - Nombre del padre, o null.
 */
function createDatabase(dbName, parentDatabase = null) {
    openDatabase((db) => {
        const store = db.transaction('databases', 'readwrite').objectStore('databases');
        store.get(dbName).onsuccess = (event) => {
            if (event.target.result) {
                alert('A database with this name already exists.');
                return;
            }
            const newDb = { name: dbName, entries: [], parentDatabase };
            store.add(newDb).onsuccess = () => {
                openDatabase(loadDatabases);
                chrome.runtime.sendMessage({ action: 'updateContextMenu' });
            };
        };
    });
}

/**
 * Carga todas las bases de datos y actualiza:
 *  - El selector principal (DWARF CHAMBER)
 *  - Los selectores de Quick Access (⭐ Favorites y 🔗 Links)
 *
 * @param {IDBDatabase} db
 */
function loadDatabases(db) {
    const store = db.transaction('databases', 'readonly').objectStore('databases');
    store.getAll().onsuccess = (event) => {
        const databases = event.target.result;

        // ── Selector principal (DWARF CHAMBER) ───────────────────────────────
        const select = document.getElementById('databaseSelect');
        const prev   = select.value;
        select.innerHTML = '';

        const parents  = databases.filter(d => !d.parentDatabase);
        const children = databases.filter(d =>  d.parentDatabase);

        parents.forEach(dbItem => {
            const opt       = document.createElement('option');
            opt.value       = dbItem.name;
            opt.textContent = dbItem.name;
            select.appendChild(opt);

            children
                .filter(c => c.parentDatabase === dbItem.name)
                .forEach(childDb => {
                    const childOpt       = document.createElement('option');
                    childOpt.value       = childDb.name;
                    childOpt.textContent = `  ↳ ${childDb.name}`;
                    select.appendChild(childOpt);
                });
        });

        // Prioridad para decidir qué Vault mostrar:
        //   1. dbName guardado en storage.local (lo escribe background.js al abrir
        //      el popup desde "📂 Vault" y este popup al cambiar el selector).
        //   2. El valor previo del <select> (misma sesión de popup, tras recargas).
        //   3. El primer option disponible.
        const hasOption = (name) =>
            !!name && !!select.querySelector(`option[value="${String(name).replace(/"/g, '\\"')}"]`);

        chrome.storage.local.get(
            ['dbName', 'activeFavoritesDb', 'activeLinksDb'],
            (settings) => {
                if (hasOption(settings.dbName)) {
                    select.value = settings.dbName;
                } else if (hasOption(prev)) {
                    select.value = prev;
                } else if (select.options.length > 0) {
                    select.value = select.options[0].value;
                }

                if (select.value) loadEntries(select.value);

                // Quick Access se restaura en el mismo get para ahorrar un roundtrip.
                populateQuickAccessSelect('favoritesDbSelect', databases, settings.activeFavoritesDb);
                populateQuickAccessSelect('linksDbSelect',     databases, settings.activeLinksDb);
            }
        );
    };
}

/**
 * Llena un selector de Quick Access con todas las bases de datos disponibles
 * y restaura la selección guardada.
 *
 * @param {string}   selectId    - ID del elemento <select> en el DOM.
 * @param {Array}    databases   - Lista completa de bases de datos.
 * @param {string|null} activeDb - Nombre de la BD actualmente activa (puede ser null).
 */
function populateQuickAccessSelect(selectId, databases, activeDb) {
    const select = document.getElementById(selectId);
    if (!select) return;

    select.innerHTML = '';

    // Opción vacía — "ninguna"
    const none       = document.createElement('option');
    none.value       = '';
    none.textContent = '(None)';
    select.appendChild(none);

    const parents  = databases.filter(d => !d.parentDatabase);
    const children = databases.filter(d =>  d.parentDatabase);

    parents.forEach(dbItem => {
        const opt       = document.createElement('option');
        opt.value       = dbItem.name;
        opt.textContent = dbItem.name;
        select.appendChild(opt);

        children
            .filter(c => c.parentDatabase === dbItem.name)
            .forEach(childDb => {
                const childOpt       = document.createElement('option');
                childOpt.value       = childDb.name;
                childOpt.textContent = `  ↳ ${childDb.name}`;
                select.appendChild(childOpt);
            });
    });

    // Restaurar la selección activa guardada
    select.value = activeDb || '';
}

/**
 * Carga las entradas de una BD y las muestra en la lista, aplicando la
 * búsqueda (texto, nota o índice) y el filtro de TYPE activos.
 *
 * @param {string} dbName
 */
function loadEntries(dbName) {
    const query = document.getElementById('searchBar').value.toLowerCase().trim();
    const type  = document.getElementById('typeFilter').value;

    openDatabase((db) => {
        const store = db.transaction('databases', 'readonly').objectStore('databases');
        store.get(dbName).onsuccess = (event) => {
            const dbData  = event.target.result;
            const entries = (dbData?.entries || [])
                .map((entry, i) => ({ entry, originalIndex: i }))
                .filter(({ entry, originalIndex }) =>
                    (!type || DwarfEntryType.detect(entry.text).key === type) &&
                    (!query ||
                        entry.text.toLowerCase().includes(query) ||
                        (entry.note || '').toLowerCase().includes(query) ||
                        String(originalIndex + 1).includes(query))
                );
            renderEntries(dbName, entries);
        };
    });
}

/**
 * Renderiza en el DOM la lista de entradas recibida.
 * Acepta un subconjunto filtrado para la búsqueda, conservando
 * el índice original (necesario para el botón de borrar).
 *
 * @param {string} dbName
 * @param {Array<{entry: Object, originalIndex: number}>} entries
 */
function renderEntries(dbName, entries) {
    const list = document.getElementById('entriesList');
    list.innerHTML = '';

    if (entries.length === 0) {
        const empty       = document.createElement('li');
        empty.textContent = 'No entries found.';
        empty.style.cssText = 'text-align:center; color:#d4c5a3; list-style:none;';
        list.appendChild(empty);
        return;
    }

    entries.forEach(({ entry, originalIndex }) => {
        const li = document.createElement('li');

        // Contenedor: favicon + texto
        const contentDiv = document.createElement('div');
        contentDiv.className = 'entry-content';

        const type        = DwarfEntryType.detect(entry.text);
        const typeBadge   = document.createElement('span');
        typeBadge.className   = `entry-type entry-type--${type.key}`;
        typeBadge.textContent = type.icon;
        typeBadge.title       = type.label;
        contentDiv.appendChild(typeBadge);

        const safeFav = DwarfSecurity.safeFaviconOrEmpty(entry.favicon);
        if (safeFav) {
            const favicon    = document.createElement('img');
            favicon.src      = safeFav;
            favicon.alt      = '';
            favicon.width    = 16;
            favicon.height   = 16;
            favicon.className = 'entry-favicon';
            contentDiv.appendChild(favicon);
        }

        const textSpan = document.createElement('span');
        // Mostrar solo la primera línea como preview en la lista para no romper el layout.
        // El texto completo (con saltos de línea) vive en entry.text y se copia
        // desde el panel superior al usar el botón "Copy Text".
        const preview        = entry.text.split('\n')[0] || entry.text;
        textSpan.textContent = `${originalIndex + 1}. ${preview}`;
        textSpan.title       = entry.text; // tooltip con el texto completo al hacer hover
        contentDiv.appendChild(textSpan);

        // Texto corto → centrar contenido; largo → izquierda (como estaba).
        if (entry.text.trim().length <= 60 && !entry.text.includes('\n')) {
            contentDiv.classList.add('entry-content-centered');
        }

        li.appendChild(contentDiv);

        if (entry.note) {
            const note       = document.createElement('p');
            note.className   = 'entry-note';
            note.textContent = `🗒️ ${entry.note}`;
            note.title       = entry.note;
            li.appendChild(note);
        }

        // Contenedor de acciones (Edit + Delete) para alinearlos lado a lado.
        const actions = document.createElement('div');
        actions.className = 'entry-actions';

        // Botón de editar: abre el modal con el texto/URL actuales.
        const editBtn       = document.createElement('button');
        editBtn.textContent = '✏️ Edit';
        editBtn.className   = 'action-btn edit-btn';
        editBtn.addEventListener('click', () => openEditModal(dbName, originalIndex, entry));
        actions.appendChild(editBtn);

        // Botón de borrar — abre modal de confirmación, no borra directamente.
        const deleteBtn       = document.createElement('button');
        deleteBtn.textContent = '🗑 Delete';
        deleteBtn.className   = 'delete-btn';
        deleteBtn.addEventListener('click', () => openDeleteConfirmModal(dbName, originalIndex, entry));
        actions.appendChild(deleteBtn);

        li.appendChild(actions);

        list.appendChild(li);
    });
}

/**
 * Abre un modal de edición sobre el popup con un <textarea> (preserva
 * saltos de línea, tabulaciones y espacios), un input de URL y la nota.
 * Al guardar persiste los cambios en IndexedDB vía editEntry().
 *
 * @param {string} dbName
 * @param {number} entryIndex
 * @param {{text: string, url: string, favicon: string, note?: string}} entry
 */
function openEditModal(dbName, entryIndex, entry) {
    // Si ya existe uno abierto, cerrarlo antes de crear otro.
    document.querySelector('.edit-modal-backdrop')?.remove();

    const backdrop = document.createElement('div');
    backdrop.className = 'edit-modal-backdrop';

    const modal = document.createElement('div');
    modal.className = 'edit-modal';

    const title = document.createElement('h3');
    title.className   = 'edit-modal-title';
    title.textContent = '✏️ REFORGE ENTRY';
    modal.appendChild(title);

    // Textarea — mantiene \n, espacios y tabulaciones intactos.
    const textLabel = document.createElement('label');
    textLabel.className   = 'edit-modal-label';
    textLabel.textContent = 'Text';
    modal.appendChild(textLabel);

    const textarea = document.createElement('textarea');
    textarea.className = 'edit-modal-textarea';
    textarea.value     = entry.text || '';
    textarea.spellcheck = false;
    modal.appendChild(textarea);

    // Input de URL.
    const urlLabel = document.createElement('label');
    urlLabel.className   = 'edit-modal-label';
    urlLabel.textContent = 'URL';
    modal.appendChild(urlLabel);

    const urlInput = document.createElement('input');
    urlInput.type      = 'url';
    urlInput.className = 'edit-modal-url';
    urlInput.value     = entry.url || '';
    modal.appendChild(urlInput);

    // Nota: por qué se guardó esta entrada.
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

    // Botones.
    const btnRow = document.createElement('div');
    btnRow.className = 'edit-modal-actions';

    const saveBtn       = document.createElement('button');
    saveBtn.textContent = '💾 Save';
    saveBtn.className   = 'action-btn';

    const cancelBtn       = document.createElement('button');
    cancelBtn.textContent = '✖ Cancel';
    cancelBtn.className   = 'delete-btn';

    btnRow.appendChild(saveBtn);
    btnRow.appendChild(cancelBtn);
    modal.appendChild(btnRow);

    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    // Foco inicial al textarea para que el usuario pueda escribir sin clicar.
    textarea.focus();

    const close = () => {
        backdrop.remove();
        document.removeEventListener('keydown', onKey);
    };

    // Esc cierra sin guardar; Ctrl+Enter guarda.
    const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); close(); }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            saveBtn.click();
        }
    };
    document.addEventListener('keydown', onKey);

    // Clic fuera del modal cierra sin guardar.
    backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) close();
    });

    cancelBtn.addEventListener('click', close);

    saveBtn.addEventListener('click', () => {
        // textarea.value es la cadena pura: \n, espacios y tabs se preservan.
        const newText = textarea.value;
        const newUrl  = urlInput.value.trim();
        if (!newText.trim()) {
            alert('Text cannot be empty.');
            return;
        }
        // Evitar dobles guardados mientras la transacción está en vuelo.
        saveBtn.disabled = true;
        editEntry(dbName, entryIndex, newText, newUrl, noteInput.value)
            .then(close)
            .catch((err) => {
                console.error('[DwarfVault] Error saving entry:', err);
                alert('Error saving entry. Please try again.');
                saveBtn.disabled = false;
            });
    });
}

/**
 * Modal de confirmación para borrar una entrada. Muestra un preview de lo
 * que se va a eliminar (índice, dominio, URL y texto) y obliga al usuario
 * a pulsar "Delete" una segunda vez antes de borrar nada.
 *
 * Reutiliza .edit-modal-backdrop / .edit-modal para mantener consistencia
 * visual con el modal de edición.
 *
 * @param {string} dbName
 * @param {number} entryIndex
 * @param {{text: string, url: string, favicon: string}} entry
 */
function openDeleteConfirmModal(dbName, entryIndex, entry) {
    // Si ya existe un modal abierto, cerrarlo antes de crear otro.
    document.querySelector('.edit-modal-backdrop')?.remove();

    const backdrop = document.createElement('div');
    backdrop.className = 'edit-modal-backdrop';

    const modal = document.createElement('div');
    modal.className = 'edit-modal delete-confirm-modal';

    const title = document.createElement('h3');
    title.className   = 'edit-modal-title';
    title.textContent = '💀 CONFIRM DELETE';
    modal.appendChild(title);

    const warning = document.createElement('p');
    warning.className   = 'delete-confirm-warning';
    warning.textContent = 'This action cannot be undone. Press Delete again to confirm.';
    modal.appendChild(warning);

    // ── Preview de la entrada ───────────────────────────────────────────────
    const preview = document.createElement('div');
    preview.className = 'delete-confirm-preview';

    // Cabecera: "Entry #N from "DBName""
    const header = document.createElement('p');
    header.className = 'delete-confirm-header';
    header.textContent =
        `Entry #${entryIndex + 1} from "${DwarfSecurity.sanitizeDbName(dbName)}"`;
    preview.appendChild(header);

    // URL (solo si pasa el filtro de seguridad). Mostramos el hostname para
    // que el usuario reconozca de qué sitio viene la entrada.
    const safeUrl = DwarfSecurity.safeUrlOrEmpty(entry.url);
    if (safeUrl) {
        const urlLine = document.createElement('p');
        urlLine.className = 'delete-confirm-url';
        let host = '';
        try { host = new URL(safeUrl).hostname.replace('www.', ''); } catch { /* noop */ }
        urlLine.textContent = host ? `🔗 ${host}` : `🔗 ${safeUrl}`;
        urlLine.title = safeUrl; // hover muestra la URL completa
        preview.appendChild(urlLine);
    }

    // Texto: truncado a ~240 chars con elipsis. Usamos textContent para
    // evitar XSS y preservar literalmente lo guardado.
    const textBlock = document.createElement('pre');
    textBlock.className = 'delete-confirm-text';
    const fullText  = entry.text || '';
    const truncated = fullText.length > 240
        ? fullText.slice(0, 240) + '…'
        : fullText;
    textBlock.textContent = truncated || '(empty)';
    preview.appendChild(textBlock);

    modal.appendChild(preview);

    // ── Botones ─────────────────────────────────────────────────────────────
    const btnRow = document.createElement('div');
    btnRow.className = 'edit-modal-actions';

    const cancelBtn       = document.createElement('button');
    cancelBtn.textContent = '✖ Cancel';
    cancelBtn.className   = 'action-btn';

    const confirmBtn       = document.createElement('button');
    confirmBtn.textContent = '🗑 Delete';
    confirmBtn.className   = 'delete-btn';

    // Cancel a la izquierda, Delete a la derecha → el destructivo NO es
    // el primer foco/objetivo natural, hay que moverse para llegar a él.
    btnRow.appendChild(cancelBtn);
    btnRow.appendChild(confirmBtn);
    modal.appendChild(btnRow);

    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    // Foco inicial en Cancel — más seguro que enfocar el botón destructivo.
    // Si el usuario pulsa Enter sin querer, NO se borra nada.
    cancelBtn.focus();

    const close = () => {
        backdrop.remove();
        document.removeEventListener('keydown', onKey);
    };

    // Esc cierra sin borrar. Enter en el botón Delete confirma (foco explícito).
    const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); close(); }
    };
    document.addEventListener('keydown', onKey);

    // Clic fuera del modal cancela (mismo comportamiento que el modal de edición).
    backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) close();
    });

    cancelBtn.addEventListener('click', close);

    confirmBtn.addEventListener('click', () => {
        // Evitar dobles clicks mientras la transacción IDB está en vuelo.
        confirmBtn.disabled = true;
        cancelBtn.disabled  = true;
        deleteEntry(dbName, entryIndex);
        close();
    });
}

/**
 * Actualiza una entrada existente preservando el texto exactamente como
 * lo introdujo el usuario (saltos de línea, espacios, tabs).
 *
 * @param {string} dbName
 * @param {number} entryIndex
 * @param {string} newText
 * @param {string} newUrl
 * @param {string} newNote - Vacía → se quita la nota.
 * @returns {Promise<void>}
 */
function editEntry(dbName, entryIndex, newText, newUrl, newNote) {
    return new Promise((resolve, reject) => {
        openDatabase((db) => {
            const store = db.transaction('databases', 'readwrite').objectStore('databases');
            store.get(dbName).onsuccess = (event) => {
                const dbData = event.target.result;
                if (!dbData?.entries?.[entryIndex]) { resolve(); return; }

                const entry = dbData.entries[entryIndex];
                entry.text = newText;
                entry.url  = newUrl;
                const note = DwarfSecurity.sanitizeNote(newNote);
                if (note) entry.note = note;
                else      delete entry.note;

                const req = store.put(dbData);
                req.onsuccess = () => {
                    loadEntries(dbName);
                    chrome.runtime.sendMessage({ action: 'updateContextMenu' });
                    resolve();
                };
                req.onerror = (e) => reject(e.target.error);
            };
        });
    });
}

/**
 * Elimina una entrada específica de una BD.
 *
 * @param {string} dbName
 * @param {number} entryIndex
 */
function deleteEntry(dbName, entryIndex) {
    openDatabase((db) => {
        const store = db.transaction('databases', 'readwrite').objectStore('databases');
        store.get(dbName).onsuccess = (event) => {
            const dbData = event.target.result;
            if (dbData?.entries) {
                dbData.entries.splice(entryIndex, 1);
                store.put(dbData).onsuccess = () => {
                    loadEntries(dbName);
                    chrome.runtime.sendMessage({ action: 'updateContextMenu' });
                };
            }
        };
    });
}

/**
 * Renombra una BD y actualiza las referencias en sus hijas.
 *
 * @param {string} oldName
 * @param {string} newName
 */
function editDatabase(oldName, newName) {
    openDatabase((db) => {
        const store = db.transaction('databases', 'readwrite').objectStore('databases');
        store.get(oldName).onsuccess = (event) => {
            const dbData = event.target.result;
            if (!dbData) return;

            store.getAll().onsuccess = (getAllEvent) => {
                const childDbs = getAllEvent.target.result.filter(d => d.parentDatabase === oldName);
                store.delete(oldName).onsuccess = () => {
                    dbData.name = newName;
                    store.add(dbData).onsuccess = () => {
                        childDbs.forEach(child => {
                            child.parentDatabase = newName;
                            store.put(child);
                        });
                        openDatabase(loadDatabases);
                        chrome.runtime.sendMessage({ action: 'updateContextMenu' });
                    };
                };
            };
        };
    });
}

/**
 * Elimina una BD y todas sus hijas.
 *
 * @param {string} dbName
 */
function deleteDatabase(dbName) {
    openDatabase((db) => {
        const store = db.transaction('databases', 'readwrite').objectStore('databases');
        store.getAll().onsuccess = (event) => {
            const children = event.target.result.filter(d => d.parentDatabase === dbName);
            const deletedNames = new Set([dbName, ...children.map(c => c.name)]);
            children.forEach(child => store.delete(child.name));
            store.delete(dbName).onsuccess = () => {
                // Si la BD recordada quedó huérfana, limpiar el puntero para que
                // la próxima apertura no intente seleccionar una tabla borrada.
                chrome.storage.local.get('dbName', ({ dbName: remembered }) => {
                    if (remembered && deletedNames.has(remembered)) {
                        chrome.storage.local.set({ dbName: null });
                    }
                });
                openDatabase(loadDatabases);
                chrome.runtime.sendMessage({ action: 'updateContextMenu' });
            };
        };
    });
}

// ── Exportar CSV ──────────────────────────────────────────────────────────────

/**
 * Exporta la BD seleccionada como archivo CSV.
 */
function exportDataAsCSV() {
    const dbName = document.getElementById('databaseSelect').value;
    if (!dbName) { alert('Please select a database first.'); return; }

    openDatabase((db) => {
        const store = db.transaction('databases', 'readonly').objectStore('databases');
        store.get(dbName).onsuccess = (event) => {
            const dbData = event.target.result;
            if (!dbData?.entries?.length) {
                alert('No entries to export.');
                return;
            }

            // BOM + separador según idioma → Excel lo abre en columnas y con tildes.
            const csv = DwarfImport.entriesToCsv(dbData.entries, DwarfImport.csvDelimiterForLocale(navigator.language));
            downloadBlob(
                new Blob([csv], { type: 'text/csv;charset=utf-8;' }),
                `${dbName}.csv`
            );
        };
    });
}

// ── Exportar JSON (padre + hijas) ─────────────────────────────────────────────

/**
 * Exporta la BD padre seleccionada junto a todas sus hijas en JSON.
 */
function exportParentDatabase() {
    const dbName = document.getElementById('databaseSelect').value;
    if (!dbName) { alert('Please select a database first.'); return; }

    openDatabase((db) => {
        const store = db.transaction('databases', 'readonly').objectStore('databases');
        store.getAll().onsuccess = (event) => {
            const all        = event.target.result;
            const selectedDb = all.find(d => d.name === dbName);

            if (!selectedDb) { alert('Database not found.'); return; }
            if (selectedDb.parentDatabase) {
                alert('Please select a PARENT database.\nThis is a child database.');
                return;
            }

            const childDbs = all.filter(d => d.parentDatabase === dbName);
            const data     = {
                version:         '1.0',
                exportDate:      new Date().toISOString(),
                parentDatabase:  selectedDb,
                childDatabases:  childDbs
            };

            downloadBlob(
                new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
                `${dbName}_complete.json`
            );

            const total = selectedDb.entries.length +
                childDbs.reduce((s, c) => s + c.entries.length, 0);
            alert(
                `✅ Exported!\n\n` +
                `📁 Parent: ${dbName}\n` +
                `📂 Children: ${childDbs.length}\n` +
                `📜 Total entries: ${total}`
            );
        };
    });
}

// ── Exportar Excel (.xlsx) ────────────────────────────────────────────────────

async function downloadXlsx(records, filename) {
    try {
        const { bytes, truncated } = await DwarfXlsx.buildXlsx(DwarfImport.recordsToSheets(records));
        downloadBlob(new Blob([bytes], { type: DwarfXlsx.MIME }), filename);
        if (truncated) {
            alert(`⚠️ ${truncated} cell(s) were cut to Excel's ${DwarfXlsx.MAX_CELL_CHARS}-character limit.`);
        }
    } catch (e) {
        console.error('[DwarfVault] Excel export failed:', e);
        alert('Error exporting to Excel.');
    }
}

/** Exporta la BD seleccionada como libro de Excel de una hoja. */
function exportDataAsXlsx() {
    const dbName = document.getElementById('databaseSelect').value;
    if (!dbName) { alert('Please select a database first.'); return; }

    getAllDatabases((all) => {
        const record = all.find(d => d.name === dbName);
        if (!record?.entries?.length) { alert('No entries to export.'); return; }
        downloadXlsx([record], `${dbName}.xlsx`);
    });
}

/**
 * Exporta el vault completo (padre + hijas) como un libro con una hoja por
 * tabla. Si está seleccionada una hija, exporta el vault de su padre.
 */
function exportVaultAsXlsx() {
    const dbName = document.getElementById('databaseSelect').value;
    if (!dbName) { alert('Please select a database first.'); return; }

    getAllDatabases((all) => {
        const selected = all.find(d => d.name === dbName);
        if (!selected) { alert('Database not found.'); return; }
        const parentName = selected.parentDatabase || selected.name;
        const parent     = all.find(d => d.name === parentName);
        if (!parent) { alert('Database not found.'); return; }
        downloadXlsx([parent, ...all.filter(d => d.parentDatabase === parentName)], `${parentName}_vault.xlsx`);
    });
}

// ── Importar (JSON padre + hijas / CSV) ──────────────────────────────────────
// Qué se escribe lo decide DwarfImport (importPlanner.js, compartido con la
// vista corporate). Regla: nada existente se pisa sin que el usuario lo pida.

/** @param {function(Array): void} callback - todos los registros del store */
function getAllDatabases(callback) {
    openDatabase((db) => {
        db.transaction('databases', 'readonly').objectStore('databases')
            .getAll().onsuccess = (e) => callback(e.target.result || []);
    });
}

/** Tras importar: deja seleccionada la BD nueva y refresca popup + menú. */
function showImportedDatabase(name) {
    chrome.storage.local.set({ dbName: name }, () => {
        openDatabase(loadDatabases);
        chrome.runtime.sendMessage({ action: 'updateContextMenu' });
    });
}

/**
 * Importa una estructura padre + hijas desde un archivo JSON exportado
 * por DwarfVault. Si el padre ya existe se ofrece sobrescribirlo o
 * renombrar; las hijas que choquen con otras BDs se renombran solas.
 *
 * @param {Object} rawImport
 */
function importParentDatabase(rawImport) {
    // Validar y sanear: nombres, URLs y favicons de todas las entries se
    // filtran aquí antes de tocar IndexedDB. Cualquier esquema javascript:/
    // data:text/html que viniese en el JSON se convierte en cadena vacía.
    const importData = DwarfSecurity.sanitizeImportData(rawImport);
    if (!importData) {
        alert('Invalid file format. Please select a valid DwarfVault export file.');
        return;
    }
    const oldName = importData.parentDatabase.name;

    // Escritura atómica: si algo falla no queda un vault a medias.
    const executeImport = (plan) => {
        openDatabase((db) => {
            const tx    = db.transaction('databases', 'readwrite');
            const store = tx.objectStore('databases');

            tx.oncomplete = () => {
                const total = plan.records.reduce((s, r) => s + r.entries.length, 0);
                const renamedMsg = plan.renamed.length
                    ? `\n\n✏️ Renamed (name already in use):\n` +
                      plan.renamed.map(r => `- ${r.from} → ${r.to}`).join('\n')
                    : '';
                alert(
                    `✅ Import successful!\n\n` +
                    `📁 Parent: ${plan.parentName}\n` +
                    `📂 Children: ${plan.records.length - 1}\n` +
                    `📜 Total entries: ${total}` + renamedMsg
                );
                showImportedDatabase(plan.parentName);
            };
            tx.onerror = () => alert('Error importing database.');

            plan.records.forEach(r => store.add(r));
        });
    };

    const planAndImport = (existing, name) => {
        const plan = DwarfImport.planFullImport(existing, importData, name);
        if (!plan.ok) { alert(`Import cancelled: ${plan.error}.`); return; }
        executeImport(plan);
    };

    getAllDatabases((all) => {
        if (!all.some(d => d.name === oldName)) { planAndImport(all, oldName); return; }

        const overwrite = confirm(
            `"${oldName}" already exists.\n\n` +
            `OK = Overwrite it ⚠️ (deletes "${oldName}" and its children)\n` +
            `Cancel = Import with a new name`
        );

        if (overwrite) {
            const doomed = all.filter(d => d.name === oldName || d.parentDatabase === oldName);
            openDatabase((db) => {
                const delTx    = db.transaction('databases', 'readwrite');
                const delStore = delTx.objectStore('databases');
                doomed.forEach(d => delStore.delete(d.name));
                delTx.oncomplete = () => planAndImport(all.filter(d => !doomed.includes(d)), oldName);
                delTx.onerror    = () => alert('Error deleting existing database.');
            });
            return;
        }

        const rawNew  = prompt(
            'Enter a new name for the imported database:',
            DwarfImport.uniqueName(all.map(d => d.name), `${oldName}_imported`)
        );
        const trimmed = DwarfSecurity.sanitizeDbName(rawNew);
        if (!trimmed) { alert('Import cancelled.'); return; }
        planAndImport(all, trimmed);
    });
}

/**
 * Lee el archivo (CSV o Excel) y pregunta el destino (tabla sola, hija de un
 * padre, o añadir/reemplazar la BD seleccionada) antes de escribir nada.
 *
 * @param {File} file
 */
async function processImportFile(file) {
    let tables;
    try {
        tables = await DwarfImport.readImportFile(file);
    } catch (e) {
        console.error('[DwarfVault] Import failed:', e);
        alert('Could not read the file. Is it a valid CSV or Excel (.xlsx) file?');
        return;
    }

    // Cada fila se pasa por sanitizeEntry: URL y favicon con esquemas
    // peligrosos (javascript:, data:text/html, file:, blob:...) se neutralizan
    // a cadena vacía. Las filas sin texto se descartan.
    tables = tables
        .map(t => ({
            name:    DwarfSecurity.sanitizeDbName(t.name) || 'Imported',
            entries: t.entries.map(DwarfSecurity.sanitizeEntry).filter(Boolean),
        }))
        .filter(t => t.entries.length > 0);
    if (tables.length === 0) {
        alert('No valid entries found in the file.');
        return;
    }

    getAllDatabases((all) => {
        const currentSheet = document.getElementById('databaseSelect').value;
        const current      = all.find(d => d.name === currentSheet);

        DwarfImportDialog.open({
            tables,
            takenNames:    all.map(d => d.name),
            parents:       all.filter(d => !d.parentDatabase).map(d => d.name),
            currentParent: current ? (current.parentDatabase || current.name) : '',
            currentSheet:  current ? current.name : '',
            onSubmit:      (choice) => new Promise((resolve) => {
                const plan = DwarfImport.planCsvImport(all, tables[choice.table].entries, {
                    ...choice, name: DwarfSecurity.sanitizeDbName(choice.name),
                });
                if (!plan.ok) { alert(plan.error); resolve(false); return; }
                if (choice.mode === 'replace' && !confirm(
                    `Replace ALL ${current.entries.length} entries of "${current.name}"?`
                )) { resolve(false); return; }

                openDatabase((db) => {
                    const tx = db.transaction('databases', 'readwrite');
                    tx.objectStore('databases').put(plan.record);
                    tx.oncomplete = () => {
                        resolve();
                        showImportedDatabase(plan.record.name);
                    };
                    tx.onerror = () => { alert('Error importing file.'); resolve(false); };
                });
            }),
        });
    });
}

// ── Utilidades ────────────────────────────────────────────────────────────────

/**
 * Actualiza el aspecto visual del botón ⛓ LINK según si está activo o no.
 * Activo  → verde + texto "LINKED ✓"
 * Inactivo → marrón base + texto "LINK"
 *
 * @param {HTMLElement} btn
 * @param {boolean}     linked
 */
function setLinkButtonState(btn, linked) {
    if (linked) {
        btn.classList.add('link-btn-active');
        btn.textContent = '⛓️ LINKED ✓ — Favorites & Links in sync';
    } else {
        btn.classList.remove('link-btn-active');
        btn.textContent = '⛓️ LINK — Sync Favorites & Links';
    }
}

/**
 * Descarga un Blob como archivo en el navegador.
 *
 * @param {Blob}   blob
 * @param {string} filename
 */
function downloadBlob(blob, filename) {
    const url  = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href     = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
