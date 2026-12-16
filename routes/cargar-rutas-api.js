// ============================================================
// /api/cargar-rutas — carga de plantillas de rutas al staging (Supabase
// rutas_staging) y lanzamiento de CREAR_CUADROS_RUTA (Orquestador), desde el app.
// Reemplaza el salto SharePoint -> Power Automate: el usuario sube la MISMA
// plantilla (RUTA;PESO;DOCUMENTO;TIPO;CAPACIDAD;ALMACENORIGEN) y un botón
// "Procesar" la inserta en el staging, con el país del centro, y lanza el proceso.
//
// NUNCA escribe a SAP: solo anexa filas 'pendiente' al staging; el proceso del
// Orquestador crea los cuadros en la empresa de SAP de ese país.
// Auth: sesión del app + permiso 'planificador' (o Admin).
// ============================================================
const express = require('express');
const crypto = require('crypto');
const { sql, getPool } = require('../db');
const { requireAuth, requirePermiso } = require('../middleware/auth');
const { lanzarCreacionCuadros } = require('./lanzar-cuadros');
const router = express.Router();

router.use(requireAuth, requirePermiso('planificador'));

// ── Config del staging ─────────────────────────────
function stagingCfg() {
    const base = (process.env.PLAN_STAGING_URL || '').replace(/\/$/, '');
    const key = process.env.PLAN_STAGING_KEY;
    return { base, key, ok: !!(base && key) };
}

// País del centro seleccionado: decide la empresa de SAP donde se crean los cuadros.
// El almacén solo no alcanza: '01' existe en GT, HN y MX, y '67' en GT, SV y MX.
const EMPRESAS = { GT: 'Guatemala', SV: 'El Salvador', HN: 'Honduras', MX: 'México' };
function paisDe(req) {
    const p = String(req.session.user.selectedPais || '').toUpperCase();
    return EMPRESAS[p] ? p : null;
}
// Manda a "inválidas" las filas cuyo almacén no es un centro del país seleccionado.
async function separarAlmacenesAjenos(p, pais) {
    const r = await getPool().request().input('p', sql.VarChar(2), pais).query('SELECT Codigo FROM dbo.CentroDistribucion WHERE Pais = @p');
    const validos = new Set(r.recordset.map(x => String(x.Codigo || '').trim()));
    const ok = [];
    for (const f of p.filas) {
        if (validos.has(f.almacen_origen)) ok.push(f);
        else p.invalidas.push({ linea: f.linea, motivo: `el almacén "${f.almacen_origen}" no es de ${EMPRESAS[pais]} (el país del centro en el que estás)` });
    }
    p.filas = ok;
    p.invalidas.sort((a, b) => a.linea - b.linea);
}

// ── Parser de la plantilla ─────────────────────────────────
// Normaliza encabezados: minúsculas, sin acentos, sin espacios.
function normKey(s) {
    return String(s || '').replace(/^﻿/, '').toLowerCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/[\s_]+/g, '').trim();
}
const COL_ALIASES = {
    ruta: 'ruta',
    peso: 'peso', pesokg: 'peso', kg: 'peso',
    documento: 'documento', doc: 'documento', ov: 'documento', novov: 'documento',
    tipo: 'tipo', tipodocumento: 'tipo',
    capacidad: 'capacidad', cap: 'capacidad', capacidadt: 'capacidad', camion: 'capacidad',
    almacenorigen: 'almacen_origen', almacen: 'almacen_origen', bodega: 'almacen_origen', bodegaorigen: 'almacen_origen'
};
const TIPOS_OK = new Set(['OV', 'TR', 'RESURTIDO']);

function detectarDelim(linea) {
    const cands = [';', '\t', ',', '|'];
    let best = ';', n = -1;
    for (const d of cands) { const c = linea.split(d).length; if (c > n) { n = c; best = d; } }
    return best;
}

// Devuelve { filas:[...válidas...], invalidas:[{linea,motivo,raw}], headerOk, columnas }
function parsePlantilla(texto) {
    const txt = String(texto || '').replace(/^﻿/, '');
    const lineas = txt.split(/\r?\n/).map(l => l).filter(l => l.trim().length);
    if (!lineas.length) return { filas: [], invalidas: [], headerOk: false, columnas: [], error: 'El archivo está vacío.' };

    const delim = detectarDelim(lineas[0]);
    const headerCells = lineas[0].split(delim).map(normKey);
    const mapped = headerCells.map(h => COL_ALIASES[h] || null);
    const tieneHeader = mapped.includes('ruta') && mapped.includes('documento');
    if (!tieneHeader) {
        return { filas: [], invalidas: [], headerOk: false, columnas: headerCells,
            error: 'No reconocí el encabezado. Usa la plantilla estándar: RUTA;PESO;DOCUMENTO;TIPO;CAPACIDAD;ALMACENORIGEN (descárgala con el botón).' };
    }
    const idx = {};
    mapped.forEach((m, i) => { if (m && idx[m] === undefined) idx[m] = i; });

    const filas = [], invalidas = [];
    for (let i = 1; i < lineas.length; i++) {
        const raw = lineas[i];
        const cells = raw.split(delim);
        const get = (k) => (idx[k] != null ? (cells[idx[k]] || '').trim() : '');
        const ruta = get('ruta');
        const documento = get('documento').replace(/\s+/g, '');
        let tipo = get('tipo').toUpperCase();
        const pesoRaw = get('peso').replace(',', '.');
        const capRaw = get('capacidad').toUpperCase().replace(/\s*T$/,'').replace(',', '.');
        let almacen = get('almacen_origen').replace(/"/g, '').trim();
        if (/^\d$/.test(almacen)) almacen = '0' + almacen;   // Excel le quita el cero a "01"

        // fila totalmente vacía → ignorar en silencio
        if (!ruta && !documento && !tipo && !pesoRaw) continue;

        const motivos = [];
        if (!ruta) motivos.push('sin RUTA');
        if (!documento) motivos.push('sin DOCUMENTO');
        else if (!/^\d+$/.test(documento)) motivos.push('DOCUMENTO no numérico');
        if (!tipo) tipo = documento && documento.length >= 8 ? 'OV' : '';   // heurística suave; se valida abajo
        if (!TIPOS_OK.has(tipo)) motivos.push(`TIPO inválido ("${get('tipo')}") — usa OV o TR`);
        const peso = pesoRaw === '' ? null : Number(pesoRaw);
        if (pesoRaw !== '' && !Number.isFinite(peso)) motivos.push('PESO no numérico');
        const capacidad = capRaw === '' ? null : Number(capRaw);
        if (capRaw !== '' && !Number.isFinite(capacidad)) motivos.push('CAPACIDAD no numérica');
        if (!almacen) motivos.push('sin ALMACENORIGEN');

        if (motivos.length) { invalidas.push({ linea: i + 1, motivo: motivos.join(', '), raw }); continue; }
        filas.push({ linea: i + 1, ruta, documento, tipo, peso, capacidad, almacen_origen: almacen });
    }
    return { filas, invalidas, headerOk: true, delim, columnas: headerCells };
}

// Agrupa filas por ruta para el resumen.
function resumenPorRuta(filas) {
    const m = new Map();
    for (const f of filas) {
        if (!m.has(f.ruta)) m.set(f.ruta, { ruta: f.ruta, docs: 0, pesoKg: 0, capacidad: f.capacidad, almacenes: new Set() });
        const r = m.get(f.ruta);
        r.docs++; r.pesoKg += (f.peso || 0); if (f.almacen_origen) r.almacenes.add(f.almacen_origen);
        if (r.capacidad == null && f.capacidad != null) r.capacidad = f.capacidad;
    }
    return [...m.values()].map(r => ({ ruta: r.ruta, docs: r.docs, pesoKg: Math.round(r.pesoKg), capacidad: r.capacidad, almacenes: [...r.almacenes] }));
}

// ── POST /preview — parsea y devuelve el resumen (sin escribir nada) ──
router.post('/preview', async (req, res) => {
    try {
        const p = parsePlantilla(req.body && req.body.texto);
        if (p.error) return res.status(400).json({ error: p.error, columnas: p.columnas });
        const pais = paisDe(req);
        if (!pais) return res.status(400).json({ error: 'Selecciona un centro antes de cargar rutas: su país define en qué empresa de SAP se crean.' });
        await separarAlmacenesAjenos(p, pais);
        res.json({
            pais, paisNombre: EMPRESAS[pais],
            rutas: resumenPorRuta(p.filas),
            totalFilas: p.filas.length,
            totalRutas: new Set(p.filas.map(f => f.ruta)).size,
            invalidas: p.invalidas
        });
    } catch (e) { res.status(500).json({ error: 'No se pudo leer la plantilla: ' + e.message }); }
});

// ── POST /procesar — inserta en staging + lanza la creación en SAP ──
// Body: { texto, archivo?, fecha? (AAAA-MM-DD) }
router.post('/procesar', async (req, res) => {
    try {
        const cfg = stagingCfg();
        if (!cfg.ok) return res.status(503).json({ error: 'Staging no configurado en el app (PLAN_STAGING_URL / PLAN_STAGING_KEY)' });

        const p = parsePlantilla(req.body && req.body.texto);
        if (p.error) return res.status(400).json({ error: p.error });
        const pais = paisDe(req);
        if (!pais) return res.status(400).json({ error: 'Selecciona un centro antes de cargar rutas: su país define en qué empresa de SAP se crean.' });
        // La pantalla manda el país que mostró: si cambiaron de centro en otra pestaña, no se carga a otra empresa.
        if (req.body.pais && req.body.pais !== pais) return res.status(409).json({ error: `Cambiaste de centro: ahora estás en ${EMPRESAS[pais]}. Vuelve a subir el archivo.` });
        await separarAlmacenesAjenos(p, pais);
        if (!p.filas.length) return res.status(400).json({ error: 'No hay filas válidas para cargar.' });

        const fecha = (req.body && req.body.fecha && /^\d{4}-\d{2}-\d{2}$/.test(req.body.fecha)) ? req.body.fecha : null;
        const u = req.session.user;
        const archivo = String((req.body && req.body.archivo) || `App ${u.usuario || u.nombre || ''}`).trim().slice(0, 120);

        // Un lote_id por ruta (el robot crea un cuadro por ruta). lote fino = cleanup/estado por ruta.
        const porRuta = new Map();
        for (const f of p.filas) { if (!porRuta.has(f.ruta)) porRuta.set(f.ruta, crypto.randomUUID()); }

        const filas = p.filas.map(f => ({
            lote_id: porRuta.get(f.ruta),
            pais,
            archivo,
            ruta: f.ruta,
            peso: f.peso,
            documento: f.documento,
            tipo: f.tipo,
            capacidad: f.capacidad,
            almacen_origen: f.almacen_origen,
            fecha_carga: fecha,
            estado: 'pendiente'
        }));

        // 1) Insertar en Supabase rutas_staging
        const r = await fetch(`${cfg.base}/rest/v1/rutas_staging`, {
            method: 'POST',
            headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
            body: JSON.stringify(filas)
        });
        if (!r.ok) return res.status(502).json({ error: `Supabase ${r.status}: ${(await r.text().catch(() => '')).slice(0, 300)}` });

        // 2) Lanzar el proceso del Orquestador
        let robot = null, errorRobot = null;
        try { robot = await lanzarCreacionCuadros(u.usuario || u.nombre); } catch (e) { errorRobot = e.message; }

        const lotes = [...porRuta.entries()].map(([ruta, lote_id]) => ({ ruta, lote_id }));
        res.json({
            filasInsertadas: filas.length,
            totalRutas: lotes.length,
            omitidas: p.invalidas.length,
            archivo, fecha, pais,
            lotes,
            robot, errorRobot,
            nota: errorRobot
                ? 'Las rutas quedaron en el staging, pero el proceso no arrancó: avisa a TI para lanzarlo desde el Orquestador. No vuelvas a subir el archivo.'
                : `Se crea un cuadro por ruta en SAP ${EMPRESAS[pais]} y el app lo ingesta en ~5 min.`
        });
    } catch (e) { res.status(500).json({ error: 'Error al procesar: ' + e.message }); }
});

// ── GET /estado?lotes=a,b,c — conteo por estado de cada lote (para seguir el avance) ──
router.get('/estado', async (req, res) => {
    try {
        const cfg = stagingCfg();
        if (!cfg.ok) return res.status(503).json({ error: 'Staging no configurado' });
        const lotes = String(req.query.lotes || '').split(',').map(s => s.trim()).filter(Boolean);
        if (!lotes.length) return res.json({ lotes: [] });
        const inList = lotes.map(encodeURIComponent).join(',');
        const url = `${cfg.base}/rest/v1/rutas_staging?select=lote_id,ruta,estado,cuadro_docnum,error_msg&lote_id=in.(${inList})`;
        const r = await fetch(url, { headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}` } });
        if (!r.ok) return res.status(502).json({ error: `Supabase ${r.status}` });
        const rows = await r.json();
        const m = new Map();
        for (const x of rows) {
            if (!m.has(x.lote_id)) m.set(x.lote_id, { lote_id: x.lote_id, ruta: x.ruta, total: 0, pendiente: 0, completado: 0, error: 0, cuadros: new Set(), errores: [] });
            const g = m.get(x.lote_id);
            g.total++;
            if (x.estado === 'pendiente') g.pendiente++;
            else if (x.estado === 'completado') g.completado++;
            else if (x.estado === 'error') g.error++;
            if (x.cuadro_docnum && x.cuadro_docnum !== '0') g.cuadros.add(x.cuadro_docnum);
            if (x.error_msg) g.errores.push(x.error_msg);
        }
        res.json({ lotes: [...m.values()].map(g => ({ ...g, cuadros: [...g.cuadros], errores: [...new Set(g.errores)].slice(0, 3) })) });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
// Expuesto para pruebas unitarias (no afecta el routing).
module.exports._parsePlantilla = parsePlantilla;
module.exports._resumenPorRuta = resumenPorRuta;
