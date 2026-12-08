// ============================================================
// Módulo Rutas Locales — cada bodega (tienda/sucursal) planifica sus entregas.
//
// Backlog de una bodega = OV en preparación (U_Estado2 = '03'), abiertas, con forma
// de envío RUTA (22) o FLETE LOCAL (54) y líneas abiertas en esa bodega
// (RDR1.WhsCode). Una OV tiene todas sus líneas en una sola bodega (verificado en
// SAP el 2026-12-08), así que cada OV pertenece a una bodega.
//
// Si el OMS surtió la OV con un traslado desde otra bodega, se muestra la solicitud
// de traslado ligada a su anticipo (OWTQ.U_Anticipo → DPI1 → ORDR) con destino a
// esta bodega, y la fecha en que llegó (transferencia OWTR basada en ella).
//
// Acceso por bodega: permiso 'rutas_locales' + filas en UsuarioBodega
// ('*' = todas). Admin ve todas. Solo lectura de SAP; no escribe nada.
// ============================================================
const express = require('express');
const router = express.Router();
const { getPool, sql } = require('../db');
const { getSapDb } = require('../config/paises');
const { BODEGAS_RUTAS_LOCALES } = require('../config/rutas-locales');

const FORMAS = { 22: 'Ruta', 54: 'Flete local' };
// Solo las bodegas aprobadas (config/rutas-locales.js), ni para Admin ni para quien
// tenga "todas las bodegas". Fuera: HUB, Zona 5, Toto, Entrega Directa, exhibiciones…
const APROBADAS = BODEGAS_RUTAS_LOCALES.filter(b => /^[A-Za-z0-9-]{1,8}$/.test(b));
const sqlAprobadas = `(${APROBADAS.map(b => `'${b}'`).join(',')})`;
const RX_BODEGA = /^[A-Za-z0-9-]{1,8}$/;
const PAIS = 'GT';   // por ahora solo Guatemala (sboferco)

function requireRutasLocales(req, res, next) {
    const u = req.session && req.session.user;
    if (!u) return res.status(401).json({ error: 'No autenticado' });
    if (u.rol === 'Admin' || (u.permisos && u.permisos.includes('rutas_locales'))) return next();
    return res.status(403).json({ error: 'Sin permiso para Rutas Locales' });
}

// Bodegas del usuario. Se leen de la base en cada consulta (no de la sesión) para
// que un cambio del administrador aplique sin volver a iniciar sesión.
// Devuelve null = todas (menos las excluidas).
async function bodegasDe(pool, u) {
    if (u.rol === 'Admin') return null;
    const r = await pool.request().input('id', sql.Int, u.id)
        .query(`SELECT WhsCode FROM dbo.UsuarioBodega WHERE ID_Usuario = @id`);
    const codigos = r.recordset.map(x => String(x.WhsCode).trim());
    return codigos.includes('*') ? null : codigos.filter(b => APROBADAS.includes(b));
}
async function validarBodega(pool, req) {
    const bodega = String(req.query.bodega || req.params.bodega || '').trim();
    if (!RX_BODEGA.test(bodega)) { const e = new Error('Bodega inválida'); e.status = 400; throw e; }
    if (!APROBADAS.includes(bodega)) { const e = new Error('Esta bodega no se planifica en Rutas Locales'); e.status = 403; throw e; }
    const permitidas = await bodegasDe(pool, req.session.user);
    if (permitidas && !permitidas.includes(bodega)) { const e = new Error('No tienes acceso a esta bodega'); e.status = 403; throw e; }
    return bodega;
}
function fallo(res, err, donde) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('rutas-locales:', donde, err);
    return res.status(500).json({ error: 'Error al consultar SAP' });
}
// OPENQUERY: la consulta corre entera en SAP (usa sus índices). Los valores que se
// insertan en el texto están validados arriba (bodega: alfanumérica; DocNum: entero).
async function openQuery(pool, inner) {
    const q = inner.replace(/\s+/g, ' ').trim();
    if (q.length > 7900) throw new Error('OPENQUERY: consulta demasiado larga');
    const r = await pool.request().query(`SELECT * FROM OPENQUERY([server-sql], '${q.replace(/'/g, "''")}')`);
    return r.recordset;
}

// GET /api/rutas-locales/bodegas — bodegas que el usuario puede ver, con su backlog
router.get('/bodegas', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const permitidas = await bodegasDe(pool, req.session.user);
        if (permitidas && !permitidas.length) return res.json({ todas: false, bodegas: [] });
        const db = getSapDb(PAIS);
        const filtro = permitidas ? `AND w.WhsCode IN (${permitidas.filter(b => RX_BODEGA.test(b)).map(b => `'${b}'`).join(',')})` : '';
        const filas = await openQuery(pool, `
            SELECT w.WhsCode, w.WhsName, ISNULL(b.Pedidos, 0) AS Pedidos, ISNULL(b.Kg, 0) AS Kg, ISNULL(b.Vencidos, 0) AS Vencidos
            FROM ${db}.dbo.OWHS w WITH (NOLOCK)
            LEFT JOIN (
                SELECT l.WhsCode, COUNT(DISTINCT r.DocEntry) AS Pedidos, SUM(l.OpenQty * ISNULL(i.SWeight1, 0)) AS Kg,
                       COUNT(DISTINCT CASE WHEN r.DocDueDate < CAST(GETDATE() AS date) THEN r.DocEntry END) AS Vencidos
                FROM ${db}.dbo.ORDR r WITH (NOLOCK)
                JOIN ${db}.dbo.RDR1 l WITH (NOLOCK) ON l.DocEntry = r.DocEntry AND l.LineStatus = 'O'
                JOIN ${db}.dbo.OITM i WITH (NOLOCK) ON i.ItemCode = l.ItemCode
                WHERE r.U_Estado2 = '03' AND r.DocStatus = 'O' AND r.CANCELED = 'N' AND r.TrnspCode IN (22, 54)
                GROUP BY l.WhsCode
            ) b ON b.WhsCode = w.WhsCode
            WHERE w.Inactive = 'N' AND w.WhsCode IN ${sqlAprobadas} ${filtro}`);
        // Con acceso a todas: solo las bodegas que tienen algo por entregar (son decenas de almacenes).
        const lista = filas
            .filter(b => permitidas || b.Pedidos > 0)
            .map(b => ({ codigo: String(b.WhsCode).trim(), nombre: b.WhsName, pedidos: b.Pedidos, kg: Math.round(Number(b.Kg) || 0), vencidos: b.Vencidos }))
            .sort((a, b) => b.pedidos - a.pedidos || a.codigo.localeCompare(b.codigo));
        res.json({ todas: !permitidas, bodegas: lista });
    } catch (err) { fallo(res, err, 'GET /bodegas'); }
});

// GET /api/rutas-locales/backlog?bodega=09 — pedidos por entregar, más antiguos primero
router.get('/backlog', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const bodega = await validarBodega(pool, req);
        const db = getSapDb(PAIS);
        const filas = await openQuery(pool, `
            SELECT r.DocNum AS OV, r.DocEntry, r.DocDueDate AS FechaEntrega, r.DocDate AS FechaDoc, r.TrnspCode,
                   r.CardCode, r.CardName, r.U_SUCURSAL AS Sucursal, s.Name AS SucursalNombre, r.U_SF_MUNI AS Municipio,
                   CAST(r.Address2 AS nvarchar(300)) AS Direccion,
                   SUM(l.OpenQty * ISNULL(i.SWeight1, 0)) AS Kg, COUNT(*) AS Lineas,
                   tr.DocNum AS TR, tr.DocStatus AS TREstado, tr.Origen AS TROrigen, tr.Llego AS TRLlego
            FROM ${db}.dbo.ORDR r WITH (NOLOCK)
            JOIN ${db}.dbo.RDR1 l WITH (NOLOCK) ON l.DocEntry = r.DocEntry AND l.LineStatus = 'O' AND l.WhsCode = '${bodega}'
            JOIN ${db}.dbo.OITM i WITH (NOLOCK) ON i.ItemCode = l.ItemCode
            LEFT JOIN ${db}.dbo.[@SUCURSAL] s WITH (NOLOCK) ON s.Code = r.U_SUCURSAL
            OUTER APPLY (SELECT TOP 1 t.DocNum, t.DocStatus, t.Filler AS Origen,
                           (SELECT MIN(w.DocDate) FROM ${db}.dbo.WTR1 w1 WITH (NOLOCK) JOIN ${db}.dbo.OWTR w WITH (NOLOCK) ON w.DocEntry = w1.DocEntry
                            WHERE w1.BaseType = 1250000001 AND w1.BaseEntry = t.DocEntry AND w.CANCELED = 'N') AS Llego
                         FROM ${db}.dbo.DPI1 a WITH (NOLOCK) JOIN ${db}.dbo.OWTQ t WITH (NOLOCK) ON t.U_Anticipo = a.DocEntry
                         WHERE a.BaseType = 17 AND a.BaseEntry = r.DocEntry AND t.CANCELED = 'N' AND t.ToWhsCode = '${bodega}'
                         ORDER BY t.DocEntry DESC) tr
            WHERE r.U_Estado2 = '03' AND r.DocStatus = 'O' AND r.CANCELED = 'N' AND r.TrnspCode IN (22, 54)
            GROUP BY r.DocNum, r.DocEntry, r.DocDueDate, r.DocDate, r.TrnspCode, r.CardCode, r.CardName, r.U_SUCURSAL, s.Name, r.U_SF_MUNI,
                     CAST(r.Address2 AS nvarchar(300)), tr.DocNum, tr.DocStatus, tr.Origen, tr.Llego`);
        const pedidos = filas
            .map(f => ({
                ov: f.OV, fechaEntrega: f.FechaEntrega, fechaDoc: f.FechaDoc,
                forma: FORMAS[f.TrnspCode] || String(f.TrnspCode), formaCodigo: f.TrnspCode,
                clienteCodigo: f.CardCode, cliente: f.CardName,
                sucursal: f.Sucursal, sucursalNombre: f.SucursalNombre, municipio: f.Municipio,
                direccion: f.Direccion ? String(f.Direccion).replace(/[\r\n]+/g, ' ').trim() : null,
                kg: Math.round((Number(f.Kg) || 0) * 10) / 10, lineas: f.Lineas,
                tr: f.TR ? { numero: f.TR, origen: f.TROrigen, abierto: f.TREstado === 'O', llego: f.TRLlego } : null
            }))
            .sort((a, b) => new Date(a.fechaEntrega) - new Date(b.fechaEntrega) || a.ov - b.ov);
        res.json({ bodega, consultado: new Date(), pedidos });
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
                   c.Phone1, c.Cellular, CAST(r.Address2 AS nvarchar(400)) AS Direccion, r.U_SF_MUNI AS Municipio,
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
            JOIN ${db}.dbo.OITM i WITH (NOLOCK) ON i.ItemCode = l.ItemCode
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
                clienteCodigo: h.CardCode, cliente: h.CardName, telefono: [h.Phone1, h.Cellular].filter(Boolean).join(' / ') || null,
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

module.exports = router;
module.exports.bodegasDe = bodegasDe;
