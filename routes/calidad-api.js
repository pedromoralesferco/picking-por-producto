// ============================================================
// Módulo Calidad — auditoría ciega por licencia (tarima). Fase inicial: estadística.
//
// 1. El auditor escanea o escribe una licencia de Lisa (Locations.Name, LicensePlate = 1).
//    El app solo confirma que existe y qué documentos lleva; NO devuelve qué productos
//    ni cuántos tiene (conteo ciego).
// 2. Agrega lo que cuenta línea por línea, buscando el artículo por SKU o descripción en
//    DW_VENTA.dbo.DIM_ARTICULOS (no consulta SAP).
// 3. Al guardar, el servidor compara contra Lisa y guarda la foto en
//    CalidadAuditoriaLicencia / CalidadAuditoriaLinea.
//
// Esperado de una licencia:
//   - 'Inventario': lo que Lisa tiene hoy en esa ubicación (Inventory). Es lo normal:
//     la tarima se audita antes de cargarla.
//   - 'Historial': si ya no tiene inventario (ya se despachó), lo que se pickeó en ella
//     según InventoryTransactionLog (PI + PIREQ − UNDOPI − UNDOPIREQ) de los últimos
//     7 días (las licencias se reutilizan). Las salidas (DL/REQDEL) no cuentan.
// La comparación es por producto (InternIdProduct = código SAP), sumando todos los
// documentos de la licencia.
//
// Solo lectura de Lisa y del DW; no bloquea despachos ni escribe a Lisa/SAP.
// ============================================================
const express = require('express');
const router = express.Router();
const { getPool, sql } = require('../db');
const { getLisaDb } = require('../config/paises');

const DIM_PAIS = { GT: 'Guatemala', SV: 'El Salvador', HN: 'Honduras', MX: 'Mexico' };
const RX_LICENCIA = /^[A-Za-z0-9][A-Za-z0-9._\-\/]{0,59}$/;
const RX_CODIGO = /^[A-Za-z0-9._\-\/]{1,50}$/;
const MAX_LINEAS = 200;
const TIPOS_PICK = "'PI','PIREQ','UNDOPI','UNDOPIREQ'";
// Las licencias de Lisa se reutilizan: del historial solo cuenta lo de los últimos días.
const DIAS_HISTORIAL = 7;
// Una auditoría anterior de la misma licencia cuenta como "ya auditada" solo si es reciente:
// pasado este plazo la licencia ya es otra tarima.
const DIAS_REAUDITORIA = 2;

function requireCalidad(req, res, next) {
    const u = req.session && req.session.user;
    if (!u) return res.status(401).json({ error: 'No autenticado' });
    if (u.rol === 'Admin' || (u.permisos && u.permisos.includes('calidad'))) return next();
    return res.status(403).json({ error: 'Sin permiso para Calidad' });
}
router.use(requireCalidad);

// Centro y país de trabajo: los de la sesión (el centro que eligió el usuario).
function contexto(req) {
    const u = req.session.user;
    const pais = DIM_PAIS[u.selectedPais] ? u.selectedPais : null;
    if (!u.selectedCentro || !pais) { const e = new Error('Elige un centro de distribución para auditar'); e.status = 400; throw e; }
    return { centro: u.selectedCentro, pais, lisa: getLisaDb(pais), dimPais: DIM_PAIS[pais] };
}

function fallo(res, err, msg) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    if (err && /Invalid object name 'dbo\.CalidadAuditoria/i.test(err.message || '')) {
        return res.status(503).json({ error: 'Falta correr sql/Calidad_Licencias_01.sql en la base del app' });
    }
    console.error(msg + ':', err && err.message);
    return res.status(500).json({ error: msg });
}

function licenciaValida(raw) {
    // Algunos escáneres anteponen el identificador de simbología (p. ej. "]C0"): se quita.
    const lic = String(raw == null ? '' : raw).trim().replace(/^\][A-Za-z][0-9]/, '').trim().toUpperCase();
    if (!RX_LICENCIA.test(lic)) { const e = new Error('Licencia inválida'); e.status = 400; throw e; }
    return lic;
}

// Licencia de Lisa por nombre. Devuelve { id, nombre } o null.
async function buscarLicencia(pool, ctx, lic) {
    const r = await pool.request().input('lic', sql.NVarChar(60), lic).query(`
        SELECT TOP 1 l.idLocation AS id, l.Name AS nombre
        FROM [server-sql].[${ctx.lisa}].dbo.Locations l WITH (NOLOCK)
        WHERE l.Name = @lic AND l.LicensePlate = 1
        ORDER BY l.idLocation DESC`);
    return r.recordset[0] || null;
}

// Documentos que Lisa pickeó en la licencia y el cuadro del app donde están.
async function documentosDe(pool, ctx, idLoc) {
    const r = await pool.request().input('id', sql.Int, idLoc).query(`
        SELECT CAST(g.DocNumSAP AS NVARCHAR(30)) AS Doc
        FROM [server-sql].[${ctx.lisa}].dbo.InventoryTransactionLog g WITH (NOLOCK)
        WHERE g.IDLocation = @id AND g.TransactionType IN (${TIPOS_PICK}) AND g.DocNumSAP IS NOT NULL
          AND g.DateTimeTransaction > DATEADD(DAY, -${DIAS_HISTORIAL}, GETDATE())
        GROUP BY g.DocNumSAP
        HAVING SUM(ISNULL(g.NewQty, 0) - ISNULL(g.OldQty, 0)) > 0`);
    const docs = r.recordset.map(x => String(x.Doc).trim()).filter(Boolean).sort();
    let cuadro = null;
    if (docs.length) {
        const req = pool.request().input('centro', sql.Int, ctx.centro).input('pais', sql.NVarChar(5), ctx.pais);
        const ps = docs.slice(0, 20).map((d, i) => { req.input('d' + i, sql.NVarChar(30), d); return '@d' + i; });
        const c = await req.query(`
            SELECT TOP 1 orp.RouteNumber
            FROM dbo.OrderPickingManagement opm
            JOIN dbo.OrderRoutePlan orp ON orp.ID_RoutePlan = opm.ID_RoutePlan
            WHERE opm.OV_Number IN (${ps.join(',')}) AND orp.Pais = @pais AND ISNULL(opm.NoDespachada, 0) = 0
            ORDER BY CASE WHEN orp.ID_Centro = @centro THEN 0 ELSE 1 END, orp.ID_RoutePlan DESC`);
        cuadro = c.recordset.length ? c.recordset[0].RouteNumber : null;
    }
    return { docs, cuadro };
}

// Esperado: Map código → cantidad, y la fuente.
async function esperadoDe(pool, ctx, idLoc) {
    const inv = await pool.request().input('id', sql.Int, idLoc).query(`
        SELECT LTRIM(RTRIM(p.InternIdProduct)) AS Codigo, SUM(i.Quantity) AS Cant
        FROM [server-sql].[${ctx.lisa}].dbo.Inventory i WITH (NOLOCK)
        JOIN [server-sql].[${ctx.lisa}].dbo.Product p WITH (NOLOCK) ON p.IdProduct = i.IDProduct
        WHERE i.idLocation = @id
        GROUP BY LTRIM(RTRIM(p.InternIdProduct))
        HAVING SUM(i.Quantity) > 0`);
    if (inv.recordset.length) return { fuente: 'Inventario', mapa: new Map(inv.recordset.map(x => [String(x.Codigo), Number(x.Cant)])) };
    const log = await pool.request().input('id', sql.Int, idLoc).query(`
        SELECT LTRIM(RTRIM(g.InternIDProduct)) AS Codigo, SUM(ISNULL(g.NewQty, 0) - ISNULL(g.OldQty, 0)) AS Cant
        FROM [server-sql].[${ctx.lisa}].dbo.InventoryTransactionLog g WITH (NOLOCK)
        WHERE g.IDLocation = @id AND g.TransactionType IN (${TIPOS_PICK})
          AND g.DateTimeTransaction > DATEADD(DAY, -${DIAS_HISTORIAL}, GETDATE())
        GROUP BY LTRIM(RTRIM(g.InternIDProduct))
        HAVING SUM(ISNULL(g.NewQty, 0) - ISNULL(g.OldQty, 0)) > 0`);
    return { fuente: 'Historial', mapa: new Map(log.recordset.map(x => [String(x.Codigo), Number(x.Cant)])) };
}

// Descripción y unidad de venta desde DIM_ARTICULOS para una lista de códigos.
async function articulos(pool, ctx, codigos) {
    const out = new Map();
    const lista = [...new Set(codigos)].filter(c => RX_CODIGO.test(c));
    for (let i = 0; i < lista.length; i += 100) {
        const req = pool.request().input('pais', sql.VarChar(30), ctx.dimPais);
        const ps = lista.slice(i, i + 100).map((c, k) => { req.input('c' + k, sql.NVarChar(50), c); return '@c' + k; });
        const r = await req.query(`
            SELECT [Codigo Producto] AS Codigo, Producto, [Nombre UM Vta] AS UM
            FROM DW_VENTA.dbo.DIM_ARTICULOS WITH (NOLOCK)
            WHERE Pais = @pais AND [Codigo Producto] COLLATE DATABASE_DEFAULT IN (${ps.join(',')})`);
        r.recordset.forEach(x => out.set(String(x.Codigo), { descripcion: x.Producto || null, um: x.UM || null }));
    }
    return out;
}

const redondear = n => Math.round(Number(n) * 1e4) / 1e4;

// GET /articulos?q= — buscar por SKU (empieza con) o descripción (contiene).
router.get('/articulos', async (req, res) => {
    try {
        const ctx = contexto(req);
        const q = String(req.query.q || '').trim();
        if (q.length < 2) return res.json([]);
        if (q.length > 60) return res.status(400).json({ error: 'Búsqueda muy larga' });
        const like = q.replace(/[\[\]%_]/g, ch => '[' + ch + ']');
        const palabras = like.split(/\s+/).filter(Boolean).slice(0, 5);
        const rq = getPool().request().input('pais', sql.VarChar(30), ctx.dimPais)
            .input('exacto', sql.NVarChar(60), q).input('ini', sql.NVarChar(70), like + '%');
        const conds = palabras.map((p, i) => { rq.input('p' + i, sql.NVarChar(70), '%' + p + '%'); return `Producto LIKE @p${i}`; });
        const out = await rq.query(`
                SELECT TOP 15 [Codigo Producto] AS codigo, Producto AS descripcion, [Nombre UM Vta] AS um
                FROM DW_VENTA.dbo.DIM_ARTICULOS WITH (NOLOCK)
                WHERE Pais = @pais AND ([Codigo Producto] LIKE @ini OR (${conds.join(' AND ')}))
                ORDER BY CASE WHEN [Codigo Producto] = @exacto THEN 0 WHEN [Codigo Producto] LIKE @ini THEN 1 ELSE 2 END,
                         CASE WHEN ISNULL(SkuInactivo, 'N') = 'Y' THEN 1 ELSE 0 END,
                         CASE WHEN [Codigo Producto] LIKE @ini THEN [Codigo Producto] END, Producto`);
        res.json(out.recordset);
    } catch (err) { fallo(res, err, 'Error al buscar artículos'); }
});

// GET /licencias/:lic — validar la licencia (sin revelar su contenido).
router.get('/licencias/:lic', async (req, res) => {
    try {
        const ctx = contexto(req);
        const lic = licenciaValida(req.params.lic);
        const pool = getPool();
        const l = await buscarLicencia(pool, ctx, lic);
        if (!l) return res.status(404).json({ error: `La licencia ${lic} no existe en Lisa` });
        const esp = await esperadoDe(pool, ctx, l.id);
        if (!esp.mapa.size) return res.status(422).json({ error: `Lisa no tiene producto registrado en la licencia ${lic}` });
        const { docs, cuadro } = await documentosDe(pool, ctx, l.id);
        const prev = await pool.request().input('lic', sql.NVarChar(60), l.nombre).input('pais', sql.NVarChar(5), ctx.pais).query(`
            SELECT COUNT(*) AS n, MAX(Fecha) AS ultima FROM dbo.CalidadAuditoriaLicencia WHERE Licencia = @lic AND Pais = @pais
              AND Fecha >= DATEADD(DAY, -${DIAS_REAUDITORIA}, GETDATE())`);
        res.json({
            licencia: l.nombre, documentos: docs, cuadro,
            despachada: esp.fuente === 'Historial',
            auditoriasPrevias: prev.recordset[0].n, ultimaAuditoria: prev.recordset[0].ultima
        });
    } catch (err) { fallo(res, err, 'Error al buscar la licencia'); }
});

// POST /auditorias { licencia, lineas: [{ codigo, cantidad }], inicio } — guarda y devuelve el resultado.
router.post('/auditorias', async (req, res) => {
    try {
        const ctx = contexto(req);
        const lic = licenciaValida(req.body && req.body.licencia);
        const brutas = Array.isArray(req.body && req.body.lineas) ? req.body.lineas : [];
        if (!brutas.length) return res.status(400).json({ error: 'Agrega al menos una línea' });
        if (brutas.length > MAX_LINEAS) return res.status(400).json({ error: `Máximo ${MAX_LINEAS} líneas` });
        const contado = new Map();
        for (const b of brutas) {
            const codigo = String(b && b.codigo || '').trim();
            const cant = Number(b && b.cantidad);
            if (!RX_CODIGO.test(codigo)) return res.status(400).json({ error: `Código inválido: ${codigo || '(vacío)'}` });
            if (!Number.isFinite(cant) || cant < 0 || cant > 1e6) return res.status(400).json({ error: `Cantidad inválida para ${codigo}` });
            contado.set(codigo, redondear((contado.get(codigo) || 0) + cant));
        }
        // Duración del conteo: la manda el navegador en segundos (no su reloj, que puede estar desfasado).
        const seg = Number(req.body.segundos);
        const segundos = Number.isFinite(seg) && seg >= 0 && seg <= 12 * 3600 ? Math.round(seg) : null;

        const pool = getPool();
        const l = await buscarLicencia(pool, ctx, lic);
        if (!l) return res.status(404).json({ error: `La licencia ${lic} no existe en Lisa` });
        const esp = await esperadoDe(pool, ctx, l.id);
        if (!esp.mapa.size) return res.status(422).json({ error: `Lisa no tiene producto registrado en la licencia ${lic}` });

        const arts = await articulos(pool, ctx, [...contado.keys(), ...esp.mapa.keys()]);
        const desconocidos = [...contado.keys()].filter(c => !arts.has(c) && !esp.mapa.has(c));
        if (desconocidos.length) return res.status(400).json({ error: `No existe en el catálogo: ${desconocidos.join(', ')}` });
        const { docs, cuadro } = await documentosDe(pool, ctx, l.id);

        // Comparación por producto
        const codigos = [...new Set([...esp.mapa.keys(), ...contado.keys()])];
        const lineas = codigos.map(c => {
            const e = redondear(esp.mapa.get(c) || 0), k = contado.has(c) ? contado.get(c) : 0;
            const estado = e === 0 ? 'No esperado' : k === e ? 'Correcto' : k < e ? 'Faltante' : 'Sobrante';
            const a = arts.get(c) || {};
            return { codigo: c, descripcion: a.descripcion || null, um: a.um || null, esperado: e, contado: k, diferencia: redondear(k - e), estado };
        }).filter(x => !(x.estado === 'No esperado' && x.contado === 0));
        const orden = { 'No esperado': 0, Faltante: 1, Sobrante: 2, Correcto: 3 };
        lineas.sort((a, b) => orden[a.estado] - orden[b.estado] || a.codigo.localeCompare(b.codigo));
        const cuenta = est => lineas.filter(x => x.estado === est).length;
        const r = {
            lineasEsperadas: esp.mapa.size,
            lineasContadas: [...contado.values()].filter(v => v > 0).length,
            correctas: cuenta('Correcto'), faltante: cuenta('Faltante'), sobrante: cuenta('Sobrante'), noEsperadas: cuenta('No esperado'),
            unidadesEsperadas: redondear([...esp.mapa.values()].reduce((s, v) => s + v, 0)),
            unidadesContadas: redondear([...contado.values()].reduce((s, v) => s + v, 0))
        };
        r.resultado = lineas.every(x => x.estado === 'Correcto') ? 'Correcto' : 'Con diferencias';

        const u = req.session.user;
        const tx = new sql.Transaction(pool);
        await tx.begin();
        let id;
        try {
            // Intento: cuántas veces se ha auditado ya esta licencia (bloqueo para no repetir número).
            const prev = await new sql.Request(tx).input('lic', sql.NVarChar(60), l.nombre).input('pais', sql.NVarChar(5), ctx.pais)
                .query(`SELECT COUNT(*) AS n FROM dbo.CalidadAuditoriaLicencia WITH (UPDLOCK, HOLDLOCK)
                        WHERE Licencia = @lic AND Pais = @pais AND Fecha >= DATEADD(DAY, -${DIAS_REAUDITORIA}, GETDATE())`);
            r.intento = prev.recordset[0].n + 1;
            const h = await new sql.Request(tx)
                .input('lic', sql.NVarChar(60), l.nombre).input('idloc', sql.Int, l.id)
                .input('centro', sql.Int, ctx.centro).input('pais', sql.NVarChar(5), ctx.pais)
                .input('docs', sql.NVarChar(400), docs.join(', ').slice(0, 400) || null).input('rn', sql.Int, cuadro)
                .input('fuente', sql.NVarChar(20), esp.fuente)
                .input('le', sql.Int, r.lineasEsperadas).input('lc', sql.Int, r.lineasContadas).input('ok', sql.Int, r.correctas)
                .input('lf', sql.Int, r.faltante).input('ls', sql.Int, r.sobrante).input('ln', sql.Int, r.noEsperadas)
                .input('ue', sql.Decimal(19, 6), r.unidadesEsperadas).input('uc', sql.Decimal(19, 6), r.unidadesContadas)
                .input('res', sql.NVarChar(20), r.resultado).input('uid', sql.Int, u.id || null)
                .input('aud', sql.NVarChar(120), (u.nombre || u.nombreUsuario || '').slice(0, 120) || null)
                .input('seg', sql.Int, segundos).input('intento', sql.Int, r.intento)
                .query(`
                    INSERT INTO dbo.CalidadAuditoriaLicencia
                        (Licencia, IDLocationLisa, ID_Centro, Pais, Documentos, RouteNumber, FuenteEsperado,
                         LineasEsperadas, LineasContadas, LineasCorrectas, LineasFaltante, LineasSobrante, LineasNoEsperadas,
                         UnidadesEsperadas, UnidadesContadas, Intento, Resultado, ID_Usuario, Auditor, FechaInicio)
                    OUTPUT INSERTED.ID_Auditoria
                    VALUES (@lic, @idloc, @centro, @pais, @docs, @rn, @fuente, @le, @lc, @ok, @lf, @ls, @ln, @ue, @uc, @intento, @res, @uid, @aud,
                            CASE WHEN @seg IS NULL THEN NULL ELSE DATEADD(SECOND, -@seg, GETDATE()) END)`);
            id = h.recordset[0].ID_Auditoria;
            for (const x of lineas) {
                await new sql.Request(tx)
                    .input('id', sql.Int, id).input('cod', sql.NVarChar(50), x.codigo)
                    .input('des', sql.NVarChar(200), x.descripcion ? String(x.descripcion).slice(0, 200) : null)
                    .input('e', sql.Decimal(19, 6), x.esperado).input('k', sql.Decimal(19, 6), x.contado).input('est', sql.NVarChar(20), x.estado)
                    .query(`INSERT INTO dbo.CalidadAuditoriaLinea (ID_Auditoria, ItemCode, Descripcion, Esperado, Contado, Estado)
                            VALUES (@id, @cod, @des, @e, @k, @est)`);
            }
            await tx.commit();
        } catch (e) { try { await tx.rollback(); } catch (_) { /* ya revertida */ } throw e; }

        res.json({ id, licencia: l.nombre, documentos: docs, cuadro, fuente: esp.fuente, ...r, lineas });
    } catch (err) { fallo(res, err, 'Error al guardar la auditoría'); }
});

// GET /auditorias?dias=7 — historial del centro con indicadores.
router.get('/auditorias', async (req, res) => {
    try {
        const ctx = contexto(req);
        const dias = Math.min(Math.max(parseInt(req.query.dias, 10) || 7, 1), 90);
        const r = await getPool().request().input('centro', sql.Int, ctx.centro).input('dias', sql.Int, dias).query(`
            SELECT TOP 300 ID_Auditoria AS id, Licencia AS licencia, Documentos AS documentos, RouteNumber AS cuadro,
                   FuenteEsperado AS fuente, LineasEsperadas AS lineasEsperadas, LineasContadas AS lineasContadas,
                   LineasCorrectas AS correctas, LineasFaltante AS faltante, LineasSobrante AS sobrante,
                   LineasNoEsperadas AS noEsperadas, UnidadesEsperadas AS unidadesEsperadas, UnidadesContadas AS unidadesContadas,
                   Intento AS intento, Resultado AS resultado, Auditor AS auditor, Fecha AS fecha,
                   CASE WHEN FechaInicio IS NULL THEN NULL ELSE DATEDIFF(SECOND, FechaInicio, Fecha) END AS segundos
            FROM dbo.CalidadAuditoriaLicencia
            WHERE ID_Centro = @centro AND Fecha >= DATEADD(DAY, -@dias, CAST(GETDATE() AS DATE))
            ORDER BY Fecha DESC`);
        const a = r.recordset;
        // Indicadores solo con la primera auditoría de cada licencia: en las siguientes el auditor
        // ya pudo ver lo esperado (en el resultado o en el historial), así que no son ciegas.
        const p = a.filter(x => x.intento === 1);
        const n = p.length, ok = p.filter(x => x.resultado === 'Correcto').length;
        const le = p.reduce((s, x) => s + x.lineasEsperadas, 0), lok = p.reduce((s, x) => s + x.correctas, 0);
        res.json({
            dias,
            indicadores: {
                tarimas: n,
                tarimasCorrectas: ok,
                pctTarimasCorrectas: n ? Math.round(ok * 1000 / n) / 10 : null,
                pctLineasCorrectas: le ? Math.round(lok * 1000 / le) / 10 : null,
                reauditorias: a.length - p.length
            },
            auditorias: a
        });
    } catch (err) { fallo(res, err, 'Error al leer las auditorías'); }
});

// GET /auditorias/:id — detalle de una auditoría guardada.
router.get('/auditorias/:id', async (req, res) => {
    try {
        const ctx = contexto(req);
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ error: 'Auditoría inválida' });
        const pool = getPool();
        const h = await pool.request().input('id', sql.Int, id).input('centro', sql.Int, ctx.centro).query(`
            SELECT ID_Auditoria AS id, Licencia AS licencia, Documentos AS documentos, RouteNumber AS cuadro, FuenteEsperado AS fuente,
                   LineasEsperadas AS lineasEsperadas, LineasContadas AS lineasContadas, LineasCorrectas AS correctas,
                   LineasFaltante AS faltante, LineasSobrante AS sobrante, LineasNoEsperadas AS noEsperadas,
                   UnidadesEsperadas AS unidadesEsperadas, UnidadesContadas AS unidadesContadas, Resultado AS resultado,
                   Intento AS intento, Auditor AS auditor, Fecha AS fecha
            FROM dbo.CalidadAuditoriaLicencia WHERE ID_Auditoria = @id AND ID_Centro = @centro`);
        if (!h.recordset.length) return res.status(404).json({ error: 'Auditoría no encontrada' });
        const l = await pool.request().input('id', sql.Int, id).query(`
            SELECT ItemCode AS codigo, Descripcion AS descripcion, Esperado AS esperado, Contado AS contado,
                   Contado - Esperado AS diferencia, Estado AS estado
            FROM dbo.CalidadAuditoriaLinea WHERE ID_Auditoria = @id
            ORDER BY CASE Estado WHEN 'No esperado' THEN 0 WHEN 'Faltante' THEN 1 WHEN 'Sobrante' THEN 2 ELSE 3 END, ItemCode`);
        res.json({ ...h.recordset[0], documentos: h.recordset[0].documentos ? h.recordset[0].documentos.split(', ') : [], lineas: l.recordset });
    } catch (err) { fallo(res, err, 'Error al leer la auditoría'); }
});

module.exports = router;
