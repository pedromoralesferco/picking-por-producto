// ============================================================
// Módulo Rutas Locales — cada bodega (tienda/sucursal) planifica sus entregas.
//
// Backlog de una bodega = OV en preparación (U_Estado2 = '03'), abiertas, con forma
// de envío RUTA (22) o FLETE LOCAL (54) y líneas abiertas en esa bodega
// (RDR1.WhsCode). Una OV tiene todas sus líneas en una sola bodega (verificado en
// SAP el 2026-12-08), así que cada OV pertenece a una bodega.
//
// Solo líneas entregables: se omiten los artículos no inventariables (OITM.InvntItem = 'N',
// p. ej. FLETE o SERVICIOS ADMINISTRATIVOS). Una OV que solo tiene esas líneas no aparece.
//
// Si el OMS surtió la OV con un traslado desde otra bodega, se muestra la solicitud
// de traslado ligada a su anticipo (OWTQ.U_Anticipo → DPI1 → ORDR) con destino a
// esta bodega, y la fecha en que llegó (transferencia OWTR basada en ella).
//
// Acceso: las tiendas son centros de tipo 'Tienda' (CentroDistribucion.Tipo,
// Codigo = OWHS.WhsCode). Cada usuario ve las tiendas que tiene en UsuarioCentro;
// los Admin, todas. HUB, Zona 5, Toto y demás CEDI nunca aparecen aquí.
// Solo lectura de SAP; no escribe nada.
// ============================================================
const express = require('express');
const router = express.Router();
const { getPool, sql } = require('../db');
const { getSapDb } = require('../config/paises');

const FORMAS = { 22: 'Ruta', 54: 'Flete local' };
const RX_BODEGA = /^[A-Za-z0-9-]{1,8}$/;
const PAIS = 'GT';   // por ahora solo Guatemala (sboferco)
const { adminVePais } = require('../config/roles');

function requireRutasLocales(req, res, next) {
    const u = req.session && req.session.user;
    if (!u) return res.status(401).json({ error: 'No autenticado' });
    if (u.rol === 'Admin' || (u.permisos && u.permisos.includes('rutas_locales'))) return next();
    return res.status(403).json({ error: 'Sin permiso para Rutas Locales' });
}

// Tiendas del usuario: [{ id, codigo, nombre }]. Se leen de la base en cada consulta (no
// de la sesión) para que un cambio del administrador aplique sin volver a iniciar sesión.
async function tiendasDe(pool, u) {
    // Admin: todas las tiendas de Guatemala solo si Guatemala es uno de sus países.
    if (u.rol === 'Admin' && !adminVePais(u, PAIS)) return [];
    const r = u.rol === 'Admin'
        ? await pool.request().query(`
            SELECT ID_Centro, Codigo, Nombre FROM dbo.CentroDistribucion
            WHERE Tipo = 'Tienda' AND Pais = '${PAIS}' AND Codigo IS NOT NULL AND ISNULL(Activo, 1) = 1`)
        : await pool.request().input('id', sql.Int, u.id).query(`
            SELECT c.ID_Centro, c.Codigo, c.Nombre FROM dbo.UsuarioCentro uc
            JOIN dbo.CentroDistribucion c ON c.ID_Centro = uc.ID_Centro
            WHERE uc.ID_Usuario = @id AND c.Tipo = 'Tienda' AND c.Pais = '${PAIS}' AND c.Codigo IS NOT NULL AND ISNULL(c.Activo, 1) = 1`);
    return r.recordset
        .map(x => ({ id: x.ID_Centro, codigo: String(x.Codigo).trim(), nombre: x.Nombre }))
        .filter(t => RX_BODEGA.test(t.codigo));
}
async function tiendaValidada(pool, req, codigo) {
    const bodega = String(codigo != null ? codigo : (req.query.bodega || req.params.bodega || '')).trim();
    if (!RX_BODEGA.test(bodega)) { const e = new Error('Bodega inválida'); e.status = 400; throw e; }
    const tiendas = await tiendasDe(pool, req.session.user);
    const t = tiendas.find(x => x.codigo === bodega);
    if (!t) { const e = new Error('No tienes acceso a esta tienda'); e.status = 403; throw e; }
    return t;
}
async function validarBodega(pool, req) { return (await tiendaValidada(pool, req)).codigo; }
// Teléfono del cliente: el campo "Celular" de la OV (ORDR.U_Celular), igual que en el resto
// del app (confirmación de entregas, notificaciones). Menos de 8 caracteres = basura.
function telefonoOV(v) {
    const t = String(v == null ? '' : v).trim();
    return t.length >= 8 ? t.slice(0, 30) : null;
}
function fallo(res, err, donde) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('rutas-locales:', donde, err);
    return res.status(500).json({ error: 'Error al consultar los datos. Si sigue, revisa el registro del servidor.' });
}
// OPENQUERY: la consulta corre entera en SAP (usa sus índices). Los valores que se
// insertan en el texto están validados arriba (bodega: alfanumérica; DocNum: entero).
async function openQuery(pool, inner) {
    const q = inner.replace(/\s+/g, ' ').trim();
    if (q.length > 7900) throw new Error('OPENQUERY: consulta demasiado larga');
    const r = await pool.request().query(`SELECT * FROM OPENQUERY([server-sql], '${q.replace(/'/g, "''")}')`);
    return r.recordset;
}

// GET /api/rutas-locales/bodegas — tiendas del usuario con su backlog. Cada usuario ve
// todas sus tiendas asignadas, aunque estén en cero.
router.get('/bodegas', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const tiendas = await tiendasDe(pool, req.session.user);
        if (!tiendas.length) return res.json({ bodegas: [], seleccionada: null });
        const db = getSapDb(PAIS);
        const filas = await openQuery(pool, `
            SELECT l.WhsCode, COUNT(DISTINCT r.DocEntry) AS Pedidos, SUM(l.OpenQty * ISNULL(i.SWeight1, 0)) AS Kg,
                   COUNT(DISTINCT CASE WHEN r.DocDueDate < CAST(GETDATE() AS date) THEN r.DocEntry END) AS Vencidos
            FROM ${db}.dbo.ORDR r WITH (NOLOCK)
            JOIN ${db}.dbo.RDR1 l WITH (NOLOCK) ON l.DocEntry = r.DocEntry AND l.LineStatus = 'O'
            JOIN ${db}.dbo.OITM i WITH (NOLOCK) ON i.ItemCode = l.ItemCode AND i.InvntItem = 'Y'
            WHERE r.U_Estado2 = '03' AND r.DocStatus = 'O' AND r.CANCELED = 'N' AND r.TrnspCode IN (22, 54)
              AND l.WhsCode IN (${tiendas.map(t => `'${t.codigo}'`).join(',')})
            GROUP BY l.WhsCode`);
        const por = Object.fromEntries(filas.map(f => [String(f.WhsCode).trim(), f]));
        const lista = tiendas.map(t => {
            const f = por[t.codigo] || {};
            return { codigo: t.codigo, nombre: t.nombre, pedidos: f.Pedidos || 0, kg: Math.round(Number(f.Kg) || 0), vencidos: f.Vencidos || 0 };
        }).sort((a, b) => b.pedidos - a.pedidos || a.codigo.localeCompare(b.codigo, 'es', { numeric: true }));
        // La tienda elegida en la selección de centro abre primero.
        const sel = tiendas.find(t => t.id === req.session.user.selectedCentro);
        res.json({ bodegas: lista, seleccionada: sel ? sel.codigo : null });
    } catch (err) { fallo(res, err, 'GET /bodegas'); }
});

// GET /api/rutas-locales/backlog?bodega=09 — pedidos por entregar, más antiguos primero
// Backlog en vivo de una tienda (SAP). Lo usan la pantalla y las rutas (para validar y
// guardar la foto de cada pedido al agregarlo).
async function backlogDe(pool, bodega) {
        const db = getSapDb(PAIS);
        const filas = await openQuery(pool, `
            SELECT r.DocNum AS OV, r.DocEntry, r.DocDueDate AS FechaEntrega, r.DocDate AS FechaDoc, r.TrnspCode,
                   r.CardCode, r.CardName, r.U_SUCURSAL AS Sucursal, s.Name AS SucursalNombre, r.U_SF_MUNI AS Municipio,
                   CAST(r.Address2 AS nvarchar(300)) AS Direccion, LEFT(CAST(r.Comments AS nvarchar(300)), 300) AS Comentarios,
                   r.U_Celular AS Celular, p.SlpName AS Vendedor,
                   SUM(l.OpenQty * ISNULL(i.SWeight1, 0)) AS Kg, COUNT(*) AS Lineas,
                   tr.DocNum AS TR, tr.DocStatus AS TREstado, tr.Origen AS TROrigen, tr.Llego AS TRLlego
            FROM ${db}.dbo.ORDR r WITH (NOLOCK)
            JOIN ${db}.dbo.RDR1 l WITH (NOLOCK) ON l.DocEntry = r.DocEntry AND l.LineStatus = 'O' AND l.WhsCode = '${bodega}'
            JOIN ${db}.dbo.OITM i WITH (NOLOCK) ON i.ItemCode = l.ItemCode AND i.InvntItem = 'Y'
            LEFT JOIN ${db}.dbo.[@SUCURSAL] s WITH (NOLOCK) ON s.Code = r.U_SUCURSAL
            LEFT JOIN ${db}.dbo.OSLP p WITH (NOLOCK) ON p.SlpCode = r.SlpCode
            OUTER APPLY (SELECT TOP 1 t.DocNum, t.DocStatus, t.Filler AS Origen,
                           (SELECT MIN(w.DocDate) FROM ${db}.dbo.WTR1 w1 WITH (NOLOCK) JOIN ${db}.dbo.OWTR w WITH (NOLOCK) ON w.DocEntry = w1.DocEntry
                            WHERE w1.BaseType = 1250000001 AND w1.BaseEntry = t.DocEntry AND w.CANCELED = 'N') AS Llego
                         FROM ${db}.dbo.DPI1 a WITH (NOLOCK) JOIN ${db}.dbo.OWTQ t WITH (NOLOCK) ON t.U_Anticipo = a.DocEntry
                         WHERE a.BaseType = 17 AND a.BaseEntry = r.DocEntry AND t.CANCELED = 'N' AND t.ToWhsCode = '${bodega}'
                         ORDER BY t.DocEntry DESC) tr
            WHERE r.U_Estado2 = '03' AND r.DocStatus = 'O' AND r.CANCELED = 'N' AND r.TrnspCode IN (22, 54)
            GROUP BY r.DocNum, r.DocEntry, r.DocDueDate, r.DocDate, r.TrnspCode, r.CardCode, r.CardName, r.U_SUCURSAL, s.Name, r.U_SF_MUNI,
                     CAST(r.Address2 AS nvarchar(300)), LEFT(CAST(r.Comments AS nvarchar(300)), 300), r.U_Celular, p.SlpName,
                     tr.DocNum, tr.DocStatus, tr.Origen, tr.Llego`);
        const pedidos = filas
            .map(f => ({
                ov: f.OV, fechaEntrega: f.FechaEntrega, fechaDoc: f.FechaDoc,
                forma: FORMAS[f.TrnspCode] || String(f.TrnspCode), formaCodigo: f.TrnspCode,
                clienteCodigo: f.CardCode, cliente: f.CardName,
                sucursal: f.Sucursal, sucursalNombre: f.SucursalNombre, municipio: f.Municipio,
                direccion: f.Direccion ? String(f.Direccion).replace(/[\r\n]+/g, ' ').trim() : null,
                comentarios: f.Comentarios ? String(f.Comentarios).replace(/[\r\n]+/g, ' ').trim() : null,
                telefono: telefonoOV(f.Celular), vendedor: f.Vendedor || null,
                kg: Math.round((Number(f.Kg) || 0) * 10) / 10, lineas: f.Lineas,
                tr: f.TR ? { numero: f.TR, origen: f.TROrigen, abierto: f.TREstado === 'O', llego: f.TRLlego } : null
            }))
            .sort((a, b) => new Date(a.fechaEntrega) - new Date(b.fechaEntrega) || a.ov - b.ov);
        return pedidos;
}

// OV que ya están en una ruta viva de la tienda: { ov: { id, nombre, estado } }
async function enRutaDe(pool, idCentro) {
    const r = await pool.request().input('c', sql.Int, idCentro).query(`
        SELECT gp.OV, g.ID_Ruta, g.Codigo, g.Nombre, g.Estado
        FROM dbo.RutaLocalPedido gp JOIN dbo.RutaLocal g ON g.ID_Ruta = gp.ID_Ruta
        WHERE gp.ID_Centro = @c AND gp.FechaQuitado IS NULL AND g.Estado <> 'Anulada'`);
    return Object.fromEntries(r.recordset.map(x => [x.OV, { id: x.ID_Ruta, codigo: x.Codigo, nombre: x.Nombre, estado: x.Estado }]));
}

router.get('/backlog', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const tienda = await tiendaValidada(pool, req);
        const pedidos = await backlogDe(pool, tienda.codigo);
        // Cada pedido dice si ya está en una ruta (si la tabla aún no existe, ninguno lo está).
        let enRuta = {};
        try { enRuta = await enRutaDe(pool, tienda.id); } catch (e) { /* sin sql/RutasLocales_02_Rutas.sql */ }
        pedidos.forEach(p => { p.ruta = enRuta[p.ov] || null; });
        res.json({ bodega: tienda.codigo, consultado: new Date(), pedidos });
    } catch (err) { fallo(res, err, 'GET /backlog'); }
});

// GET /api/rutas-locales/pedido/:ov?bodega=09 — detalle de una OV de la bodega
router.get('/pedido/:ov', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const bodega = await validarBodega(pool, req);
        const ov = parseInt(req.params.ov);
        if (!Number.isInteger(ov) || ov <= 0) return res.status(400).json({ error: 'OV inválida' });
        const db = getSapDb(PAIS);
        const cab = await openQuery(pool, `
            SELECT TOP 1 r.DocNum, r.DocEntry, r.DocDate, r.DocDueDate, r.TrnspCode, h.TrnspName, r.CardCode, r.CardName,
                   r.U_Celular AS Celular, CAST(r.Address2 AS nvarchar(400)) AS Direccion, r.U_SF_MUNI AS Municipio,
                   CAST(r.Comments AS nvarchar(500)) AS Comentarios, p.SlpName AS Asesor, r.U_SUCURSAL AS Sucursal, s.Name AS SucursalNombre,
                   r.U_Estado2, r.DocStatus
            FROM ${db}.dbo.ORDR r WITH (NOLOCK)
            LEFT JOIN ${db}.dbo.OCRD c WITH (NOLOCK) ON c.CardCode = r.CardCode
            LEFT JOIN ${db}.dbo.OSLP p WITH (NOLOCK) ON p.SlpCode = r.SlpCode
            LEFT JOIN ${db}.dbo.OSHP h WITH (NOLOCK) ON h.TrnspCode = r.TrnspCode
            LEFT JOIN ${db}.dbo.[@SUCURSAL] s WITH (NOLOCK) ON s.Code = r.U_SUCURSAL
            WHERE r.DocNum = ${ov} AND r.CANCELED = 'N'
              AND EXISTS (SELECT 1 FROM ${db}.dbo.RDR1 x WITH (NOLOCK) WHERE x.DocEntry = r.DocEntry AND x.WhsCode = '${bodega}')`);
        if (!cab.length) return res.status(404).json({ error: `La OV ${ov} no es de la bodega ${bodega}` });
        const h = cab[0];
        const lineas = await openQuery(pool, `
            SELECT l.LineNum, l.ItemCode, l.Dscription, l.Quantity, l.OpenQty, l.unitMsr, l.LineStatus,
                   l.OpenQty * ISNULL(i.SWeight1, 0) AS Kg, ISNULL(w.OnHand, 0) AS Existencia
            FROM ${db}.dbo.RDR1 l WITH (NOLOCK)
            JOIN ${db}.dbo.OITM i WITH (NOLOCK) ON i.ItemCode = l.ItemCode AND i.InvntItem = 'Y'
            LEFT JOIN ${db}.dbo.OITW w WITH (NOLOCK) ON w.ItemCode = l.ItemCode AND w.WhsCode = l.WhsCode
            WHERE l.DocEntry = ${parseInt(h.DocEntry)} AND l.WhsCode = '${bodega}'
            ORDER BY l.LineNum`);
        const tras = await openQuery(pool, `
            SELECT t.DocNum, t.DocDate, t.DocStatus, t.Filler AS Origen, t.ToWhsCode AS Destino, wo.WhsName AS OrigenNombre,
                   (SELECT MIN(w.DocDate) FROM ${db}.dbo.WTR1 w1 WITH (NOLOCK) JOIN ${db}.dbo.OWTR w WITH (NOLOCK) ON w.DocEntry = w1.DocEntry
                    WHERE w1.BaseType = 1250000001 AND w1.BaseEntry = t.DocEntry AND w.CANCELED = 'N') AS Llego
            FROM ${db}.dbo.OWTQ t WITH (NOLOCK)
            LEFT JOIN ${db}.dbo.OWHS wo WITH (NOLOCK) ON wo.WhsCode = t.Filler
            WHERE t.CANCELED = 'N'
              AND t.U_Anticipo IN (SELECT a.DocEntry FROM ${db}.dbo.DPI1 a WITH (NOLOCK) WHERE a.BaseType = 17 AND a.BaseEntry = ${parseInt(h.DocEntry)})
            ORDER BY t.DocEntry DESC`);
        res.json({
            bodega,
            pedido: {
                ov: h.DocNum, fechaDoc: h.DocDate, fechaEntrega: h.DocDueDate, forma: FORMAS[h.TrnspCode] || h.TrnspName,
                clienteCodigo: h.CardCode, cliente: h.CardName, telefono: telefonoOV(h.Celular),
                direccion: h.Direccion, municipio: h.Municipio, comentarios: h.Comentarios, asesor: h.Asesor,
                sucursal: h.Sucursal, sucursalNombre: h.SucursalNombre, enPreparacion: h.U_Estado2 === '03', abierta: h.DocStatus === 'O'
            },
            lineas: lineas.map(l => ({
                linea: l.LineNum, codigo: l.ItemCode, descripcion: l.Dscription, unidad: l.unitMsr,
                cantidad: Number(l.Quantity), pendiente: Number(l.OpenQty), abierta: l.LineStatus === 'O',
                kg: Math.round((Number(l.Kg) || 0) * 10) / 10, existencia: Number(l.Existencia)
            })),
            traslados: tras.map(t => ({ numero: t.DocNum, fecha: t.DocDate, abierto: t.DocStatus === 'O', origen: t.Origen, origenNombre: t.OrigenNombre, destino: t.Destino, llego: t.Llego }))
        });
    } catch (err) { fallo(res, err, 'GET /pedido/:ov'); }
});

// ══════════════════════════════════════════
// Planificación rápida: rutas de la tienda (futuros cuadros de ruta)
// ══════════════════════════════════════════
function usuarioDe(req) { const u = req.session.user; return String(u.nombre || u.nombreUsuario || 'Sistema').slice(0, 100); }
function listaOV(v) {
    const ovs = [...new Set((Array.isArray(v) ? v : []).map(n => parseInt(n)).filter(n => Number.isInteger(n) && n > 0))];
    if (!ovs.length) { const e = new Error('Selecciona al menos un pedido'); e.status = 400; throw e; }
    if (ovs.length > 300) { const e = new Error('Demasiados pedidos en una sola operación'); e.status = 400; throw e; }
    return ovs;
}
// Fecha para una columna DATE. Un texto 'AAAA-MM-DD' se toma como fecha local: new Date('2026-12-11')
// sería medianoche UTC y, con la hora de Guatemala, se guardaría como el día anterior.
function fechaSQL(f) {
    if (!f) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(f));
    const d = m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(f);
    return isNaN(d) ? null : d;
}
// Ruta de una tienda a la que el usuario tiene acceso, en Borrador (se puede editar).
async function rutaEditable(pool, req) {
    const id = parseInt(req.params.id);
    if (!id) { const e = new Error('Ruta inválida'); e.status = 400; throw e; }
    const r = await pool.request().input('id', sql.Int, id)
        .query(`SELECT ID_Ruta, ID_Centro, WhsCode, Nombre, Estado FROM dbo.RutaLocal WHERE ID_Ruta = @id`);
    const g = r.recordset[0];
    if (!g) { const e = new Error('Ruta no encontrada'); e.status = 404; throw e; }
    const tienda = await tiendaValidada(pool, req, g.WhsCode);
    if (g.Estado !== 'Borrador') { const e = new Error('La ruta ya no se puede modificar (' + g.Estado + ')'); e.status = 409; throw e; }
    return { ...g, tienda };
}
// Agrega OV del backlog vivo a una ruta, guardando su foto. Rechaza las que no están en el
// backlog de la tienda o que ya están en otra ruta (el índice único lo garantiza).
async function agregarARuta(pool, tx, ruta, ovs, req) {
    const backlog = Object.fromEntries((await backlogDe(pool, ruta.WhsCode)).map(p => [p.ov, p]));
    const fuera = ovs.filter(ov => !backlog[ov]);
    if (fuera.length) { const e = new Error('Estos pedidos ya no están en el backlog de la tienda: ' + fuera.join(', ')); e.status = 409; throw e; }
    const ord = await new sql.Request(tx).input('g', sql.Int, ruta.ID_Ruta)
        .query(`SELECT ISNULL(MAX(Orden), 0) AS m FROM dbo.RutaLocalPedido WHERE ID_Ruta = @g AND FechaQuitado IS NULL`);
    let orden = ord.recordset[0].m;
    for (const ov of ovs) {
        const p = backlog[ov];
        try {
            await new sql.Request(tx)
                .input('g', sql.Int, ruta.ID_Ruta).input('c', sql.Int, ruta.ID_Centro).input('ov', sql.Int, ov).input('o', sql.Int, ++orden)
                .input('cli', sql.NVarChar(150), String(p.cliente || '').slice(0, 150)).input('kg', sql.Decimal(18, 2), p.kg || 0)
                .input('lin', sql.Int, p.lineas || 0).input('fe', sql.Date, fechaSQL(p.fechaEntrega)).input('u', sql.NVarChar(100), usuarioDe(req))
                .query(`INSERT INTO dbo.RutaLocalPedido (ID_Ruta, ID_Centro, OV, Orden, Cliente, Kg, Lineas, FechaEntrega, AgregadoPor)
                        VALUES (@g, @c, @ov, @o, @cli, @kg, @lin, @fe, @u)`);
        } catch (e) {
            if (e.number === 2601 || e.number === 2627) { const x = new Error(`La OV ${ov} ya está en otra ruta. Actualiza la pantalla.`); x.status = 409; throw x; }
            throw e;
        }
    }
}
// Prefijo de la tienda para el código de sus rutas (CentroDistribucion.Prefijo). Sin prefijo
// cargado, 'T' + almacén (T09) para no bloquear la operación.
async function prefijoDe(pool, tienda) {
    const r = await pool.request().input('c', sql.Int, tienda.id).query(`SELECT Prefijo FROM dbo.CentroDistribucion WHERE ID_Centro = @c`);
    const p = String((r.recordset[0] && r.recordset[0].Prefijo) || '').trim().toUpperCase();
    return /^[A-Z0-9]{1,5}$/.test(p) ? p : ('T' + tienda.codigo).slice(0, 5);
}
async function enTransaccion(pool, fn) {
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try { const r = await fn(tx); await tx.commit(); return r; }
    catch (e) { try { await tx.rollback(); } catch (e2) { /* ya revertida */ } throw e; }
}

// GET /api/rutas-locales/rutas?bodega=09 — rutas en armado de la tienda, con sus pedidos
router.get('/rutas', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const tienda = await tiendaValidada(pool, req);
        const r = await pool.request().input('c', sql.Int, tienda.id).query(`
            SELECT g.ID_Ruta, g.Codigo, g.Numero, g.Nombre, g.Estado, g.FechaPlan, g.CreadoPor, g.FechaCreacion,
                   gp.OV, gp.Orden, gp.Cliente, gp.Kg, gp.Lineas, gp.FechaEntrega
            FROM dbo.RutaLocal g
            LEFT JOIN dbo.RutaLocalPedido gp ON gp.ID_Ruta = g.ID_Ruta AND gp.FechaQuitado IS NULL
            WHERE g.ID_Centro = @c AND g.Estado = 'Borrador'
            ORDER BY g.Numero, gp.Orden`);
        const rutas = [];
        for (const f of r.recordset) {
            let g = rutas.find(x => x.id === f.ID_Ruta);
            if (!g) { g = { id: f.ID_Ruta, codigo: f.Codigo, numero: f.Numero, nombre: f.Nombre, estado: f.Estado, fechaPlan: f.FechaPlan, creadoPor: f.CreadoPor, creado: f.FechaCreacion, pedidos: [] }; rutas.push(g); }
            if (f.OV) g.pedidos.push({ ov: f.OV, orden: f.Orden, cliente: f.Cliente, kg: Number(f.Kg) || 0, lineas: f.Lineas, fechaEntrega: f.FechaEntrega });
        }
        res.json({ bodega: tienda.codigo, rutas });
    } catch (err) { fallo(res, err, 'GET /rutas'); }
});

// POST /api/rutas-locales/rutas — { bodega, ovs:[...], nombre? } crea una ruta con esos pedidos
router.post('/rutas', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const tienda = await tiendaValidada(pool, req, req.body && req.body.bodega);
        const ovs = listaOV(req.body && req.body.ovs);
        const nombre = String((req.body && req.body.nombre) || '').trim().slice(0, 100);
        const prefijo = await prefijoDe(pool, tienda);
        let codigo = null;
        const id = await enTransaccion(pool, async (tx) => {
            // Código de seguimiento: prefijo de la tienda + su consecutivo (CHI-001). El nombre es
            // opcional. UPDLOCK/HOLDLOCK: dos rutas creadas a la vez en la misma tienda no toman
            // el mismo consecutivo (y el índice único lo respalda).
            const ins = await new sql.Request(tx)
                .input('c', sql.Int, tienda.id).input('w', sql.NVarChar(10), tienda.codigo).input('pref', sql.NVarChar(5), prefijo)
                .input('n', sql.NVarChar(100), nombre || null).input('u', sql.NVarChar(100), usuarioDe(req))
                .query(`DECLARE @num INT = (SELECT ISNULL(MAX(Numero), 0) + 1 FROM dbo.RutaLocal WITH (UPDLOCK, HOLDLOCK) WHERE ID_Centro = @c);
                        INSERT INTO dbo.RutaLocal (ID_Centro, Numero, Codigo, WhsCode, Nombre, CreadoPor)
                        OUTPUT INSERTED.ID_Ruta, INSERTED.Codigo
                        VALUES (@c, @num, @pref + '-' + CASE WHEN @num < 1000 THEN RIGHT('00' + CAST(@num AS varchar(10)), 3) ELSE CAST(@num AS varchar(10)) END,
                                @w, @n, @u)`);
            const idRuta = ins.recordset[0].ID_Ruta;
            codigo = ins.recordset[0].Codigo;
            await agregarARuta(pool, tx, { ID_Ruta: idRuta, ID_Centro: tienda.id, WhsCode: tienda.codigo }, ovs, req);
            return idRuta;
        });
        res.json({ ok: true, id, codigo });
    } catch (err) { fallo(res, err, 'POST /rutas'); }
});

// POST /api/rutas-locales/rutas/:id/pedidos — { ovs:[...] } agrega pedidos (p. ej. arrastrados)
router.post('/rutas/:id/pedidos', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const g = await rutaEditable(pool, req);
        const ovs = listaOV(req.body && req.body.ovs);
        await enTransaccion(pool, async (tx) => {
            await agregarARuta(pool, tx, g, ovs, req);
            await new sql.Request(tx).input('id', sql.Int, g.ID_Ruta).input('u', sql.NVarChar(100), usuarioDe(req))
                .query(`UPDATE dbo.RutaLocal SET ModificadoPor = @u, FechaModificacion = GETDATE() WHERE ID_Ruta = @id`);
        });
        res.json({ ok: true });
    } catch (err) { fallo(res, err, 'POST /rutas/:id/pedidos'); }
});

// DELETE /api/rutas-locales/rutas/:id/pedidos/:ov — saca un pedido de la ruta (vuelve al backlog)
router.delete('/rutas/:id/pedidos/:ov', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const g = await rutaEditable(pool, req);
        const ov = parseInt(req.params.ov);
        const r = await pool.request().input('id', sql.Int, g.ID_Ruta).input('ov', sql.Int, ov).input('u', sql.NVarChar(100), usuarioDe(req))
            .query(`UPDATE dbo.RutaLocalPedido SET FechaQuitado = GETDATE(), QuitadoPor = @u
                    OUTPUT INSERTED.ID
                    WHERE ID_Ruta = @id AND OV = @ov AND FechaQuitado IS NULL;
                    UPDATE dbo.RutaLocal SET ModificadoPor = @u, FechaModificacion = GETDATE() WHERE ID_Ruta = @id;`);
        if (!r.recordset.length) return res.status(404).json({ error: 'Ese pedido no está en la ruta' });
        res.json({ ok: true });
    } catch (err) { fallo(res, err, 'DELETE /rutas/:id/pedidos/:ov'); }
});

// POST /api/rutas-locales/rutas/:id/finalizar — la tienda da la ruta por terminada: sale del
// tablero, ya no se edita y sus pedidos siguen fuera del backlog. Es la señal para la futura
// integración a SAP (Estado = 'Finalizada', FechaFinalizacion).
router.post('/rutas/:id/finalizar', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const g = await rutaEditable(pool, req);
        const r = await pool.request().input('id', sql.Int, g.ID_Ruta).input('u', sql.NVarChar(100), usuarioDe(req))
            .query(`UPDATE dbo.RutaLocal
                    SET Estado = 'Finalizada', FinalizadoPor = @u, FechaFinalizacion = GETDATE(), ModificadoPor = @u, FechaModificacion = GETDATE()
                    OUTPUT INSERTED.Codigo
                    WHERE ID_Ruta = @id AND Estado = 'Borrador'
                      AND EXISTS (SELECT 1 FROM dbo.RutaLocalPedido WHERE ID_Ruta = @id AND FechaQuitado IS NULL)`);
        if (!r.recordset.length) return res.status(409).json({ error: 'La ruta no tiene pedidos o ya no está en armado' });
        res.json({ ok: true, codigo: r.recordset[0].Codigo });
    } catch (err) { fallo(res, err, 'POST /rutas/:id/finalizar'); }
});

// GET /api/rutas-locales/rutas-finalizadas?bodega=09&q=CHI-01 — rutas ya finalizadas de la tienda
// (las 30 más recientes, o las que coinciden con código, nombre u OV), con sus pedidos.
router.get('/rutas-finalizadas', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const tienda = await tiendaValidada(pool, req);
        const q = String(req.query.q || '').trim().slice(0, 60);
        const ov = /^\d{1,10}$/.test(q) ? parseInt(q) : null;
        const r = await pool.request().input('c', sql.Int, tienda.id).input('q', sql.NVarChar(62), q ? '%' + q.replace(/[%_[]/g, '[$&]') + '%' : null).input('ov', sql.Int, ov)
            .query(`
            WITH sel AS (
                SELECT TOP 30 g.ID_Ruta FROM dbo.RutaLocal g
                WHERE g.ID_Centro = @c AND g.Estado IN ('Finalizada', 'Cuadro')
                  AND (@q IS NULL OR g.Codigo LIKE @q OR g.Nombre LIKE @q
                       OR (@ov IS NOT NULL AND EXISTS (SELECT 1 FROM dbo.RutaLocalPedido x WHERE x.ID_Ruta = g.ID_Ruta AND x.FechaQuitado IS NULL AND x.OV = @ov)))
                ORDER BY g.FechaFinalizacion DESC, g.ID_Ruta DESC)
            SELECT g.ID_Ruta, g.Codigo, g.Nombre, g.Estado, g.FechaPlan, g.FinalizadoPor, g.FechaFinalizacion,
                   gp.OV, gp.Orden, gp.Cliente, gp.Kg, gp.Lineas
            FROM sel JOIN dbo.RutaLocal g ON g.ID_Ruta = sel.ID_Ruta
            LEFT JOIN dbo.RutaLocalPedido gp ON gp.ID_Ruta = g.ID_Ruta AND gp.FechaQuitado IS NULL
            ORDER BY g.FechaFinalizacion DESC, g.ID_Ruta DESC, gp.Orden`);
        const rutas = [];
        for (const f of r.recordset) {
            let g = rutas.find(x => x.id === f.ID_Ruta);
            if (!g) { g = { id: f.ID_Ruta, codigo: f.Codigo, nombre: f.Nombre, estado: f.Estado, fechaPlan: f.FechaPlan, finalizadoPor: f.FinalizadoPor, finalizada: f.FechaFinalizacion, pedidos: [] }; rutas.push(g); }
            if (f.OV) g.pedidos.push({ ov: f.OV, cliente: f.Cliente, kg: Number(f.Kg) || 0, lineas: f.Lineas });
        }
        res.json({ bodega: tienda.codigo, rutas });
    } catch (err) { fallo(res, err, 'GET /rutas-finalizadas'); }
});

// GET /api/rutas-locales/rutas/:id/imprimir — datos del cuadro de ruta para imprimir (en armado
// o finalizada). Peso y líneas: la foto guardada al agregar el pedido (una OV ya entregada en SAP
// ya no tiene cantidad abierta). Cliente, dirección, teléfono, comentarios y asesor: SAP al momento.
router.get('/rutas/:id/imprimir', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const id = parseInt(req.params.id);
        if (!id) return res.status(400).json({ error: 'Ruta inválida' });
        const r = await pool.request().input('id', sql.Int, id).query(`
            SELECT g.ID_Ruta, g.Codigo, g.Nombre, g.Estado, g.WhsCode, g.FechaPlan, g.CreadoPor, g.FechaCreacion,
                   g.FinalizadoPor, g.FechaFinalizacion, c.Nombre AS Tienda
            FROM dbo.RutaLocal g LEFT JOIN dbo.CentroDistribucion c ON c.ID_Centro = g.ID_Centro
            WHERE g.ID_Ruta = @id`);
        const g = r.recordset[0];
        if (!g || g.Estado === 'Anulada') return res.status(404).json({ error: 'Ruta no encontrada' });
        await tiendaValidada(pool, req, g.WhsCode);
        const ped = await pool.request().input('id', sql.Int, id).query(`
            SELECT OV, Orden, Cliente, Kg, Lineas, FechaEntrega FROM dbo.RutaLocalPedido
            WHERE ID_Ruta = @id AND FechaQuitado IS NULL ORDER BY Orden`);
        const ovs = ped.recordset.map(x => parseInt(x.OV)).filter(n => Number.isInteger(n) && n > 0);
        let sap = {};
        if (ovs.length) {
            const db = getSapDb(PAIS);
            const filas = await openQuery(pool, `
                SELECT r.DocNum, r.DocDate, r.DocDueDate, r.TrnspCode, r.CardCode, r.CardName, r.U_Celular AS Celular,
                       CAST(r.Address2 AS nvarchar(400)) AS Direccion, r.U_SF_MUNI AS Municipio,
                       LEFT(CAST(r.Comments AS nvarchar(400)), 400) AS Comentarios, p.SlpName AS Asesor
                FROM ${db}.dbo.ORDR r WITH (NOLOCK)
                LEFT JOIN ${db}.dbo.OSLP p WITH (NOLOCK) ON p.SlpCode = r.SlpCode
                WHERE r.DocNum IN (${ovs.join(',')}) AND r.CANCELED = 'N'`);
            sap = Object.fromEntries(filas.map(f => [f.DocNum, f]));
        }
        const limpio = v => v ? String(v).replace(/[\r\n]+/g, ' ').trim() : null;
        res.json({
            ruta: {
                id: g.ID_Ruta, codigo: g.Codigo, nombre: g.Nombre, estado: g.Estado, bodega: g.WhsCode, tienda: g.Tienda,
                fechaPlan: g.FechaPlan, creadoPor: g.CreadoPor, creado: g.FechaCreacion,
                finalizadoPor: g.FinalizadoPor, finalizada: g.FechaFinalizacion
            },
            pedidos: ped.recordset.map(x => {
                const s = sap[x.OV] || {};
                return {
                    ov: x.OV, orden: x.Orden, kg: Number(x.Kg) || 0, lineas: x.Lineas,
                    cliente: s.CardName || x.Cliente, clienteCodigo: s.CardCode || null,
                    fechaDoc: s.DocDate || null, fechaEntrega: s.DocDueDate || x.FechaEntrega,
                    forma: FORMAS[s.TrnspCode] || null, telefono: telefonoOV(s.Celular),
                    direccion: limpio(s.Direccion), municipio: limpio(s.Municipio),
                    comentarios: limpio(s.Comentarios), asesor: s.Asesor || null
                };
            })
        });
    } catch (err) { fallo(res, err, 'GET /rutas/:id/imprimir'); }
});

// PATCH /api/rutas-locales/rutas/:id — { nombre?, fechaPlan? }
router.patch('/rutas/:id', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const g = await rutaEditable(pool, req);
        const b = req.body || {};
        const cambiaNombre = b.nombre !== undefined;
        const nombre = cambiaNombre ? (String(b.nombre || '').trim().slice(0, 100) || null) : null;   // vacío = sin nombre
        const cambiaFecha = b.fechaPlan !== undefined;
        await pool.request().input('id', sql.Int, g.ID_Ruta).input('n', sql.NVarChar(100), nombre)
            .input('fp', sql.Date, cambiaFecha && b.fechaPlan ? fechaSQL(b.fechaPlan) : null).input('cfp', sql.Bit, cambiaFecha ? 1 : 0)
            .input('u', sql.NVarChar(100), usuarioDe(req))
            .input('cn', sql.Bit, cambiaNombre ? 1 : 0)
            .query(`UPDATE dbo.RutaLocal
                    SET Nombre = CASE WHEN @cn = 1 THEN @n ELSE Nombre END, FechaPlan = CASE WHEN @cfp = 1 THEN @fp ELSE FechaPlan END,
                        ModificadoPor = @u, FechaModificacion = GETDATE()
                    WHERE ID_Ruta = @id`);
        res.json({ ok: true });
    } catch (err) { fallo(res, err, 'PATCH /rutas/:id'); }
});

// DELETE /api/rutas-locales/rutas/:id — deshace la ruta; sus pedidos vuelven al backlog
router.delete('/rutas/:id', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const g = await rutaEditable(pool, req);
        await enTransaccion(pool, async (tx) => {
            await new sql.Request(tx).input('id', sql.Int, g.ID_Ruta).input('u', sql.NVarChar(100), usuarioDe(req))
                .query(`UPDATE dbo.RutaLocalPedido SET FechaQuitado = GETDATE(), QuitadoPor = @u WHERE ID_Ruta = @id AND FechaQuitado IS NULL;
                        UPDATE dbo.RutaLocal SET Estado = 'Anulada', ModificadoPor = @u, FechaModificacion = GETDATE() WHERE ID_Ruta = @id;`);
        });
        res.json({ ok: true });
    } catch (err) { fallo(res, err, 'DELETE /rutas/:id'); }
});

module.exports = router;
module.exports.tiendasDe = tiendasDe;
