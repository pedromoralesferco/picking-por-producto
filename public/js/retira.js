// ══════════════════════════════════════════
// ── Cliente retira (México): sección superior de la barra de Gestión
// ══════════════════════════════════════════
// Solo aparece si el centro seleccionado está registrado en CentroClienteRetira
// (GET /api/retira/pedidos → habilitado). Para los demás centros no cambia nada.
// La asignación reutiliza el modal de operarios y /api/order/pedidos/asignar.

const ALARMA_RETIRA_MIN = 15;   // minutos sin operario para marcar alarma (Zona 5 promedia 13)

let retiraCache = null;          // respuesta de /api/retira/pedidos
let selectedRetiraId = null;     // ID_OrderPicking del detalle abierto
let retiraPreview = null;        // vista previa de Liberar OV

async function cargarRetira() {
    try {
        const res = await fetch('/api/retira/pedidos');
        if (!res.ok) return;
        retiraCache = await res.json();
    } catch (e) { console.error('Error cargando cliente retira:', e); return; }

    const zona = document.getElementById('zonaRetira');
    if (!zona) return;
    if (!retiraCache.habilitado) { zona.style.display = 'none'; return; }
    zona.style.display = '';
    document.querySelector('.panel-rutas').classList.add('con-retira');
    renderRetiraList();
}

function minutosDesde(t) {
    return t ? Math.max(0, Math.floor((Date.now() - new Date(t).getTime()) / 60000)) : 0;
}

function fmtMinutos(m) {
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

function grupoRetira(p) {
    if (p.FechaEntregaSAP) return 'entregado';
    if (p.Estado === 'Finalizado') return 'listo';
    if (p.Estado === 'Pendiente') return 'pend';
    return 'asig';
}

function estadoRetiraTexto(p) {
    return ({ pend: 'Pendiente de asignar', asig: 'En picking', listo: 'Listo para entrega', entregado: 'Entregado' })[grupoRetira(p)];
}

function retiraAlarma(p) {
    return grupoRetira(p) === 'pend' && minutosDesde(p.FechaEntrada) >= ALARMA_RETIRA_MIN;
}

function avanceRetira(p) {
    return p.LineasTotal ? Math.round(100 * (p.LineasListas || 0) / p.LineasTotal) : 0;
}

function renderRetiraList() {
    const list = document.getElementById('retiraList');
    if (!list || !retiraCache) return;
    const ps = retiraCache.pedidos || [];
    const rank = { pend: 0, asig: 1, listo: 2, entregado: 3 };
    const ordenados = ps.filter(p => grupoRetira(p) !== 'entregado').sort((a, b) => {
        const ga = grupoRetira(a), gb = grupoRetira(b);
        if (ga !== gb) return rank[ga] - rank[gb];
        const ta = ga === 'listo' ? a.FechaListo : a.FechaEntrada;
        const tb = gb === 'listo' ? b.FechaListo : b.FechaEntrada;
        return new Date(ta) - new Date(tb);   // el que más espera, arriba
    });
    const entregados = ps.length - ordenados.length;
    document.getElementById('retiraCount').textContent = ordenados.length;
    const aviso = retiraCache.activo ? '' :
        `<div class="cr-aviso"><i class="bi bi-pause-circle"></i> Entrada automática apagada: solo entran las OV que liberes a mano.</div>`;

    if (!ordenados.length) {
        list.innerHTML = aviso + `<div class="cr-vacio"><i class="bi bi-check2-circle"></i> Sin OV de cliente retira pendientes</div>`
            + (entregados ? `<div class="cr-entregados"><i class="bi bi-bag-check"></i> Entregados hoy: ${entregados}</div>` : '');
        return;
    }
    list.innerHTML = aviso + ordenados.map(p => {
        const g = grupoRetira(p);
        const alarma = retiraAlarma(p);
        const pct = avanceRetira(p);
        let espera;
        if (g === 'listo') espera = `<span class="cr-espera listo"><i class="bi bi-check-circle-fill"></i> Listo · ${fmtMinutos(minutosDesde(p.FechaListo))}</span>`;
        else espera = `<span class="cr-espera ${g}${alarma ? ' alarma' : ''}">${alarma ? '<i class="bi bi-exclamation-triangle-fill"></i> ' : ''}${fmtMinutos(minutosDesde(p.FechaEntrada))}</span>`;
        const operario = p.PickersNombres || p.OperarioNombre;
        const op = operario
            ? `<span class="cr-op"><i class="bi bi-person-check"></i> ${escHtml(operario)}</span>`
            : `<span class="cr-op sin"><i class="bi bi-person"></i> Sin asignar</span>`;
        const derecha = g === 'pend'
            ? `${p.TotalLineas || 0} lín · ${formatEntero(p.PesoTotal || 0)} kg`
            : `${pct}%`;
        return `
        <div class="cr-card ${g}${alarma ? ' alarma' : ''}${selectedRetiraId === p.ID_OrderPicking ? ' active' : ''}"
             onclick="selectRetira(${p.ID_OrderPicking})">
            <div class="cr-top"><span class="cr-ov">OV ${escHtml(p.OV_Number)}</span>${espera}</div>
            <div class="cr-cli">${escHtml(p.ClienteNombre || '—')}</div>
            <div class="cr-meta">${op}<span>${derecha}</span></div>
            ${g === 'asig' ? `<div class="mini-prog"><div style="width:${pct}%"></div></div>` : ''}
            <i class="bi bi-x-circle cr-x" title="Quitar del tablero" onclick="event.stopPropagation(); abrirQuitarRetira(${p.ID_OrderPicking})"></i>
        </div>`;
    }).join('') + (entregados ? `<div class="cr-entregados"><i class="bi bi-bag-check"></i> Entregados hoy: ${entregados}</div>` : '');
}

// Texto seguro para HTML (los nombres vienen de SAP)
function escHtml(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function selectRetira(id) {
    selectedRetiraId = id;
    selectedRoutePlanId = null;
    selectedRuta = null;
    renderRetiraList();
    const q = document.getElementById('searchRutas');
    renderRutasList(q && q.value ? rutasCache.filter(r => r.RouteNumber.toString().includes(q.value)) : rutasCache);
    await renderRetiraDetalle();
}

async function renderRetiraDetalle() {
    const p = (retiraCache && retiraCache.pedidos || []).find(x => x.ID_OrderPicking === selectedRetiraId);
    const panel = document.getElementById('panelDetalle');
    if (!p) {
        selectedRetiraId = null;
        panel.innerHTML = `<div class="empty-state"><i class="bi bi-cursor"></i><p>La OV ya no está en el tablero</p></div>`;
        return;
    }
    let pickers = [];
    try { pickers = await (await fetch('/api/order/pickers-activos')).json(); } catch (e) {}
    const g = grupoRetira(p);
    const abierta = g === 'pend' || g === 'asig';
    const fmtHora = t => t ? new Date(t).toLocaleString('es-GT', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
    const botones = `
        ${g !== 'entregado' ? `<button class="btn-finalizar btn-quitar" onclick="abrirQuitarRetira(${p.ID_OrderPicking})">
            <i class="bi bi-x-circle"></i> Quitar del tablero</button>` : ''}`;
    const fin = p.FechaEntregaSAP ? ` data-timer-end="${p.FechaEntregaSAP}"` : '';
    panel.innerHTML = `
        ${renderPickersPanel(pickers)}
        <div class="resumen-card">
            <div class="resumen-header">
                <h5><i class="bi bi-person-walking"></i> OV ${escHtml(p.OV_Number)} <span class="tag-cr">Cliente retira</span></h5>
                <div style="display:flex;gap:.4rem;flex-wrap:wrap">${botones}</div>
            </div>
            <div class="resumen-grid">
                <div class="resumen-field"><label>Cliente</label><div class="value">${escHtml(p.ClienteNombre || '—')}</div></div>
                <div class="resumen-field"><label>Estado</label><div><span class="estado cr-estado-${g}">${estadoRetiraTexto(p)}</span></div></div>
                <div class="resumen-field"><label>Entró al tablero</label><div class="value">${fmtHora(p.FechaEntrada)}</div></div>
                <div class="resumen-field"><label>Operario</label><div class="value">${escHtml(p.PickersNombres || p.OperarioNombre || 'Sin asignar')}</div></div>
                ${p.FechaListo && (g === 'listo' || g === 'entregado') ? `<div class="resumen-field"><label>Listo</label><div class="value">${fmtHora(p.FechaListo)}</div></div>` : ''}
                ${p.FechaEntregaSAP ? `<div class="resumen-field"><label>Entregado (SAP)</label><div class="value">${fmtHora(p.FechaEntregaSAP)}</div></div>` : ''}
            </div>
            <div class="timer-route${p.FechaEntregaSAP ? ' finalizado' : ''}">
                <i class="bi bi-stopwatch"></i> ${p.FechaEntregaSAP ? 'Tiempo total' : 'Cliente esperando'}:
                <span class="timer-value" data-timer-start="${p.FechaEntrada}"${fin}>${formatElapsed(p.FechaEntrada, p.FechaEntregaSAP || null)}</span>
            </div>
        </div>
        <div class="kpi-row">
            <div class="kpi-card"><div class="kpi-value"><span class="kpi-done">${p.LineasListas || 0}</span><span class="kpi-sep">/${p.LineasTotal || 0}</span></div><div class="kpi-label">Lineas</div></div>
            <div class="kpi-card"><div class="kpi-value">${p.TotalUnidades || 0}</div><div class="kpi-label">Unidades</div></div>
            <div class="kpi-card"><div class="kpi-value" style="color:var(--success)">${formatEntero(p.PesoTotal || 0)}</div><div class="kpi-label">Kg Totales</div></div>
        </div>
        <div class="pedidos-header"><i class="bi bi-receipt"></i><h6>Pedido</h6></div>
        <div id="pedidosList">${renderPedido(p.ID_RoutePlan, pedidoComoRuta(p))}</div>`;
}

// Misma tarjeta de pedido que en rutas (HUB): se asigna el pedido completo y las
// líneas se ven (y se reparten) solo al desplegarlas con la flecha.
function pedidoComoRuta(p) {
    return Object.assign({}, p, {
        TotalLineas: p.LineasTotal || 0,
        FechaFin: p.FechaListo,
        Estado: grupoRetira(p) === 'entregado' ? 'Finalizado' : p.Estado
    });
}

// Refresco: lista y, si está abierto, el detalle (sin redibujar mientras hay un modal abierto
// o líneas marcadas para repartir).
async function refrescarRetira() {
    if (!document.getElementById('zonaRetira')) return;
    await cargarRetira();
    if (!selectedRetiraId || !retiraCache || !retiraCache.habilitado) return;
    const modalAbierto = ['pickerModal', 'liberarModal', 'quitarModal']
        .some(id => { const m = document.getElementById(id); return m && m.style.display !== 'none'; });
    const marcadas = document.querySelector('#panelDetalle .linea-chk:checked');
    const escribiendo = document.activeElement && document.activeElement.classList.contains('etq-input');
    if (!modalAbierto && !marcadas && !escribiendo) await renderRetiraDetalle();
}

// ── Liberar OV ──
function abrirLiberarRetira() {
    retiraPreview = null;
    document.getElementById('liberarDocNum').value = '';
    document.getElementById('liberarResultado').innerHTML = '';
    document.getElementById('btnLiberarConfirmar').style.display = 'none';
    document.getElementById('liberarModal').style.display = 'flex';
    setTimeout(() => document.getElementById('liberarDocNum').focus(), 50);
}

function cerrarLiberarRetira() {
    document.getElementById('liberarModal').style.display = 'none';
    retiraPreview = null;
}

async function buscarLiberarRetira() {
    const docNum = document.getElementById('liberarDocNum').value.trim();
    const out = document.getElementById('liberarResultado');
    const btn = document.getElementById('btnLiberarConfirmar');
    btn.style.display = 'none';
    retiraPreview = null;
    if (!/^\d+$/.test(docNum)) { out.innerHTML = `<div class="lib-box err">Escribe el número de OV.</div>`; return; }
    out.innerHTML = `<div class="lib-box">Consultando Lisa y SAP...</div>`;
    try {
        const res = await fetch('/api/retira/liberar', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ docNum, confirmar: false })
        });
        const d = await res.json();
        if (!res.ok) { out.innerHTML = `<div class="lib-box err">${escHtml(d.error || 'Error')}</div>`; return; }
        if (!d.Ok) { out.innerHTML = `<div class="lib-box err"><i class="bi bi-x-circle-fill"></i> ${escHtml(d.Mensaje)}</div>`; return; }
        retiraPreview = docNum;
        out.innerHTML = `
            <div class="lib-box ok">
                <div class="lib-tit"><i class="bi bi-check-circle-fill"></i> Se puede liberar</div>
                <div>Cliente: <b>${escHtml(d.Cliente || '—')}</b></div>
                <div>${d.Lineas || 0} líneas · ${formatEntero(d.Unidades || 0)} uds · ${formatEntero(d.Peso || 0)} kg pendientes</div>
                ${d.Aviso ? `<div class="lib-aviso"><i class="bi bi-exclamation-triangle-fill"></i> ${escHtml(d.Aviso)}</div>` : ''}
            </div>`;
        btn.style.display = '';
    } catch (e) {
        out.innerHTML = `<div class="lib-box err">Error de red al consultar la OV.</div>`;
    }
}

async function confirmarLiberarRetira() {
    if (!retiraPreview) return;
    const btn = document.getElementById('btnLiberarConfirmar');
    btn.disabled = true;
    try {
        const res = await fetch('/api/retira/liberar', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ docNum: retiraPreview, confirmar: true })
        });
        const d = await res.json();
        if (!res.ok || !d.Ok) {
            document.getElementById('liberarResultado').innerHTML = `<div class="lib-box err">${escHtml(d.error || d.Mensaje || 'No se pudo liberar')}</div>`;
            btn.style.display = 'none';
            return;
        }
        cerrarLiberarRetira();
        await cargarRetira();
        if (d.ID_OrderPicking) await selectRetira(d.ID_OrderPicking);
    } catch (e) {
        alert('Error de red al liberar la OV');
    } finally { btn.disabled = false; }
}

// ── Quitar OV ──
let quitarRetiraId = null;

function abrirQuitarRetira(id) {
    const p = (retiraCache && retiraCache.pedidos || []).find(x => x.ID_OrderPicking === id);
    if (!p) return;
    quitarRetiraId = id;
    const operario = p.PickersNombres || p.OperarioNombre;
    document.getElementById('quitarTitulo').textContent = `Quitar OV ${p.OV_Number} del tablero`;
    document.getElementById('quitarSub').textContent =
        `${p.ClienteNombre || ''} · ${operario ? operario : 'Sin asignar'} · ${estadoRetiraTexto(p).toLowerCase()}`;
    document.getElementById('quitarMotivos').innerHTML = (retiraCache.motivos || []).map((m, i) =>
        `<label class="quitar-motivo"><input type="radio" name="quitarMotivo" value="${escHtml(m)}"${i === 0 ? ' checked' : ''}> ${escHtml(m)}</label>`).join('');
    document.getElementById('quitarComentario').value = '';
    document.getElementById('quitarError').textContent = '';
    document.getElementById('quitarModal').style.display = 'flex';
}

function cerrarQuitarRetira() {
    document.getElementById('quitarModal').style.display = 'none';
    quitarRetiraId = null;
}

async function confirmarQuitarRetira() {
    if (!quitarRetiraId) return;
    const sel = document.querySelector('input[name="quitarMotivo"]:checked');
    const motivo = sel ? sel.value : '';
    const comentario = document.getElementById('quitarComentario').value.trim();
    const err = document.getElementById('quitarError');
    if (motivo === 'Otro' && !comentario) { err.textContent = 'Escribe el motivo en el comentario.'; return; }
    try {
        const res = await fetch('/api/retira/quitar', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ idOrderPicking: quitarRetiraId, motivo, comentario })
        });
        const d = await res.json();
        if (!res.ok) { err.textContent = d.error || 'No se pudo quitar'; return; }
        const id = quitarRetiraId;
        cerrarQuitarRetira();
        if (selectedRetiraId === id) {
            selectedRetiraId = null;
            document.getElementById('panelDetalle').innerHTML =
                `<div class="empty-state"><i class="bi bi-check2-circle"></i><p>OV quitada del tablero</p></div>`;
        }
        await cargarRetira();
    } catch (e) {
        err.textContent = 'Error de red al quitar la OV';
    }
}
