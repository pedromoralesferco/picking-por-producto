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
function transporteDe(f) { return { proveedorCodigo: f.ProveedorCodigo || null, proveedorNombre: f.ProveedorNombre || null, placa: f.Placa || null, piloto: f.Piloto || null, valorFlete: f.ValorFlete == null ? null : Number(f.ValorFlete), valorCuadrilla: f.ValorCuadrilla == null ? null : Number(f.ValorCuadrilla), comentario: f.Notas || null }; }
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
// ── Paso a SAP: la misma cola y la misma función del Sync que crean los complementos del HUB ──
// La ruta se encola como CREATE con un número provisional propio (RN_LOCAL - ID_Ruta). El Sync lee sus
// líneas de vw_ComplementoLineas, crea el cuadro y SP_RemapComplemento guarda su número en la ruta.
const RN_LOCAL = -1000000000;
// Encola la ruta si está finalizada, completa y aún no está en la cola. Se puede llamar de más.
async function encolarCuadro(tx, idRuta, autor) {
    await new sql.Request(tx).input('id', sql.Int, idRuta).input('u', sql.NVarChar(100), autor).query(`
        INSERT INTO dbo.CuadroEdicionCola (RouteNumber, Ambito, Accion, Payload, Usuario)
        SELECT ${RN_LOCAL} - r.ID_Ruta, 'HEADER', 'CREATE', N'{"rutaLocal":"' + r.Codigo + N'","almacen":"' + r.WhsCode + N'"}', @u
        FROM dbo.RutaLocal r WITH (UPDLOCK, HOLDLOCK)
        WHERE r.ID_Ruta = @id AND r.Estado = 'Finalizada' AND r.CuadroDocNum IS NULL
          AND r.ProveedorCodigo IS NOT NULL AND r.Placa IS NOT NULL AND r.Piloto IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM dbo.CuadroEdicionCola q WHERE q.RouteNumber = ${RN_LOCAL} - r.ID_Ruta AND q.Accion = 'CREATE')`);
}
// Ruta de una tienda a la que el usuario tiene acceso, en Borrador (se puede editar).
async function rutaEditable(pool, req, estados = ['Borrador']) {
    const id = parseInt(req.params.id);
    if (!id) { const e = new Error('Ruta inválida'); e.status = 400; throw e; }
    const r = await pool.request().input('id', sql.Int, id)
        .query(`SELECT ID_Ruta, ID_Centro, WhsCode, Nombre, Estado, ProveedorCodigo, ProveedorNombre, Placa, Piloto, ValorFlete, ValorCuadrilla, Notas,
                       (SELECT MAX(q.Error) FROM dbo.CuadroEdicionCola q WHERE q.RouteNumber = ${RN_LOCAL} - ID_Ruta AND q.Accion = 'CREATE' AND q.Estado = 'error') AS SapError
                FROM dbo.RutaLocal WHERE ID_Ruta = @id`);
    const g = r.recordset[0];
    if (!g) { const e = new Error('Ruta no encontrada'); e.status = 404; throw e; }
    const tienda = await tiendaValidada(pool, req, g.WhsCode);
    if (g.Estado === 'Cuadro') { const e = new Error('La ruta ya tiene cuadro en SAP: los cambios se hacen en SAP'); e.status = 409; throw e; }
    if (!estados.includes(g.Estado)) { const e = new Error('La ruta ya no se puede modificar (' + g.Estado + ')'); e.status = 409; throw e; }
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
// ── Pedidos ya facturados ──
// Al facturarse, la OV se cierra en SAP y sale del backlog. La tienda la agrega a mano por su
// número, sea de la bodega que sea. Peso y líneas: lo facturado (en una OV cerrada OpenQty es 0).
// El gasto va al centro de costo de la sucursal de la OV, igual que en los demás pedidos
// (vw_ComplementoLineas): sin centro de costo no se acepta.
// Devuelve el pedido con `bloqueo` (por qué no se puede agregar, o null) y `avisos`.
async function facturadoDe(pool, tienda, valor) {
    const texto = String(valor == null ? '' : valor).trim();
    const ov = /^\d{1,10}$/.test(texto) ? parseInt(texto) : 0;
    if (!ov || ov > 2147483647) { const e = new Error('Escribe el número de la OV'); e.status = 400; throw e; }
    const db = getSapDb(PAIS);
    const [filas, cuadros, rutas] = await Promise.all([
        openQuery(pool, `
            SELECT r.DocNum, r.DocDueDate, r.CANCELED, r.DocStatus, r.U_Estado2, r.TrnspCode, h.TrnspName, r.CardCode, r.CardName,
                   r.U_Celular AS Celular, CAST(r.Address2 AS nvarchar(400)) AS Direccion, r.U_SF_MUNI AS Municipio,
                   r.U_SUCURSAL AS Sucursal, s.Name AS SucursalNombre,
                   (SELECT TOP 1 x.U_CCosto FROM ${db}.dbo.[@SUCURSAL_CCOSTO] x WITH (NOLOCK) WHERE x.Name = r.U_SUCURSAL) AS CentroCosto,
                   CASE WHEN EXISTS (SELECT 1 FROM ${db}.dbo.RDR1 a WITH (NOLOCK) JOIN ${db}.dbo.OITM ai WITH (NOLOCK) ON ai.ItemCode = a.ItemCode AND ai.InvntItem = 'Y'
                                     WHERE a.DocEntry = r.DocEntry AND a.LineStatus = 'O' AND a.WhsCode = '${tienda.codigo}') THEN 1 ELSE 0 END AS AbiertaAqui,
                   d.Kg, d.Lineas, d.Bodega, d.Bodegas, w.WhsName AS BodegaNombre, d.Factura, d.Facturas, d.FechaFactura
            FROM ${db}.dbo.ORDR r WITH (NOLOCK)
            LEFT JOIN ${db}.dbo.OSHP h WITH (NOLOCK) ON h.TrnspCode = r.TrnspCode
            LEFT JOIN ${db}.dbo.[@SUCURSAL] s WITH (NOLOCK) ON s.Code = r.U_SUCURSAL
            OUTER APPLY (SELECT SUM(l.Quantity * ISNULL(i.SWeight1, 0)) AS Kg, COUNT(*) AS Lineas, MIN(l.WhsCode) AS Bodega, COUNT(DISTINCT l.WhsCode) AS Bodegas,
                                MAX(f.DocNum) AS Factura, COUNT(DISTINCT f.DocEntry) AS Facturas, MAX(f.DocDate) AS FechaFactura
                         FROM ${db}.dbo.DLN1 l WITH (NOLOCK)
                         JOIN ${db}.dbo.INV1 v WITH (NOLOCK) ON v.BaseType = 15 AND v.BaseEntry = l.DocEntry AND v.BaseLine = l.LineNum
                         JOIN ${db}.dbo.OINV f WITH (NOLOCK) ON f.DocEntry = v.DocEntry AND f.CANCELED = 'N'
                         JOIN ${db}.dbo.OITM i WITH (NOLOCK) ON i.ItemCode = l.ItemCode AND i.InvntItem = 'Y'
                         WHERE l.BaseType = 17 AND l.BaseEntry = r.DocEntry) d
            LEFT JOIN ${db}.dbo.OWHS w WITH (NOLOCK) ON w.WhsCode = d.Bodega
            WHERE r.DocNum = ${ov}`),
        openQuery(pool, `
            SELECT e.DocNum, e.U_Almacen_origen AS Almacen FROM ${db}.dbo.[@CUADRO_RUTA_D] d WITH (NOLOCK)
            JOIN ${db}.dbo.[@CUADRO_RUTA_E] e WITH (NOLOCK) ON e.DocEntry = d.DocEntry
            WHERE d.U_No_OV = '${ov}' AND d.U_Tipo_Documento = 'OV' AND ISNULL(e.Canceled, 'N') <> 'Y'`),
        pool.request().input('ov', sql.Int, ov).query(`
            SELECT g.Codigo FROM dbo.RutaLocalPedido p JOIN dbo.RutaLocal g ON g.ID_Ruta = p.ID_Ruta
            WHERE p.OV = @ov AND p.FechaQuitado IS NULL AND g.Estado <> 'Anulada'`)
    ]);
    const f = filas.find(x => x.CANCELED === 'N') || filas[0];
    if (!f) { const e = new Error(`La OV ${ov} no existe en SAP`); e.status = 404; throw e; }
    const kg = Math.round((Number(f.Kg) || 0) * 100) / 100;
    const propios = cuadros.filter(c => String(c.Almacen || '').trim() === tienda.codigo), otros = cuadros.filter(c => !propios.includes(c));
    let bloqueo = null;
    if (f.CANCELED !== 'N') bloqueo = 'La OV está cancelada en SAP';
    else if (rutas.recordset.length) bloqueo = 'Ya está en la ruta ' + rutas.recordset.map(x => x.Codigo).join(', ');
    else if (propios.length) bloqueo = 'Ya está en el cuadro ' + propios.map(c => c.DocNum).join(', ') + ' de esta tienda';
    else if (f.U_Estado2 !== '03') bloqueo = 'La OV no está en Preparación en SAP';
    else if (f.AbiertaAqui && f.DocStatus === 'O' && FORMAS[f.TrnspCode]) bloqueo = 'Todavía está pendiente en esta tienda: agrégala desde la lista de pedidos';
    else if (!f.Factura) bloqueo = 'La OV todavía no está facturada';
    else if (!f.CentroCosto) bloqueo = `La sucursal ${f.SucursalNombre || f.Sucursal || 'de la OV'} no tiene centro de costo en SAP`;
    else if (!(kg > 0)) bloqueo = 'Lo facturado no tiene peso en SAP';
    const avisos = [];
    const bodega = String(f.Bodega || '').trim();
    if (f.Factura && (bodega !== tienda.codigo || f.Bodegas > 1)) avisos.push(f.Bodegas > 1 ? 'Se facturó desde varias bodegas' : `Se facturó desde otra bodega: ${bodega} ${f.BodegaNombre || ''}`.trim());
    if (otros.length) avisos.push('Ya viajó en el cuadro ' + otros.map(c => `${c.DocNum} (bodega ${String(c.Almacen || '—').trim()})`).join(', '));
    if (f.Factura && f.DocStatus === 'O') avisos.push('Tiene líneas sin facturar: solo se cuenta el peso facturado');
    return {
        ov: f.DocNum, clienteCodigo: f.CardCode, cliente: f.CardName, telefono: telefonoOV(f.Celular),
        direccion: f.Direccion ? String(f.Direccion).replace(/[\r\n]+/g, ' ').trim() : null, municipio: f.Municipio || null,
        forma: FORMAS[f.TrnspCode] || f.TrnspName || null, fechaEntrega: f.DocDueDate,
        sucursalNombre: f.SucursalNombre || f.Sucursal || null, centroCosto: f.CentroCosto || null,
        factura: f.Factura || null, facturas: f.Facturas || 0, fechaFactura: f.FechaFactura || null,
        bodega: bodega || null, bodegaNombre: f.BodegaNombre || null, kg, lineas: f.Lineas || 0, bloqueo, avisos
    };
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
                   g.ProveedorCodigo, g.ProveedorNombre, g.Placa, g.Piloto, g.ValorFlete, g.ValorCuadrilla, g.Notas,
                   gp.OV, gp.Orden, gp.Cliente, gp.Kg, gp.Lineas, gp.FechaEntrega, gp.Factura, gp.BodegaOrigen
            FROM dbo.RutaLocal g
            LEFT JOIN dbo.RutaLocalPedido gp ON gp.ID_Ruta = g.ID_Ruta AND gp.FechaQuitado IS NULL
            WHERE g.ID_Centro = @c AND g.Estado = 'Borrador'
            ORDER BY g.Numero, gp.Orden`);
        const rutas = [];
        for (const f of r.recordset) {
            let g = rutas.find(x => x.id === f.ID_Ruta);
            if (!g) { g = { id: f.ID_Ruta, codigo: f.Codigo, numero: f.Numero, nombre: f.Nombre, estado: f.Estado, fechaPlan: f.FechaPlan, creadoPor: f.CreadoPor, creado: f.FechaCreacion, ...transporteDe(f), pedidos: [] }; rutas.push(g); }
            if (f.OV) g.pedidos.push({ ov: f.OV, orden: f.Orden, cliente: f.Cliente, kg: Number(f.Kg) || 0, lineas: f.Lineas, fechaEntrega: f.FechaEntrega, factura: f.Factura || null, bodegaOrigen: f.BodegaOrigen || null });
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

// GET /api/rutas-locales/facturado/:ov?bodega=09 — vista previa de un pedido ya facturado
router.get('/facturado/:ov', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const tienda = await tiendaValidada(pool, req);
        res.json({ pedido: await facturadoDe(pool, tienda, req.params.ov) });
    } catch (err) { fallo(res, err, 'GET /facturado/:ov'); }
});

// POST /api/rutas-locales/rutas/:id/facturado — { ov } agrega un pedido ya facturado a la ruta
router.post('/rutas/:id/facturado', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const g = await rutaEditable(pool, req);
        const p = await facturadoDe(pool, g.tienda, req.body && req.body.ov);
        if (p.bloqueo) return res.status(409).json({ error: `OV ${p.ov}: ${p.bloqueo}` });
        const r = await enTransaccion(pool, async (tx) => {
            // Se revisa de nuevo dentro de la transacción: ni otra tienda la tomó ni la ruta se finalizó mientras tanto.
            const x = await new sql.Request(tx)
                .input('g', sql.Int, g.ID_Ruta).input('c', sql.Int, g.ID_Centro).input('ov', sql.Int, p.ov)
                .input('cli', sql.NVarChar(150), String(p.cliente || '').slice(0, 150)).input('kg', sql.Decimal(18, 2), p.kg)
                .input('lin', sql.Int, p.lineas).input('fe', sql.Date, fechaSQL(p.fechaEntrega)).input('u', sql.NVarChar(100), usuarioDe(req))
                .input('fac', sql.Int, p.factura).input('bo', sql.NVarChar(10), p.bodega)
                .query(`INSERT INTO dbo.RutaLocalPedido (ID_Ruta, ID_Centro, OV, Orden, Cliente, Kg, Lineas, FechaEntrega, AgregadoPor, Factura, BodegaOrigen)
                        OUTPUT INSERTED.OV
                        SELECT @g, @c, @ov, ISNULL((SELECT MAX(Orden) FROM dbo.RutaLocalPedido WHERE ID_Ruta = @g AND FechaQuitado IS NULL), 0) + 1, @cli, @kg, @lin, @fe, @u, @fac, @bo
                        FROM dbo.RutaLocal r WITH (UPDLOCK, HOLDLOCK)
                        WHERE r.ID_Ruta = @g AND r.Estado = 'Borrador'
                          AND NOT EXISTS (SELECT 1 FROM dbo.RutaLocalPedido x WITH (UPDLOCK, HOLDLOCK) WHERE x.OV = @ov AND x.FechaQuitado IS NULL)`);
            if (x.recordset.length) await new sql.Request(tx).input('id', sql.Int, g.ID_Ruta).input('u', sql.NVarChar(100), usuarioDe(req))
                .query(`UPDATE dbo.RutaLocal SET ModificadoPor = @u, FechaModificacion = GETDATE() WHERE ID_Ruta = @id`);
            return x;
        });
        if (!r.recordset.length) return res.status(409).json({ error: `La OV ${p.ov} ya está en otra ruta o la ruta ya no está en armado. Actualiza la pantalla.` });
        res.json({ ok: true, ov: p.ov });
    } catch (err) {
        if (err.number === 2601 || err.number === 2627) return res.status(409).json({ error: 'Ese pedido ya está en otra ruta. Actualiza la pantalla.' });
        fallo(res, err, 'POST /rutas/:id/facturado');
    }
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
// tablero, ya no se edita y sus pedidos siguen fuera del backlog. Es la señal para SAP:
// queda encolada (encolarCuadro) y el Sync crea el cuadro y la pasa a Estado = 'Cuadro' con CuadroDocNum.
router.post('/rutas/:id/finalizar', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const g = await rutaEditable(pool, req);
        const t = transporteDe(g);
        const faltan = [['proveedor', t.proveedorCodigo], ['placa', t.placa], ['nombre del piloto', t.piloto]].filter(x => !x[1]).map(x => x[0]);
        if (faltan.length) return res.status(409).json({ error: 'Para finalizar la ruta falta: ' + faltan.join(', ') });
        const r = await enTransaccion(pool, async (tx) => {
            const x = await new sql.Request(tx).input('id', sql.Int, g.ID_Ruta).input('u', sql.NVarChar(100), usuarioDe(req))
            .query(`UPDATE dbo.RutaLocal
                    SET Estado = 'Finalizada', FinalizadoPor = @u, FechaFinalizacion = GETDATE(), ModificadoPor = @u, FechaModificacion = GETDATE()
                    OUTPUT INSERTED.Codigo
                    WHERE ID_Ruta = @id AND Estado = 'Borrador'
                      AND ProveedorCodigo IS NOT NULL AND Placa IS NOT NULL AND Piloto IS NOT NULL
                      AND EXISTS (SELECT 1 FROM dbo.RutaLocalPedido WHERE ID_Ruta = @id AND FechaQuitado IS NULL)`);
            if (x.recordset.length) await encolarCuadro(tx, g.ID_Ruta, usuarioDe(req));
            return x;
        });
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
                  AND (@q IS NULL OR g.Codigo LIKE @q OR g.Nombre LIKE @q OR g.CuadroDocNum = @ov
                       OR (@ov IS NOT NULL AND EXISTS (SELECT 1 FROM dbo.RutaLocalPedido x WHERE x.ID_Ruta = g.ID_Ruta AND x.FechaQuitado IS NULL AND x.OV = @ov)))
                ORDER BY g.FechaFinalizacion DESC, g.ID_Ruta DESC)
            SELECT g.ID_Ruta, g.Codigo, g.Nombre, g.Estado, g.FechaPlan, g.FinalizadoPor, g.FechaFinalizacion,
                   g.ProveedorCodigo, g.ProveedorNombre, g.Placa, g.Piloto, g.ValorFlete, g.ValorCuadrilla, g.Notas, g.CuadroDocNum,
                   (SELECT MAX(q.Error) FROM dbo.CuadroEdicionCola q WHERE q.RouteNumber = ${RN_LOCAL} - g.ID_Ruta AND q.Accion = 'CREATE' AND q.Estado = 'error') AS SapError,
                   gp.OV, gp.Orden, gp.Cliente, gp.Kg, gp.Lineas, gp.Factura
            FROM sel JOIN dbo.RutaLocal g ON g.ID_Ruta = sel.ID_Ruta
            LEFT JOIN dbo.RutaLocalPedido gp ON gp.ID_Ruta = g.ID_Ruta AND gp.FechaQuitado IS NULL
            ORDER BY g.FechaFinalizacion DESC, g.ID_Ruta DESC, gp.Orden`);
        const rutas = [];
        for (const f of r.recordset) {
            let g = rutas.find(x => x.id === f.ID_Ruta);
            if (!g) { g = { id: f.ID_Ruta, codigo: f.Codigo, nombre: f.Nombre, estado: f.Estado, fechaPlan: f.FechaPlan, finalizadoPor: f.FinalizadoPor, finalizada: f.FechaFinalizacion, cuadro: f.CuadroDocNum || null, sapError: f.SapError || null, ...transporteDe(f), pedidos: [] }; rutas.push(g); }
            if (f.OV) g.pedidos.push({ ov: f.OV, cliente: f.Cliente, kg: Number(f.Kg) || 0, lineas: f.Lineas, factura: f.Factura || null });
        }
        res.json({ bodega: tienda.codigo, rutas });
    } catch (err) { fallo(res, err, 'GET /rutas-finalizadas'); }
});

// ── Transporte de la ruta ──
// Proveedores de la tienda (RutaLocalProveedor): la lista desplegable. El catálogo del que se
// eligen es el de SAP: OCRD, grupo "Proveedor Logistico" (el de los transportistas de @CAMIONES).
async function proveedoresDe(pool, idCentro) {
    const r = await pool.request().input('c', sql.Int, idCentro)
        .query(`SELECT CardCode, Nombre FROM dbo.RutaLocalProveedor WHERE ID_Centro = @c AND Activo = 1 ORDER BY Nombre`);
    return r.recordset.map(x => ({ codigo: x.CardCode, nombre: x.Nombre }));
}
async function catalogoTransporte(pool) {
    const filas = await openQuery(pool, `
        SELECT c.CardCode, c.CardName FROM ${getSapDb(PAIS)}.dbo.OCRD c WITH (NOLOCK)
        JOIN ${getSapDb(PAIS)}.dbo.OCRG g WITH (NOLOCK) ON g.GroupCode = c.GroupCode
        WHERE c.CardType = 'S' AND c.frozenFor <> 'Y' AND g.GroupName = 'Proveedor Logistico' AND LEN(c.CardCode) <= 10`);
    return filas.map(f => ({ codigo: String(f.CardCode).trim(), nombre: String(f.CardName || '').trim() }))
        .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
}

// GET /api/rutas-locales/proveedores?bodega=09 — lista desplegable de la tienda
router.get('/proveedores', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const tienda = await tiendaValidada(pool, req);
        res.json({ bodega: tienda.codigo, proveedores: await proveedoresDe(pool, tienda.id) });
    } catch (err) { fallo(res, err, 'GET /proveedores'); }
});

// ── Administración > Proveedores: qué proveedores ve cada tienda (solo Admin con Guatemala) ──
function requireAdminRL(req, res, next) {
    const u = req.session && req.session.user;
    if (!u) return res.status(401).json({ error: 'No autenticado' });
    if (u.rol !== 'Admin' || !adminVePais(u, PAIS)) return res.status(403).json({ error: 'Solo un administrador de Guatemala puede cambiar los proveedores' });
    next();
}

// GET /api/rutas-locales/admin/proveedores — tiendas, catálogo de SAP y proveedores asignados
router.get('/admin/proveedores', requireAdminRL, async (req, res) => {
    try {
        const pool = getPool();
        const tiendas = await tiendasDe(pool, req.session.user);
        const r = await pool.request().query(`SELECT ID_Centro, CardCode, Nombre FROM dbo.RutaLocalProveedor WHERE Activo = 1 ORDER BY Nombre`);
        const por = {};
        for (const f of r.recordset) {
            if (!tiendas.some(t => t.id === f.ID_Centro)) continue;
            (por[f.CardCode] = por[f.CardCode] || { codigo: f.CardCode, nombre: f.Nombre, tiendas: [] }).tiendas.push(f.ID_Centro);
        }
        res.json({ tiendas, catalogo: await catalogoTransporte(pool), proveedores: Object.values(por) });
    } catch (err) { fallo(res, err, 'GET /admin/proveedores'); }
});

// PUT /api/rutas-locales/admin/proveedores/:codigo — { tiendas: [ID_Centro…] } deja al proveedor
// exactamente en esas tiendas ([] = en ninguna). Las rutas que ya lo tienen lo conservan.
router.put('/admin/proveedores/:codigo', requireAdminRL, async (req, res) => {
    try {
        const pool = getPool();
        const codigo = String(req.params.codigo).trim().slice(0, 10);
        if (!Array.isArray(req.body && req.body.tiendas)) return res.status(400).json({ error: 'Faltan las tiendas' });
        const ids = [...new Set(req.body.tiendas.map(Number))];
        const validas = new Set((await tiendasDe(pool, req.session.user)).map(t => t.id));
        if (ids.some(id => !validas.has(id))) return res.status(400).json({ error: 'Tienda inválida' });
        let nombre = null;
        if (ids.length) {
            const p = (await catalogoTransporte(pool)).find(x => x.codigo === codigo);
            if (!p) return res.status(400).json({ error: 'Ese proveedor no está activo entre los proveedores logísticos de SAP' });
            nombre = p.nombre.slice(0, 100);
        }
        await enTransaccion(pool, async (tx) => {
            const pedir = () => new sql.Request(tx).input('cc', sql.NVarChar(10), codigo).input('u', sql.NVarChar(100), usuarioDe(req));
            // ids y validas son enteros ya comprobados contra las tiendas del administrador
            await pedir().query(`UPDATE dbo.RutaLocalProveedor SET Activo = 0, ModificadoPor = @u, FechaModificacion = GETDATE()
                WHERE CardCode = @cc AND Activo = 1 AND ID_Centro NOT IN (${ids.length ? ids.join(',') : '0'})`);
            for (const id of ids) await pedir().input('c', sql.Int, id).input('n', sql.NVarChar(100), nombre)
                .query(`UPDATE dbo.RutaLocalProveedor WITH (UPDLOCK, HOLDLOCK) SET Activo = 1, Nombre = @n, ModificadoPor = @u, FechaModificacion = GETDATE() WHERE ID_Centro = @c AND CardCode = @cc;
                        IF @@ROWCOUNT = 0 INSERT INTO dbo.RutaLocalProveedor (ID_Centro, CardCode, Nombre, ModificadoPor) VALUES (@c, @cc, @n, @u);`);
        });
        res.json({ ok: true });
    } catch (err) { fallo(res, err, 'PUT /admin/proveedores/:codigo'); }
});

// PUT /api/rutas-locales/rutas/:id/transporte — { proveedor?, placa?, piloto?, flete?, cuadrilla?, comentario? }
// solo cambia lo que viene. Flete y cuadrilla (quetzales) y el comentario (RutaLocal.Notas) son opcionales y no pasan a SAP. Una ruta finalizada queda cerrada: solo se abre si le falta algún dato (las de antes de pedir
// el transporte) o si SAP la rechazó (SapError), y ahí el dato no puede quedar vacío.
// Con el cuadro ya creado en SAP (Estado = 'Cuadro') no se cambia aquí: se corrige en SAP.
router.put('/rutas/:id/transporte', requireRutasLocales, async (req, res) => {
    try {
        const pool = getPool();
        const g = await rutaEditable(pool, req, ['Borrador', 'Finalizada']);
        const b = req.body || {};
        const t = transporteDe(g);
        if (g.Estado === 'Finalizada' && t.proveedorCodigo && t.placa && t.piloto && !g.SapError)
            return res.status(409).json({ error: 'La ruta ya está finalizada: su proveedor, placa, piloto, montos y comentario no se pueden cambiar' });
        const texto = v => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
        if (b.proveedor !== undefined && texto(b.proveedor) !== (t.proveedorCodigo || '')) {
            const cod = texto(b.proveedor);
            const p = cod ? (await proveedoresDe(pool, g.ID_Centro)).find(x => x.codigo === cod) : null;
            if (cod && !p) return res.status(400).json({ error: 'Ese proveedor no está en la lista de la tienda' });
            t.proveedorCodigo = p ? p.codigo : null; t.proveedorNombre = p ? p.nombre : null;
        }
        if (b.placa !== undefined) {
            const v = texto(b.placa);   // texto libre
            if (v.length > 20) return res.status(400).json({ error: 'La placa admite hasta 20 caracteres' });
            t.placa = v || null;
        }
        if (b.piloto !== undefined) {
            const v = texto(b.piloto);
            if (v.length > 50) return res.status(400).json({ error: 'El nombre del piloto admite hasta 50 letras' });
            t.piloto = v || null;
        }
        // Montos en quetzales: '1250', '1,250.50' o 'Q 1,250.50'; vacío = sin dato.
        const monto = (valor, nombre) => {
            const v = texto(valor).replace(/^Q\.?\s*/i, '');
            if (v && !/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(v)) { const e = new Error(`El valor ${nombre} debe ser un monto, por ejemplo 1250.50`); e.status = 400; throw e; }
            const n = v ? Number(v.replace(/,/g, '')) : null;
            if (n > 999999.99) { const e = new Error(`El valor ${nombre} es demasiado alto`); e.status = 400; throw e; }
            return n;
        };
        try {
            if (b.flete !== undefined) t.valorFlete = monto(b.flete, 'del flete');
            if (b.cuadrilla !== undefined) t.valorCuadrilla = monto(b.cuadrilla, 'de cuadrillas');
        } catch (e) { return res.status(400).json({ error: e.message }); }
        if (b.comentario !== undefined) {
            const v = String(b.comentario == null ? '' : b.comentario).replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').trim();
            if (v.length > 500) return res.status(400).json({ error: 'El comentario admite hasta 500 caracteres' });
            t.comentario = v || null;
        }
        const cambia = { proveedor: b.proveedor !== undefined, placa: b.placa !== undefined, piloto: b.piloto !== undefined, flete: b.flete !== undefined,
                         cuadrilla: b.cuadrilla !== undefined, comentario: b.comentario !== undefined };
        if (g.Estado === 'Finalizada' && ((cambia.proveedor && !t.proveedorCodigo) || (cambia.placa && !t.placa) || (cambia.piloto && !t.piloto)))
            return res.status(400).json({ error: 'La ruta ya está finalizada: el dato se puede cambiar, no borrar' });
        // Cada campo se guarda por separado: dos guardados seguidos no se pisan entre sí.
        const r = await pool.request().input('id', sql.Int, g.ID_Ruta).input('u', sql.NVarChar(100), usuarioDe(req))
            .input('c1', sql.Bit, cambia.proveedor ? 1 : 0).input('cc', sql.NVarChar(10), t.proveedorCodigo).input('pn', sql.NVarChar(100), t.proveedorNombre)
            .input('c2', sql.Bit, cambia.placa ? 1 : 0).input('pl', sql.NVarChar(20), t.placa)
            .input('c3', sql.Bit, cambia.piloto ? 1 : 0).input('pi', sql.NVarChar(50), t.piloto)
            .input('c4', sql.Bit, cambia.flete ? 1 : 0).input('vf', sql.Decimal(12, 2), t.valorFlete)
            .input('c5', sql.Bit, cambia.cuadrilla ? 1 : 0).input('vc', sql.Decimal(12, 2), t.valorCuadrilla)
            .input('c6', sql.Bit, cambia.comentario ? 1 : 0).input('co', sql.NVarChar(500), t.comentario)
            .query(`UPDATE dbo.RutaLocal SET
                        ProveedorCodigo = CASE WHEN @c1 = 1 THEN @cc ELSE ProveedorCodigo END,
                        ProveedorNombre = CASE WHEN @c1 = 1 THEN @pn ELSE ProveedorNombre END,
                        Placa = CASE WHEN @c2 = 1 THEN @pl ELSE Placa END,
                        Piloto = CASE WHEN @c3 = 1 THEN @pi ELSE Piloto END,
                        ValorFlete = CASE WHEN @c4 = 1 THEN @vf ELSE ValorFlete END,
                        ValorCuadrilla = CASE WHEN @c5 = 1 THEN @vc ELSE ValorCuadrilla END,
                        Notas = CASE WHEN @c6 = 1 THEN @co ELSE Notas END,
                        ModificadoPor = @u, FechaModificacion = GETDATE()
                    OUTPUT INSERTED.ProveedorCodigo, INSERTED.ProveedorNombre, INSERTED.Placa, INSERTED.Piloto, INSERTED.ValorFlete, INSERTED.ValorCuadrilla, INSERTED.Notas
                    WHERE ID_Ruta = @id AND Estado = '${g.Estado}'`);
        if (!r.recordset.length) return res.status(409).json({ error: 'La ruta cambió de estado. Actualiza la pantalla.' });
        // Una ruta finalizada antes de pedir el transporte entra a la cola al completar su último dato.
        if (g.Estado === 'Finalizada') await enTransaccion(pool, tx => encolarCuadro(tx, g.ID_Ruta, usuarioDe(req)));
        res.json({ ok: true, ...transporteDe(r.recordset[0]) });
    } catch (err) { fallo(res, err, 'PUT /rutas/:id/transporte'); }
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
                   g.FinalizadoPor, g.FechaFinalizacion, g.ProveedorCodigo, g.ProveedorNombre, g.Placa, g.Piloto, g.CuadroDocNum, c.Nombre AS Tienda
            FROM dbo.RutaLocal g LEFT JOIN dbo.CentroDistribucion c ON c.ID_Centro = g.ID_Centro
            WHERE g.ID_Ruta = @id`);
        const g = r.recordset[0];
        if (!g || g.Estado === 'Anulada') return res.status(404).json({ error: 'Ruta no encontrada' });
        await tiendaValidada(pool, req, g.WhsCode);
        const ped = await pool.request().input('id', sql.Int, id).query(`
            SELECT OV, Orden, Cliente, Kg, Lineas, FechaEntrega, Factura FROM dbo.RutaLocalPedido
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
                finalizadoPor: g.FinalizadoPor, finalizada: g.FechaFinalizacion, cuadro: g.CuadroDocNum || null, ...transporteDe(g)
            },
            pedidos: ped.recordset.map(x => {
                const s = sap[x.OV] || {};
                return {
                    ov: x.OV, factura: x.Factura || null, orden: x.Orden, kg: Number(x.Kg) || 0, lineas: x.Lineas,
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
