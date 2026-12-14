// ── Picking Mode: 'product' (GT) or 'order' (SV) ──
let pickingMode = null; // auto-detected
let availableModes = [];
let selectedRuta = null;
let selectedRoutePlanId = null; // for order mode (ID_RoutePlan)
let rutasCache = [];
let pickersCache = [];
let currentUser = null;
let sortMode = 'prioridad'; // 'prioridad' (default) | 'antiguedad' | 'avance'
let assigningProduct = null;
let assigningPedido = null;
let assigningLineas = null;
let refreshInterval = null;
let pendingIniciarRuta = null;
let timerInterval = null;

async function init() {
    await detectMode();
    await loadRutas();
    if (typeof cargarRetira === 'function') await cargarRetira();   // cliente retira (solo centros con CentroClienteRetira)
    refreshInterval = setInterval(refreshData, 30000);
    timerInterval = setInterval(updateTimers, 1000);
}

// ── Mode Detection ──

async function detectMode() {
    try {
        const res = await fetch('/api/auth/me');
        if (!res.ok) return;
        const user = await res.json();
        currentUser = user;

        // Modalidad determinada por el CENTRO seleccionado (fallback: por país)
        const pais = user.selectedPais || 'GT';
        const modo = user.selectedModo || (['SV', 'HN'].includes(pais) ? 'order' : 'product');
        pickingMode = modo === 'order' ? 'order' : 'product';

        // Show centro name in navbar
        if (user.selectedCentroNombre) {
            const navInfo = document.querySelector('.nav-info');
            if (navInfo) {
                const badge = document.createElement('span');
                badge.className = 'centro-badge';
                badge.innerHTML = `<i class="bi bi-building"></i> ${user.selectedCentroNombre} <a href="/select-centro?change" style="color:var(--primary);margin-left:0.3rem;font-size:0.7rem" title="Cambiar centro"><i class="bi bi-arrow-repeat"></i></a>`;
                navInfo.insertBefore(badge, navInfo.firstChild);
            }
        }

        updateUIForMode();
    } catch (err) {
        console.error('Error detecting mode:', err);
        pickingMode = 'product';
    }
}

// Nombre completo del país a partir del código
function nombrePais(codigo) {
    return ({ GT: 'Guatemala', SV: 'El Salvador', HN: 'Honduras' })[codigo] || codigo || '';
}

function updateUIForMode() {
    const brand = document.querySelector('.brand span');
    if (brand) {
        brand.textContent = pickingMode === 'product' ? 'Picking por Producto' : 'Picking por Pedido';
    }
    // El selector de ordenamiento solo aplica al modo pedido (order)
    const sortBox = document.getElementById('sortRutas');
    if (sortBox) sortBox.style.display = pickingMode === 'order' ? '' : 'none';
}

// Cambia el criterio de ordenamiento del panel izquierdo y re-renderiza
function setSortMode(mode) {
    sortMode = mode;
    document.querySelectorAll('#sortRutas .sort-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.sort === mode);
    });
    const q = document.getElementById('searchRutas');
    filterRutas(q ? q.value : '');
}

// ══════════════════════════════════════════
// ── Rutas List (shared, mode-aware)
// ══════════════════════════════════════════

async function loadRutas() {
    try {
        const url = pickingMode === 'order' ? '/api/order/rutas' : '/api/rutas';
        const res = await fetch(url);
        rutasCache = await res.json();
        renderRutasList(rutasCache);
    } catch (err) {
        console.error('Error loading rutas:', err);
    }
}

function filterRutas(query) {
    if (!query) { renderRutasList(rutasCache); return; }
    const q = query.toLowerCase();
    const filtered = rutasCache.filter(r =>
        r.RouteNumber.toString().includes(q) ||
        (r.RouteName && r.RouteName.toLowerCase().includes(q))
    );
    renderRutasList(filtered);
}

function renderRutasList(rutas) {
    const list = document.getElementById('rutasList');
    document.getElementById('rutasCount').textContent = rutasCache.length;

    if (pickingMode === 'order') {
        const estadoRank = e => e === 'Iniciado' ? 0 : e === 'Pendiente' ? 1 : 2;
        const tOpen = r => { const t = r.FechaInicio || r.FechaPlanificacion; return t ? Date.now() - new Date(t).getTime() : 0; };
        const pctAvance = r => r.TotalPedidos > 0 ? (r.PedidosFinalizados / r.TotalPedidos) : 0;
        // Orden por defecto (rutas sin prioridad y desempate): alarma → estado → tiempo/fecha
        const grupoDefault = (a, b) => {
            const aa = rutaOrderAlarma(a), ab = rutaOrderAlarma(b);
            if (aa !== ab) return aa ? -1 : 1;
            const ra = estadoRank(a.Estado), rb = estadoRank(b.Estado);
            if (ra !== rb) return ra - rb;
            if (a.Estado === 'Iniciado') return tOpen(b) - tOpen(a);
            return new Date(b.FechaPlanificacion) - new Date(a.FechaPlanificacion);
        };
        const ordenadas = [...rutas].sort((a, b) => {
            if (sortMode === 'prioridad') {
                // La prioridad manual manda por encima de TODO, incluidas las alarmas.
                // Solo cuenta en rutas no finalizadas con prioridad; el resto va por defecto.
                const pv = r => (r.Estado !== 'Finalizado' && r.Prioridad != null) ? r.Prioridad : Infinity;
                const pa = pv(a), pb = pv(b);
                if (pa !== pb) return pa - pb; // menor número primero; sin prioridad al final
                return grupoDefault(a, b);
            }
            // Antigüedad / Avance: alarma arriba, luego estado, luego criterio elegido
            const aa = rutaOrderAlarma(a), ab = rutaOrderAlarma(b);
            if (aa !== ab) return aa ? -1 : 1;
            const ra = estadoRank(a.Estado), rb = estadoRank(b.Estado);
            if (ra !== rb) return ra - rb;
            if (sortMode === 'antiguedad') {
                const d = tOpen(b) - tOpen(a); if (d) return d;         // más tiempo abierta primero
            } else if (sortMode === 'avance') {
                const d = pctAvance(b) - pctAvance(a); if (d) return d;  // mayor avance primero
            }
            if (a.Estado === 'Iniciado') return tOpen(b) - tOpen(a);
            return new Date(b.FechaPlanificacion) - new Date(a.FechaPlanificacion);
        });
        list.innerHTML = ordenadas.map(r => renderRutaCardOrder(r)).join('');
    } else {
        list.innerHTML = rutas.map(r => renderRutaCardProduct(r)).join('');
    }
}

// Alarma a nivel RUTA: ruta iniciada sin ningún pick en la última hora
function rutaOrderAlarma(r) {
    if (r.Estado !== 'Iniciado') return false;
    const ref = r.UltimaTransaccion || r.FechaInicio;
    if (!ref) return false;
    return (Date.now() - new Date(ref).getTime()) > 60 * 60 * 1000;
}

// ── Priorización inline (solo HUB Escuintla, rutas pendientes) ──
const CENTRO_ESCUINTLA = 3;

// La ruta admite mostrar/ordenar por prioridad (Escuintla, pendiente o iniciada)
function esRutaPriorizable(r) {
    return r.ID_Centro === CENTRO_ESCUINTLA &&
           (r.Estado === 'Pendiente' || r.Estado === 'Iniciado');
}

// El usuario puede EDITAR la prioridad (permiso 'priorizacion' o Admin)
function puedeEditarPrioridad() {
    if (!currentUser) return false;
    return currentUser.rol === 'Admin' ||
           (Array.isArray(currentUser.permisos) && currentUser.permisos.includes('priorizacion'));
}

function renderPrioridadControl(r) {
    if (!esRutaPriorizable(r)) return '';
    const val = (r.Prioridad !== null && r.Prioridad !== undefined) ? r.Prioridad : '';
    if (puedeEditarPrioridad()) {
        return `
        <div class="prio-editor" onclick="event.stopPropagation()">
            <span class="prio-label"><i class="bi bi-sort-numeric-down"></i> Prioridad</span>
            <input type="number" min="1" step="1" class="prio-input" value="${val}"
                   placeholder="—" title="Establecer prioridad (1 = primero)"
                   onclick="event.stopPropagation()"
                   onchange="setPrioridad(${r.ID_RoutePlan}, this.value)">
        </div>`;
    }
    // Solo lectura: badge con la prioridad asignada
    if (val === '') return '';
    return `<div class="prio-view"><span class="prio-badge">P${val}</span></div>`;
}

async function setPrioridad(idRoutePlan, value) {
    try {
        const res = await fetch('/api/order/priorizacion/set', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id_routePlan: idRoutePlan, prioridad: value })
        });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            alert(err.error || 'No se pudo guardar la prioridad');
            return;
        }
        // Recarga del servidor: las prioridades se renumeran a 1..N contiguas
        await loadRutas();
    } catch (e) {
        console.error('setPrioridad error:', e);
        alert('Error de red al guardar la prioridad');
    }
}

function renderRutaCardProduct(r) {
    const pct = r.TotalProductos > 0
        ? Math.round((r.ProductosFinalizados / r.TotalProductos) * 100) : 0;
    const estado = r.Estado || 'Pendiente';
    const estadoCss = estado.replace(' ', '');
    return `
    <div class="ruta-card estado-${estadoCss} ${selectedRuta === r.RouteNumber ? 'active' : ''}"
         onclick="selectRuta(${r.RouteNumber})">
        <div class="ruta-date">${formatDate(r.FechaPlanificacion)}</div>
        <div class="ruta-number"><i class="bi bi-signpost-split"></i> #${r.RouteNumber}</div>
        <div class="ruta-name">${r.RouteName || ''}</div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:0.4rem">
            <span class="estado estado-${estadoCss}">${estado}</span>
            <span style="font-size:0.75rem;color:#888">${r.TotalProductos > 0 ? r.ProductosFinalizados + '/' + r.TotalProductos + ' prod. — ' + pct + '%' : 'Sin productos'}</span>
        </div>
        ${r.TotalProductos > 0 ? `<div class="progress-bar-custom" style="margin-top:0.3rem">
            <div class="fill" style="width:${pct}%"></div>
        </div>` : ''}
    </div>`;
}

function renderRutaCardOrder(r) {
    const pct = r.TotalPedidos > 0
        ? Math.round((r.PedidosFinalizados / r.TotalPedidos) * 100) : 0;
    const estado = r.Estado || 'Pendiente';
    const estadoCss = estado.replace(' ', '');
    const alarma = rutaOrderAlarma(r);
    return `
    <div class="ruta-card estado-${estadoCss} ${selectedRoutePlanId === r.ID_RoutePlan ? 'active' : ''}${alarma ? ' alarma' : ''}"
         onclick="selectRutaOrder(${r.ID_RoutePlan}, ${r.RouteNumber})">
        ${alarma ? `<div class="ruta-alarma"><i class="bi bi-exclamation-triangle-fill"></i> ALARMA · sin pick +1h</div>` : ''}
        <div class="ruta-date">${formatDate(r.FechaPlanificacion)}</div>
        <div class="ruta-number"><i class="bi bi-signpost-split"></i> #${r.RouteNumber}</div>
        <div class="ruta-name">${r.RouteName || ''}</div>
        ${r.Pais ? `<span style="font-size:0.65rem;background:rgba(212,168,38,0.2);color:#b8941f;padding:0.1rem 0.4rem;border-radius:3px;font-weight:600">${nombrePais(r.Pais)}</span>` : ''}
        ${renderPrioridadControl(r)}
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:0.4rem">
            <span class="estado estado-${estadoCss}">${estado}</span>
            <span style="font-size:0.75rem;color:#888">${r.TotalPedidos > 0 ? r.PedidosFinalizados + '/' + r.TotalPedidos + ' pedidos — ' + pct + '%' : 'Sin pedidos'}</span>
        </div>
        ${r.TotalPedidos > 0 ? `<div class="progress-bar-custom" style="margin-top:0.3rem">
            <div class="fill" style="width:${pct}%"></div>
        </div>` : ''}
    </div>`;
}

// ══════════════════════════════════════════
// ── Product Mode (GT) - existing logic
// ══════════════════════════════════════════

async function selectRuta(routeNumber) {
    if (pickingMode === 'order') return; // should not happen
    try {
        selectedRuta = routeNumber;
        selectedRoutePlanId = null;
        const [productosRes, resumenRes] = await Promise.all([
            fetch(`/api/rutas/${routeNumber}/productos`),
            fetch(`/api/rutas/${routeNumber}/resumen`)
        ]);
        const productos = await productosRes.json();
        const resumen = await resumenRes.json();
        const ruta = rutasCache.find(r => r.RouteNumber === routeNumber) || {};

        renderRutasList(
            document.getElementById('searchRutas').value
                ? rutasCache.filter(r => r.RouteNumber.toString().includes(document.getElementById('searchRutas').value))
                : rutasCache
        );
        renderDetalle(routeNumber, ruta, productos, resumen);
    } catch (err) {
        console.error('Error selecting ruta:', err);
    }
}

function renderDetalle(routeNumber, ruta, productos, resumen) {
    const panel = document.getElementById('panelDetalle');
    const completados = resumen.ProductosFinalizados || 0;
    const total = resumen.TotalProductos || 0;
    const pct = total > 0 ? Math.round((completados / total) * 100) : 0;
    const estado = ruta.Estado || 'Pendiente';
    const estadoCss = estado.replace(' ', '');

    let actionBtn = '';
    if (estado === 'Pendiente') {
        actionBtn = `<button class="btn-iniciar" onclick="iniciarRuta(${routeNumber})">
            <i class="bi bi-play-circle"></i> Iniciar Ruta</button>`;
    } else if (estado === 'Iniciado') {
        actionBtn = `<button class="btn-finalizar" onclick="finalizarRuta(${routeNumber})">
            <i class="bi bi-check-circle"></i> Finalizar Ruta</button>`;
    }

    panel.innerHTML = `
        <div class="resumen-card">
            <div class="resumen-header">
                <h5><i class="bi bi-info-circle"></i> Ruta #${routeNumber}</h5>
                ${actionBtn}
            </div>
            <div class="resumen-grid">
                <div class="resumen-field">
                    <label>Nombre</label>
                    <div class="value">${ruta.RouteName || '-'}</div>
                </div>
                <div class="resumen-field">
                    <label>Estado</label>
                    <div><span class="estado estado-${estadoCss}">${estado}</span></div>
                </div>
                <div class="resumen-field">
                    <label>Planificacion</label>
                    <div class="value">${formatDate(ruta.FechaPlanificacion)}</div>
                </div>
                <div class="resumen-field">
                    <label>Almacen</label>
                    <div class="value">${ruta.AlmacenOrigen || '-'}</div>
                </div>
                ${ruta.CarrilNombre ? `<div class="resumen-field">
                    <label>Carril</label>
                    <div class="value" style="color:#1565c0;font-weight:600"><i class="bi bi-signpost-2"></i> ${ruta.CarrilNombre}</div>
                </div>` : ''}
            </div>
            ${estado === 'Iniciado' && ruta.FechaInicio ? `
            <div class="timer-route">
                <i class="bi bi-stopwatch"></i> Tiempo abierta: <span class="timer-value" data-timer-start="${ruta.FechaInicio}">${formatElapsed(ruta.FechaInicio)}</span>
            </div>` : ''}
            ${estado === 'Finalizado' && ruta.FechaInicio && ruta.FechaFin ? `
            <div class="timer-route finalizado">
                <i class="bi bi-stopwatch"></i> Duración: <span class="timer-value" data-timer-start="${ruta.FechaInicio}" data-timer-end="${ruta.FechaFin}">${formatElapsed(ruta.FechaInicio, ruta.FechaFin)}</span>
            </div>` : ''}
            ${total > 0 ? `
            <div class="progress-bar-custom" style="margin-top:1rem">
                <div class="fill" style="width:${pct}%"></div>
            </div>
            <div style="text-align:right;font-size:0.8rem;color:#888;margin-top:0.3rem">${completados}/${total} productos — ${pct}%</div>` : ''}
        </div>

        <div class="kpi-row">
            <div class="kpi-card">
                <div class="kpi-value"><span class="kpi-done">${resumen.ProductosFinalizados || 0}</span><span class="kpi-sep">/${resumen.TotalProductos || 0}</span></div>
                <div class="kpi-label">Productos</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-value"><span class="kpi-done">${resumen.ArticulosPickeados || 0}</span><span class="kpi-sep">/${resumen.TotalArticulos || 0}</span></div>
                <div class="kpi-label">Articulos</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-value" style="color:var(--success)">${formatEntero(resumen.PesoPickeado || 0)}<span class="kpi-sep">/${formatEntero(resumen.PesoTotal || 0)}</span></div>
                <div class="kpi-label">Kg Totales</div>
            </div>
        </div>

        <div class="pedidos-header">
            <i class="bi bi-box-seam"></i>
            <h6>Productos</h6>
            <span class="badge-count">${total}</span>
        </div>

        <div id="productosList">
            ${productos.map(p => renderProducto(routeNumber, p)).join('')}
        </div>
    `;
}

function renderProducto(routeNumber, p) {
    const estadoClean = (p.Estado || 'Pendiente').replace(' ', '');
    const isFinalizado = p.Estado === 'Finalizado';

    const pickerHtml = p.PickerNombre
        ? `<div class="pedido-picker asignado"><i class="bi bi-check"></i> ${p.PickerNombre}</div>`
        : `<div class="pedido-picker sin-asignar"><i class="bi bi-exclamation-triangle"></i> Sin asignar</div>`;

    let buttonsHtml = '';
    if (!isFinalizado && !p.PickerNombre) {
        buttonsHtml = `
            <button class="btn-action btn-asignar" onclick="openPickerModal(${routeNumber}, '${esc(p.Product)}')" title="Asignar operario">
                <i class="bi bi-person-plus"></i></button>`;
    } else if (!isFinalizado) {
        buttonsHtml = `
            <button class="btn-action btn-reasignar" onclick="openPickerModal(${routeNumber}, '${esc(p.Product)}', true)" title="Reasignar">
                <i class="bi bi-person-gear"></i></button>
            <button class="btn-action btn-cerrar-pedido" onclick="cerrarProducto(${routeNumber}, '${esc(p.Product)}')" title="Cerrar producto">
                <i class="bi bi-x-circle"></i></button>`;
    }

    return `
        <div class="pedido-card estado-${estadoClean}">
            <div class="pedido-header">
                <div class="pedido-info">
                    <div class="pedido-doc">${p.Product} <span class="estado estado-${estadoClean}" style="font-size:0.7rem">${p.Estado || 'Pendiente'}</span></div>
                    <div class="pedido-meta" style="font-weight:600">${p.ProductName || ''}</div>
                    <div class="pedido-meta">${p.TotalArticulo || 0} articulos | ${formatNumber(p.PesoTotal || 0)} kg</div>
                    ${pickerHtml}
                    ${p.FechaAsignacion ? `<div class="timer-item${isFinalizado ? ' finalizado' : ''}">
                        <i class="bi bi-clock"></i> ${isFinalizado ? 'Duración' : 'Asignado hace'}: <span data-timer-start="${p.FechaAsignacion}"${p.FechaFin ? ` data-timer-end="${p.FechaFin}"` : ''}>${formatElapsed(p.FechaAsignacion, p.FechaFin || null)}</span>
                    </div>` : ''}
                </div>
                <div class="pedido-actions">${buttonsHtml}</div>
            </div>
        </div>
    `;
}

async function iniciarRuta(routeNumber) {
    pendingIniciarRuta = { routeNumber, mode: 'product' };
    try {
        const res = await fetch('/api/carriles');
        const carriles = await res.json();
        if (carriles.length > 0) {
            document.getElementById('carrilModal').style.display = 'flex';
            document.getElementById('carrilList').innerHTML = carriles.map(c => `
                <div class="picker-item" onclick="selectCarrilAndStart(${c.ID_Carril})" style="cursor:pointer;padding:0.8rem 1rem;border:1px solid #e0e0e0;border-left:4px solid #d4a826;border-radius:8px;margin-bottom:0.5rem;transition:background 0.15s">
                    <div style="font-weight:700"><i class="bi bi-signpost-2"></i> ${c.Nombre}</div>
                </div>
            `).join('');
            return;
        }
    } catch (err) {
        console.error('Error loading carriles:', err);
    }
    await doIniciarRuta(routeNumber, null);
}

async function finalizarRuta(routeNumber) {
    if (!confirm('Finalizar esta ruta completa? Todos los productos y tareas pendientes se marcaran como finalizados.')) return;
    try {
        const res = await fetch(`/api/rutas/${routeNumber}/finalizar`, { method: 'POST' });
        if (!res.ok) { const d = await res.json(); alert(d.error); return; }
        await loadRutas();
        await selectRuta(routeNumber);
    } catch (err) {
        alert('Error al finalizar ruta');
    }
}

async function doIniciarRuta(routeNumber, idCarril) {
    try {
        const body = idCarril ? { idCarril } : {};
        const res = await fetch(`/api/rutas/${routeNumber}/iniciar`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        if (!res.ok) { const d = await res.json(); alert(d.error); return; }
        await loadRutas();
        await selectRuta(routeNumber);
    } catch (err) {
        alert('Error al iniciar ruta');
    }
}

async function cerrarProducto(routeNumber, product) {
    if (!confirm('Cerrar este producto? Se marcaran todas sus tareas como finalizadas.')) return;
    try {
        const res = await fetch('/api/productos/cerrar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ routeNumber: routeNumber.toString(), product })
        });
        if (!res.ok) { const d = await res.json(); alert(d.error); return; }
        await loadRutas();
        await selectRuta(routeNumber);
    } catch (err) {
        alert('Error al cerrar producto');
    }
}

// ══════════════════════════════════════════
// ── Order Mode (SV) - picking by pedido
// ══════════════════════════════════════════

async function selectRutaOrder(idRoutePlan, routeNumber) {
    try {
        selectedRoutePlanId = idRoutePlan;
        selectedRuta = null;
        if (typeof selectedRetiraId !== 'undefined' && selectedRetiraId) { selectedRetiraId = null; renderRetiraList(); }
        const [pedidosRes, resumenRes, pickersRes] = await Promise.all([
            fetch(`/api/order/rutas/${idRoutePlan}/pedidos`),
            fetch(`/api/order/rutas/${idRoutePlan}/resumen`),
            fetch(`/api/order/pickers-activos`)
        ]);
        const pedidos = await pedidosRes.json();
        const resumen = await resumenRes.json();
        const pickers = await pickersRes.json();
        const ruta = rutasCache.find(r => r.ID_RoutePlan === idRoutePlan) || {};

        renderRutasList(
            document.getElementById('searchRutas').value
                ? rutasCache.filter(r => r.RouteNumber.toString().includes(document.getElementById('searchRutas').value))
                : rutasCache
        );
        renderDetalleOrder(idRoutePlan, routeNumber, ruta, pedidos, resumen, pickers);
    } catch (err) {
        console.error('Error selecting order ruta:', err);
    }
}

// Panel de pickers activos (general del CEDI). Si el centro tiene cliente retira, cada
// operario muestra su carga en los dos flujos ("1 retira · 4 tareas ruta").
function renderPickersPanel(pickers) {
    const now = Date.now();
    const minDesde = (t) => t ? Math.floor((now - new Date(t).getTime()) / 60000) : null;
    const fmtMin = (m) => m === null ? 'sin actividad' : (m < 60 ? `${m} min` : `${Math.floor(m/60)}h ${m%60}m`);
    if (!pickers || !pickers.length) return '';
    return `
        <div class="pickers-panel">
            <div class="pickers-title"><i class="bi bi-people-fill"></i> Pickers activos <span class="badge-count">${pickers.length}</span></div>
            <div class="pickers-list">
                ${pickers.map(pk => {
                    const m = minDesde(pk.UltimaTransaccion);
                    const stale = m !== null && m >= 60;
                    const retira = pk.PedidosRetira ? `<span class="tag-cr">${pk.PedidosRetira} retira</span> ` : '';
                    const ruta = pk.TareasPendientes
                        ? `${pk.TareasPendientes} tarea${pk.TareasPendientes == 1 ? '' : 's'}${pk.RutasActivas ? ` · ${pk.RutasActivas} ruta${pk.RutasActivas == 1 ? '' : 's'}` : ''}`
                        : '';
                    return `<div class="picker-chip${stale ? ' stale' : ''}">
                        <div class="pk-name"><i class="bi bi-person-fill"></i> ${pk.OperarioNombre}</div>
                        <div class="pk-meta">
                            <span class="pk-tasks">${retira}${ruta}</span>
                            <span class="pk-time${stale ? ' stale' : ''}"><i class="bi bi-clock-history"></i> ${m === null ? 'sin actividad' : 'hace ' + fmtMin(m)}</span>
                        </div>
                    </div>`;
                }).join('')}
            </div>
        </div>`;
}

function renderDetalleOrder(idRoutePlan, routeNumber, ruta, pedidos, resumen, pickers) {
    const panel = document.getElementById('panelDetalle');

    const pickersHtml = renderPickersPanel(pickers);

    const completados = resumen.PedidosFinalizados || 0;
    const total = resumen.TotalPedidos || 0;
    const pct = total > 0 ? Math.round((completados / total) * 100) : 0;
    const estado = ruta.Estado || 'Pendiente';
    const estadoCss = estado.replace(' ', '');

    let actionBtn = '';
    if (estado === 'Pendiente') {
        actionBtn = `<button class="btn-iniciar" onclick="iniciarRutaOrder(${idRoutePlan})">
            <i class="bi bi-play-circle"></i> Iniciar Ruta</button>
            <button class="btn-reimportar" onclick="reimportarRutaOrder(${idRoutePlan})" title="Actualiza líneas/pedidos con el cuadro de ruta actual en SAP">
            <i class="bi bi-arrow-repeat"></i> Re-importar líneas</button>`;
    } else if (estado === 'Iniciado') {
        actionBtn = `<button class="btn-finalizar" onclick="finalizarRutaOrder(${idRoutePlan})">
            <i class="bi bi-check-circle"></i> Finalizar Ruta</button>
            <button class="btn-reimportar" onclick="reimportarRutaOrder(${idRoutePlan})" title="Sincroniza líneas/pedidos con el cuadro de ruta actual">
            <i class="bi bi-arrow-repeat"></i> Re-importar líneas</button>`;
    }

    panel.innerHTML = `
        ${pickersHtml}
        <div class="resumen-card">
            <div class="resumen-header">
                <h5><i class="bi bi-info-circle"></i> Ruta #${routeNumber} ${ruta.Pais ? `<span style="font-size:0.7rem;background:rgba(212,168,38,0.2);color:#b8941f;padding:0.15rem 0.5rem;border-radius:4px;margin-left:0.5rem">${nombrePais(ruta.Pais)}</span>` : ''}</h5>
                ${actionBtn}
            </div>
            <div class="resumen-grid">
                <div class="resumen-field">
                    <label>Nombre</label>
                    <div class="value">${ruta.RouteName || '-'}</div>
                </div>
                <div class="resumen-field">
                    <label>Estado</label>
                    <div><span class="estado estado-${estadoCss}">${estado}</span></div>
                </div>
                <div class="resumen-field">
                    <label>Planificacion</label>
                    <div class="value">${formatDate(ruta.FechaPlanificacion)}</div>
                </div>
                <div class="resumen-field">
                    <label>Centro</label>
                    <div class="value">${ruta.CentroNombre || '-'}</div>
                </div>
                ${ruta.CarrilNombre ? `<div class="resumen-field">
                    <label>Carril</label>
                    <div class="value" style="color:#1565c0;font-weight:600"><i class="bi bi-signpost-2"></i> ${ruta.CarrilNombre}</div>
                </div>` : ''}
            </div>
            ${estado === 'Iniciado' && ruta.FechaInicio ? `
            <div class="timer-route">
                <i class="bi bi-stopwatch"></i> Tiempo abierta: <span class="timer-value" data-timer-start="${ruta.FechaInicio}">${formatElapsed(ruta.FechaInicio)}</span>
            </div>` : ''}
            ${estado === 'Finalizado' && ruta.FechaInicio && ruta.FechaFin ? `
            <div class="timer-route finalizado">
                <i class="bi bi-stopwatch"></i> Duración: <span class="timer-value" data-timer-start="${ruta.FechaInicio}" data-timer-end="${ruta.FechaFin}">${formatElapsed(ruta.FechaInicio, ruta.FechaFin)}</span>
            </div>` : ''}
            ${total > 0 ? `
            <div class="progress-bar-custom" style="margin-top:1rem">
                <div class="fill" style="width:${pct}%"></div>
            </div>
            <div style="text-align:right;font-size:0.8rem;color:#888;margin-top:0.3rem">${completados}/${total} pedidos — ${pct}%</div>` : ''}
        </div>

        <div class="kpi-row">
            <div class="kpi-card">
                <div class="kpi-value"><span class="kpi-done">${resumen.PedidosFinalizados || 0}</span><span class="kpi-sep">/${resumen.TotalPedidos || 0}</span></div>
                <div class="kpi-label">Pedidos</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-value"><span class="kpi-done">${resumen.LineasFinalizadas || 0}</span><span class="kpi-sep">/${resumen.TotalLineas || 0}</span></div>
                <div class="kpi-label">Lineas</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-value"><span class="kpi-done">${resumen.UnidadesPickeadas || 0}</span><span class="kpi-sep">/${resumen.TotalUnidades || 0}</span></div>
                <div class="kpi-label">Unidades</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-value" style="color:var(--success)">${formatEntero(resumen.PesoPickeado || 0)}<span class="kpi-sep">/${formatEntero(resumen.PesoTotal || 0)}</span></div>
                <div class="kpi-label">Kg Totales</div>
            </div>
        </div>

        <div class="pedidos-header">
            <i class="bi bi-receipt"></i>
            <h6>Pedidos</h6>
            <span class="badge-count">${total}</span>
        </div>

        <div id="pedidosList">
            ${pedidos.map(p => renderPedido(idRoutePlan, p)).join('')}
        </div>
    `;
}

function renderPedido(idRoutePlan, p) {
    const noDesp = !!p.NoDespachada;
    const estadoClean = noDesp ? 'NoDespachada' : (p.Estado || 'Pendiente').replace(' ', '');
    const isFinalizado = p.Estado === 'Finalizado';
    const ultimoPickHtml = (!isFinalizado && p.UltimaTransaccion)
        ? `<div class="timer-item"><i class="bi bi-box-arrow-in-down"></i> Último pick hace: <span data-timer-start="${p.UltimaTransaccion}">${formatElapsed(p.UltimaTransaccion)}</span></div>`
        : '';

    let operarioHtml;
    if ((p.PickersDistintos || 0) > 1) {
        operarioHtml = `<div class="pedido-picker repartida" title="${esc(p.PickersNombres || '')}"><i class="bi bi-people-fill"></i> Repartida (${p.PickersDistintos}): ${esc(p.PickersNombres || '')}</div>`;
    } else if (p.PickersNombres || p.OperarioNombre) {
        operarioHtml = `<div class="pedido-picker asignado"><i class="bi bi-check"></i> ${esc(p.PickersNombres || p.OperarioNombre)}</div>`;
    } else {
        operarioHtml = `<div class="pedido-picker sin-asignar"><i class="bi bi-exclamation-triangle"></i> Sin asignar</div>`;
    }

    const docLabel = p.DocType === 'OV' ? 'OV' : p.DocType;

    let buttonsHtml = '';
    if (noDesp) {
        buttonsHtml = '';   // no despachada: no se asigna ni se pickea
    } else if (!isFinalizado && !p.OperarioNombre) {
        buttonsHtml = `
            <button class="btn-action btn-asignar" onclick="openPickerModalOrder(${p.ID_OrderPicking})" title="Asignar operario">
                <i class="bi bi-person-plus"></i></button>`;
    } else if (!isFinalizado) {
        buttonsHtml = `
            <button class="btn-action btn-reasignar" onclick="openPickerModalOrder(${p.ID_OrderPicking}, true)" title="Reasignar">
                <i class="bi bi-person-gear"></i></button>
            <button class="btn-action btn-cerrar-pedido" onclick="cerrarPedido(${p.ID_OrderPicking})" title="Cerrar pedido">
                <i class="bi bi-x-circle"></i></button>`;
    }

    // Expandable detail button
    const detailBtn = `<button class="btn-action btn-detalle" onclick="togglePedidoDetail(${p.ID_OrderPicking}, this)" title="Ver lineas">
        <i class="bi bi-chevron-down"></i></button>`;

    // Etiqueta 4x8 de este pedido: se elige el # de bultos (una etiqueta por bulto)
    const etiquetaHtml = noDesp ? '' : `<div class="etq-row">
        <div class="etq-ctrl" title="Imprimir etiquetas de este pedido (una por bulto)">
            <span class="etq-lbl">Bultos</span>
            <input type="number" min="1" max="${MAX_BULTOS_ETIQUETA}" step="1" class="etq-input"
                   data-ov="${esc(p.OV_Number)}" value="${bultosGuardados(p.OV_Number)}"
                   oninput="setBultosOV(this.dataset.ov, this.value)"
                   onkeydown="if (event.key === 'Enter') this.nextElementSibling.click()">
            <button class="btn-action btn-etiqueta" title="Imprimir etiqueta"
                    data-route="${idRoutePlan}" data-pedido="${p.ID_OrderPicking}"
                    onclick="imprimirEtiquetaPedido(this)">
                <i class="bi bi-tag"></i></button>
        </div></div>`;

    return `
        <div class="pedido-card estado-${estadoClean}">
            <div class="pedido-header">
                <div class="pedido-info">
                    <div class="pedido-doc">${docLabel} ${p.OV_Number} <span class="estado estado-${estadoClean}" style="font-size:0.7rem">${noDesp ? 'No despachada' : (p.Estado || 'Pendiente')}</span></div>
                    <div class="pedido-meta">${p.TotalLineas || 0} lineas | ${p.TotalUnidades || 0} uds | ${formatNumber(p.PesoTotal || 0)} kg</div>
                    ${operarioHtml}
                    ${p.FechaAsignacion ? `<div class="timer-item${isFinalizado ? ' finalizado' : ''}">
                        <i class="bi bi-clock"></i> ${isFinalizado ? 'Duración' : 'Asignado hace'}: <span data-timer-start="${p.FechaAsignacion}"${p.FechaFin ? ` data-timer-end="${p.FechaFin}"` : ''}>${formatElapsed(p.FechaAsignacion, p.FechaFin || null)}</span>
                    </div>` : ''}
                    ${ultimoPickHtml}
                </div>
                <div class="pedido-actions">
                    ${detailBtn}
                    ${buttonsHtml}
                    ${etiquetaHtml}
                </div>
            </div>
            <div class="tareas-container" id="pedido-detail-${p.ID_OrderPicking}" style="display:none"></div>
        </div>
    `;
}

// --- Etiquetas por pedido ---------------------------------------------------
// El # de bultos por OV se guarda en localStorage ('etiquetasBultos'), la misma
// llave que usa Despacho y que lee /etiqueta-print.html.
const MAX_BULTOS_ETIQUETA = 50;

function leerBultosMap() {
    try { return JSON.parse(localStorage.getItem('etiquetasBultos') || '{}') || {}; } catch (e) { return {}; }
}

function bultosGuardados(ov) {
    const n = parseInt(leerBultosMap()[String(ov)], 10);
    return (Number.isFinite(n) && n >= 1) ? Math.min(n, MAX_BULTOS_ETIQUETA) : 1;
}

function setBultosOV(ov, val) {
    let n = parseInt(val, 10);
    if (!Number.isFinite(n) || n < 1) n = 1;
    if (n > MAX_BULTOS_ETIQUETA) n = MAX_BULTOS_ETIQUETA;
    const map = leerBultosMap();
    map[String(ov)] = n;
    try { localStorage.setItem('etiquetasBultos', JSON.stringify(map)); } catch (e) {}
    return n;
}

function imprimirEtiquetaPedido(btn) {
    const input = btn.parentElement.querySelector('.etq-input');
    if (input) input.value = setBultosOV(input.dataset.ov, input.value);
    const url = `/etiqueta-print.html?mode=order&idRoutePlan=${encodeURIComponent(btn.dataset.route)}`
              + `&pedido=${encodeURIComponent(btn.dataset.pedido)}`;
    window.open(url, '_blank');
}

async function togglePedidoDetail(idOrderPicking, btn) {
    const container = document.getElementById(`pedido-detail-${idOrderPicking}`);
    if (!container) return;

    if (container.style.display !== 'none') {
        container.style.display = 'none';
        btn.innerHTML = '<i class="bi bi-chevron-down"></i>';
        return;
    }

    btn.innerHTML = '<i class="bi bi-chevron-up"></i>';
    container.style.display = 'block';
    container.innerHTML = '<div style="text-align:center;color:#999;padding:0.5rem">Cargando...</div>';

    await renderPedidoDetalle(idOrderPicking, container);
}

// Render (o re-render) del detalle de líneas de un pedido, con reparto por línea.
async function renderPedidoDetalle(idOrderPicking, container) {
    try {
        const res = await fetch(`/api/order/pedidos/${idOrderPicking}/tareas`);
        const tareas = await res.json();

        if (tareas.length === 0) {
            container.innerHTML = '<div style="color:#999;font-size:0.85rem">Sin lineas de detalle</div>';
            return;
        }

        const fmtFechaHora = (dt) => dt ? new Date(dt).toLocaleString('es-GT', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
        const asignables = tareas.filter(t => !(t.Estado === 'Finalizado' || t.CantidadPendiente === 0)).length;

        const filas = tareas.map(t => {
            const done = t.Estado === 'Finalizado' || t.CantidadPendiente === 0;
            const picker = t.OperarioNombre
                ? `<span class="tarea-picker" title="Operario de esta línea"><i class="bi bi-person-fill"></i> ${esc(t.OperarioNombre)}</span>`
                : `<span class="tarea-picker sin"><i class="bi bi-person-dash"></i> sin asignar</span>`;
            const chk = done
                ? '<span style="width:18px;display:inline-block"></span>'
                : `<input type="checkbox" class="linea-chk" data-task="${t.ID_Task}" onclick="event.stopPropagation()">`;
            return `
                <div class="tarea-item ${done ? 'tarea-done' : ''}">
                    ${chk}
                    <span class="tarea-product">${t.InternIdProduct} — ${t.Descripcion || ''}</span>
                    <span class="tarea-qty">${t.Cantidad} uds</span>
                    ${picker}
                    <span class="tarea-status">
                        ${done
                            ? `<i class="bi bi-check-circle-fill" style="color:var(--success)"></i>${t.UltimaActualizacion ? ` <span class="tarea-fecha"><i class="bi bi-calendar-check"></i> ${fmtFechaHora(t.UltimaActualizacion)}</span>` : ''}`
                            : `<span style="color:#d4a826;font-size:0.75rem">${t.CantidadPendiente} pend.</span>`
                        }
                    </span>
                </div>`;
        }).join('');

        const barra = asignables > 0 ? `
            <div class="reparto-bar">
                <label class="reparto-all"><input type="checkbox" onclick="toggleTodasLineas(${idOrderPicking}, this)"> Seleccionar todas</label>
                <button class="btn-reparto" onclick="asignarLineasSeleccionadas(${idOrderPicking})">
                    <i class="bi bi-people-fill"></i> Asignar líneas seleccionadas a picker
                </button>
            </div>` : '';

        container.innerHTML = `<div id="tareas-list-${idOrderPicking}">${filas}</div>${barra}`;
    } catch (err) {
        container.innerHTML = '<div style="color:var(--danger);font-size:0.85rem">Error al cargar lineas</div>';
    }
}

function toggleTodasLineas(idOrderPicking, master) {
    const cont = document.getElementById(`pedido-detail-${idOrderPicking}`);
    if (!cont) return;
    cont.querySelectorAll('.linea-chk').forEach(c => { c.checked = master.checked; });
}

function asignarLineasSeleccionadas(idOrderPicking) {
    const cont = document.getElementById(`pedido-detail-${idOrderPicking}`);
    if (!cont) return;
    const ids = [...cont.querySelectorAll('.linea-chk:checked')].map(c => parseInt(c.getAttribute('data-task')));
    if (ids.length === 0) { alert('Seleccioná al menos una línea.'); return; }
    assigningLineas = { idOrderPicking, idTasks: ids };
    assigningPedido = null;
    assigningProduct = null;
    document.getElementById('pickerModal').style.display = 'flex';
    document.getElementById('pickerModalSubtitle').textContent =
        `Asignar ${ids.length} línea${ids.length === 1 ? '' : 's'} a un operario`;
    fetch('/api/operarios').then(r => r.json()).then(list => { pickersCache = list; renderPickers(list); })
        .catch(err => console.error('Error loading pickers:', err));
}

async function iniciarRutaOrder(idRoutePlan) {
    pendingIniciarRuta = { idRoutePlan, mode: 'order' };
    try {
        const res = await fetch('/api/carriles');
        const carriles = await res.json();
        if (carriles.length > 0) {
            document.getElementById('carrilModal').style.display = 'flex';
            document.getElementById('carrilList').innerHTML = carriles.map(c => `
                <div class="picker-item" onclick="selectCarrilAndStart(${c.ID_Carril})" style="cursor:pointer;padding:0.8rem 1rem;border:1px solid #e0e0e0;border-left:4px solid #d4a826;border-radius:8px;margin-bottom:0.5rem;transition:background 0.15s">
                    <div style="font-weight:700"><i class="bi bi-signpost-2"></i> ${c.Nombre}</div>
                </div>
            `).join('');
            return;
        }
    } catch (err) {
        console.error('Error loading carriles:', err);
    }
    await doIniciarRutaOrder(idRoutePlan, null);
}

async function doIniciarRutaOrder(idRoutePlan, idCarril) {
    try {
        const body = idCarril ? { idCarril } : {};
        const res = await fetch(`/api/order/rutas/${idRoutePlan}/iniciar`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        if (!res.ok) { const d = await res.json(); alert(d.error); return; }
        await loadRutas();
        const ruta = rutasCache.find(r => r.ID_RoutePlan === idRoutePlan);
        if (ruta) await selectRutaOrder(idRoutePlan, ruta.RouteNumber);
    } catch (err) {
        alert('Error al iniciar ruta');
    }
}

async function finalizarRutaOrder(idRoutePlan) {
    if (!confirm('Finalizar esta ruta completa? Todos los pedidos y tareas pendientes se marcaran como finalizados.')) return;
    try {
        const res = await fetch(`/api/order/rutas/${idRoutePlan}/finalizar`, { method: 'POST' });
        if (!res.ok) { const d = await res.json(); alert(d.error); return; }
        await loadRutas();
        const ruta = rutasCache.find(r => r.ID_RoutePlan === idRoutePlan);
        if (ruta) await selectRutaOrder(idRoutePlan, ruta.RouteNumber);
    } catch (err) {
        alert('Error al finalizar ruta');
    }
}

async function reimportarRutaOrder(idRoutePlan) {
    if (!confirm('Re-importar líneas de esta ruta?\n\nSe agregarán los pedidos/líneas nuevos del cuadro y se quitarán los que ya no estén. No se altera el progreso de las líneas que permanecen.')) return;
    try {
        const res = await fetch(`/api/order/rutas/${idRoutePlan}/reimportar`, { method: 'POST' });
        const d = await res.json();
        if (!res.ok) { alert(d.error || 'Error al re-importar líneas'); return; }
        const r = d.resumen || {};
        alert(`Re-import completado:\n` +
              `• Pedidos agregados: ${r.PedidosAgregados ?? 0}\n` +
              `• Líneas agregadas: ${r.LineasAgregadas ?? 0}\n` +
              `• Líneas eliminadas: ${r.LineasEliminadas ?? 0}\n` +
              `• Pedidos eliminados: ${r.PedidosEliminados ?? 0}`);
        await loadRutas();
        const ruta = rutasCache.find(r => r.ID_RoutePlan === idRoutePlan);
        if (ruta) await selectRutaOrder(idRoutePlan, ruta.RouteNumber);
    } catch (err) {
        alert('Error al re-importar líneas');
    }
}

async function cerrarPedido(idOrderPicking) {
    if (!confirm('Cerrar este pedido? Se marcaran todas sus lineas como finalizadas.')) return;
    try {
        const res = await fetch('/api/order/pedidos/cerrar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ idOrderPicking })
        });
        if (!res.ok) { const d = await res.json(); alert(d.error); return; }
        if (typeof selectedRetiraId !== 'undefined' && selectedRetiraId) {
            await cargarRetira();
            await renderRetiraDetalle();
            return;
        }
        await loadRutas();
        if (selectedRoutePlanId) {
            const ruta = rutasCache.find(r => r.ID_RoutePlan === selectedRoutePlanId);
            if (ruta) await selectRutaOrder(selectedRoutePlanId, ruta.RouteNumber);
        }
    } catch (err) {
        alert('Error al cerrar pedido');
    }
}

// ══════════════════════════════════════════
// ── Carril Modal (shared)
// ══════════════════════════════════════════

function closeCarrilModal() {
    document.getElementById('carrilModal').style.display = 'none';
    pendingIniciarRuta = null;
}

async function selectCarrilAndStart(idCarril) {
    const pending = pendingIniciarRuta;
    document.getElementById('carrilModal').style.display = 'none';
    pendingIniciarRuta = null;
    if (!pending) return;

    if (pending.mode === 'order') {
        await doIniciarRutaOrder(pending.idRoutePlan, idCarril);
    } else {
        await doIniciarRuta(pending.routeNumber, idCarril);
    }
}

async function confirmIniciarSinCarril() {
    const pending = pendingIniciarRuta;
    document.getElementById('carrilModal').style.display = 'none';
    pendingIniciarRuta = null;
    if (!pending) return;

    if (pending.mode === 'order') {
        await doIniciarRutaOrder(pending.idRoutePlan, null);
    } else {
        await doIniciarRuta(pending.routeNumber, null);
    }
}

// ══════════════════════════════════════════
// ── Picker Modal (shared, mode-aware)
// ══════════════════════════════════════════

async function openPickerModal(routeNumber, product, isReassign) {
    assigningProduct = { routeNumber, product };
    assigningPedido = null;
    document.getElementById('pickerModal').style.display = 'flex';
    document.getElementById('pickerModalSubtitle').textContent = isReassign
        ? 'Selecciona un nuevo operario para reasignar el producto'
        : 'Elige un operario para asignar el producto';

    try {
        const res = await fetch('/api/operarios');
        pickersCache = await res.json();
        renderPickers(pickersCache);
    } catch (err) {
        console.error('Error loading pickers:', err);
    }
}

async function openPickerModalOrder(idOrderPicking, isReassign) {
    assigningPedido = { idOrderPicking };
    assigningProduct = null;
    document.getElementById('pickerModal').style.display = 'flex';
    document.getElementById('pickerModalSubtitle').textContent = isReassign
        ? 'Selecciona un nuevo operario para reasignar el pedido'
        : 'Elige un operario para asignar el pedido completo';

    try {
        const res = await fetch('/api/operarios');
        pickersCache = await res.json();
        renderPickers(pickersCache);
    } catch (err) {
        console.error('Error loading pickers:', err);
    }
}

function closePickerModal() {
    document.getElementById('pickerModal').style.display = 'none';
    assigningProduct = null;
    assigningPedido = null;
    assigningLineas = null;
}

function filterPickers(query) {
    const filtered = pickersCache.filter(p =>
        p.Nombre.toLowerCase().includes(query.toLowerCase())
    );
    renderPickers(filtered);
}

function renderPickers(pickers) {
    document.getElementById('pickerList').innerHTML = pickers.map(p => `
        <div class="picker-item" onclick="assignPicker(${p.ID_Operario})">
            <div class="picker-name"><i class="bi bi-person-circle"></i> ${p.Nombre}</div>
            <div class="picker-stats">
                ${p.CentroNombre || ''} |
                Asignados: <strong>${p.Asignados}</strong> |
                Completados hoy: <strong>${p.CompletadosHoy}</strong>
            </div>
        </div>
    `).join('');
}

async function assignPicker(operarioId) {
    try {
        if (assigningLineas) {
            // Reparto por línea: asigna las tareas seleccionadas a este operario.
            const { idOrderPicking, idTasks } = assigningLineas;
            const res = await fetch('/api/order/pedidos/asignar-lineas', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ idOrderPicking, idTasks, operarioId })
            });
            if (!res.ok) { const d = await res.json(); alert(d.error); return; }
            const idRP = selectedRoutePlanId;
            closePickerModal();
            await loadRutas();
            if (idRP) {
                const ruta = rutasCache.find(r => r.ID_RoutePlan === idRP);
                if (ruta) await selectRutaOrder(idRP, ruta.RouteNumber);
            } else if (typeof selectedRetiraId !== 'undefined' && selectedRetiraId) {
                await cargarRetira();
                await renderRetiraDetalle();
                return;
            }
            // Re-abrir el detalle del pedido para ver los pickers por línea actualizados
            const cont = document.getElementById(`pedido-detail-${idOrderPicking}`);
            if (cont) {
                cont.style.display = 'block';
                await renderPedidoDetalle(idOrderPicking, cont);
                const card = cont.closest('.pedido-card');
                const b = card && card.querySelector('.btn-detalle');
                if (b) b.innerHTML = '<i class="bi bi-chevron-up"></i>';
            }
            return;
        } else if (assigningPedido) {
            // Order mode: assign operario to pedido
            const res = await fetch('/api/order/pedidos/asignar', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    idOrderPicking: assigningPedido.idOrderPicking,
                    operarioId
                })
            });
            if (!res.ok) { const d = await res.json(); alert(d.error); return; }
            const idRP = selectedRoutePlanId;
            closePickerModal();
            await loadRutas();
            if (idRP) {
                const ruta = rutasCache.find(r => r.ID_RoutePlan === idRP);
                if (ruta) await selectRutaOrder(idRP, ruta.RouteNumber);
            } else if (typeof selectedRetiraId !== 'undefined' && selectedRetiraId) {
                await cargarRetira();
                await renderRetiraDetalle();
            }
        } else if (assigningProduct) {
            // Product mode: assign operario to product
            const res = await fetch('/api/productos/asignar', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    routeNumber: assigningProduct.routeNumber,
                    product: assigningProduct.product,
                    operarioId
                })
            });
            if (!res.ok) { const d = await res.json(); alert(d.error); return; }
            const rn = assigningProduct.routeNumber;
            closePickerModal();
            await loadRutas();
            await selectRuta(rn);
        }
    } catch (err) {
        console.error('Error asignando:', err);
        alert('Error al asignar operario');
    }
}

// ══════════════════════════════════════════
// ── Refresh (mode-aware)
// ══════════════════════════════════════════

async function refreshData() {
    await loadRutas();
    if (typeof refrescarRetira === 'function') {
        try { await refrescarRetira(); } catch (e) { console.error('Error refrescando cliente retira:', e); }
    }

    if (pickingMode === 'order' && selectedRoutePlanId) {
        // No redibujar mientras alguien escribe los bultos de una etiqueta (perdería el foco)
        if (document.activeElement && document.activeElement.classList.contains('etq-input')) return;
        try {
            const ruta = rutasCache.find(r => r.ID_RoutePlan === selectedRoutePlanId);
            if (ruta) await selectRutaOrder(selectedRoutePlanId, ruta.RouteNumber);
        } catch (err) {
            console.error('Error refreshing order:', err);
        }
    } else if (pickingMode === 'product' && selectedRuta) {
        try {
            const [productosRes, resumenRes] = await Promise.all([
                fetch(`/api/rutas/${selectedRuta}/productos`),
                fetch(`/api/rutas/${selectedRuta}/resumen`)
            ]);
            const productos = await productosRes.json();
            const productosList = document.getElementById('productosList');
            if (productosList) {
                productosList.innerHTML = productos.map(p => renderProducto(selectedRuta, p)).join('');
            }
        } catch (err) {
            console.error('Error refreshing:', err);
        }
    }
}

// ══════════════════════════════════════════
// ── Utilities
// ══════════════════════════════════════════

function formatDate(dateStr) {
    if (!dateStr) return '-';
    const d = new Date(dateStr);
    return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
}

function formatNumber(n) {
    return parseFloat(n).toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Entero con separador de miles, sin decimales (KG en las cajas de resumen).
function formatEntero(n) {
    return Math.round(Number(n) || 0).toLocaleString('es-GT');
}

function esc(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '&quot;');
}

function formatElapsed(startDate, endDate) {
    if (!startDate) return null;
    const start = new Date(startDate);
    const end = endDate ? new Date(endDate) : new Date();
    let diff = Math.max(0, Math.floor((end - start) / 1000));
    const h = Math.floor(diff / 3600);
    diff %= 3600;
    const m = Math.floor(diff / 60);
    const s = diff % 60;
    return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

function updateTimers() {
    document.querySelectorAll('[data-timer-start]').forEach(el => {
        const start = el.getAttribute('data-timer-start');
        const end = el.getAttribute('data-timer-end') || null;
        if (!start) return;
        el.textContent = formatElapsed(start, end);
    });
}

document.addEventListener('DOMContentLoaded', init);
