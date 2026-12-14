// ════════════════════════════════════════════════════════════
// Cliente retira (México): tablero de OV que el cliente pasa a recoger.
//
// Cada OV es un pedido de OrderPickingManagement dentro de una ruta oculta por
// centro y día (OrderRoutePlan.TipoRuta = 'Retira'); así usa la misma asignación
// de operarios, la tablet y el refresco de Lisa que las rutas. La entrada, el
// avance, el cierre por entrega en SAP y la limpieza los hace SP_RetiraMX_Ciclo
// (sql/MX_03_ClienteRetira.sql) dentro del job de refresco.
//
// Un centro tiene cliente retira solo si está registrado en CentroClienteRetira.
// Para los demás centros (GT, SV, HN) /pedidos responde habilitado:false y
// Gestión no muestra la sección.
//
// NO escribe en SAP ni en Lisa.
// ════════════════════════════════════════════════════════════
const express = require('express');
const { getPool, sql } = require('../db');
const { requireAuth, requirePermiso } = require('../middleware/auth');
const router = express.Router();

const MOTIVOS_QUITAR = ['No es cliente retira', 'El cliente no vino', 'Se despachará en ruta', 'Otro'];

// Centro de la sesión: el seleccionado o, si el usuario tiene uno solo, ese.
function centroSesion(req) {
    const u = req.session && req.session.user;
    if (!u) return null;
    if (u.selectedCentro) return u.selectedCentro;
    return (u.centros && u.centros.length === 1) ? u.centros[0] : null;
}

function usuarioSesion(req) {
    const u = req.session.user;
    return String(u.nombreUsuario || u.nombre || u.id || 'usuario').slice(0, 100);
}

// Configuración de cliente retira del centro (null si no está registrado).
async function configCentro(pool, idCentro) {
    try {
        const r = await pool.request().input('c', sql.Int, idCentro).query(`
            SELECT g.ID_Centro, g.Activo, g.DiasMax, cd.Nombre AS Centro, cd.Pais
            FROM dbo.CentroClienteRetira g
            JOIN dbo.CentroDistribucion cd ON cd.ID_Centro = g.ID_Centro
            WHERE g.ID_Centro = @c`);
        return r.recordset[0] || null;
    } catch (e) {
        return null;   // sin la tabla (antes de MX_03): ningún centro tiene cliente retira
    }
}

// Pedidos del tablero: activos, listos sin entregar (últimos 3 días) y entregados hoy.
const SQL_PEDIDOS = `
    SELECT opm.ID_OrderPicking, opm.ID_RoutePlan, opm.OV_Number, opm.DocType, opm.ClienteNombre,
           opm.Estado, opm.TotalLineas, opm.TotalUnidades, opm.PesoTotal,
           opm.FechaInicio AS FechaEntrada, opm.FechaAsignacion, opm.FechaFin AS FechaListo,
           opm.FechaEntregaSAP, opm.ID_Operario, o.Nombre AS OperarioNombre,
           (SELECT COUNT(DISTINCT t.ID_Operario) FROM dbo.OrderPickingTask t
             WHERE t.ID_OrderPicking = opm.ID_OrderPicking AND t.ID_Operario IS NOT NULL) AS PickersDistintos,
           STUFF((SELECT DISTINCT ', ' + o2.Nombre
                  FROM dbo.OrderPickingTask t2 JOIN dbo.Operario o2 ON o2.ID_Operario = t2.ID_Operario
                  WHERE t2.ID_OrderPicking = opm.ID_OrderPicking
                  FOR XML PATH('')), 1, 2, '') AS PickersNombres,
           av.LineasTotal, av.LineasListas, av.UltimaTransaccion
    FROM dbo.OrderPickingManagement opm
    JOIN dbo.OrderRoutePlan orp ON orp.ID_RoutePlan = opm.ID_RoutePlan AND orp.TipoRuta = 'Retira'
    LEFT JOIN dbo.Operario o ON o.ID_Operario = opm.ID_Operario
    OUTER APPLY (
        SELECT COUNT(*) AS LineasTotal,
               SUM(CASE WHEN ISNULL(p.Pend, 0) = 0 THEN 1 ELSE 0 END) AS LineasListas,
               MAX(p.Ult) AS UltimaTransaccion
        FROM (SELECT t.InternIdProduct, MAX(t.CantidadPendiente) AS Pend, MAX(t.UltimaActualizacion) AS Ult
              FROM dbo.OrderPickingTask t
              WHERE t.ID_OrderPicking = opm.ID_OrderPicking AND t.Estado <> 'Quitado'
              GROUP BY t.InternIdProduct) p
    ) av
    WHERE opm.ID_Centro = @c
      AND (   opm.Estado IN ('Pendiente', 'Asignado', 'En Proceso')
           OR (opm.Estado = 'Finalizado' AND opm.FechaEntregaSAP IS NULL AND opm.FechaFin >= DATEADD(day, -3, CAST(GETDATE() AS DATE)))
           OR opm.FechaEntregaSAP >= CAST(GETDATE() AS DATE))`;

// GET /api/retira/pedidos — tablero de cliente retira del centro seleccionado
router.get('/pedidos', requireAuth, async (req, res) => {
    try {
        const idCentro = centroSesion(req);
        if (!idCentro) return res.json({ habilitado: false });
        const pool = getPool();
        const cfg = await configCentro(pool, idCentro);
        if (!cfg) return res.json({ habilitado: false });
        const r = await pool.request().input('c', sql.Int, idCentro).query(SQL_PEDIDOS);
        res.json({
            habilitado: true,
            activo: !!cfg.Activo,
            diasMax: cfg.DiasMax,
            centro: cfg.Centro,
            motivos: MOTIVOS_QUITAR,
            pedidos: r.recordset
        });
    } catch (err) {
        console.error('GET /api/retira/pedidos error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

// POST /api/retira/liberar { docNum, confirmar } — vista previa (confirmar=false) o meter la OV
router.post('/liberar', requirePermiso('gestion'), async (req, res) => {
    try {
        const docNum = parseInt(req.body && req.body.docNum, 10);
        if (!Number.isInteger(docNum) || docNum <= 0) return res.status(400).json({ error: 'Número de OV inválido' });
        const idCentro = centroSesion(req);
        if (!idCentro) return res.status(400).json({ error: 'Selecciona un centro' });
        const r = await getPool().request()
            .input('DocNum', sql.Int, docNum)
            .input('ID_Centro', sql.Int, idCentro)
            .input('Usuario', sql.NVarChar(100), usuarioSesion(req))
            .input('Confirmar', sql.Bit, req.body.confirmar ? 1 : 0)
            .execute('dbo.SP_RetiraMX_LiberarOV');
        const row = (r.recordset && r.recordset[0]) || { Ok: false, Mensaje: 'Sin respuesta' };
        res.json(row);
    } catch (err) {
        console.error('POST /api/retira/liberar error:', err);
        res.status(500).json({ error: 'No se pudo consultar la OV (Lisa/SAP). Intenta de nuevo.' });
    }
});

// POST /api/retira/quitar { idOrderPicking, motivo, comentario } — sacar una OV del tablero
router.post('/quitar', requirePermiso('gestion'), async (req, res) => {
    try {
        const id = parseInt(req.body && req.body.idOrderPicking, 10);
        const motivo = String((req.body && req.body.motivo) || '').trim();
        const comentario = String((req.body && req.body.comentario) || '').trim();
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Pedido inválido' });
        if (!MOTIVOS_QUITAR.includes(motivo)) return res.status(400).json({ error: 'Elige un motivo' });
        if (motivo === 'Otro' && !comentario) return res.status(400).json({ error: 'Escribe el motivo' });
        const idCentro = centroSesion(req);
        if (!idCentro) return res.status(400).json({ error: 'Selecciona un centro' });
        const texto = (comentario ? `${motivo}: ${comentario}` : motivo).slice(0, 200);
        const r = await getPool().request()
            .input('ID_OrderPicking', sql.Int, id)
            .input('ID_Centro', sql.Int, idCentro)
            .input('Usuario', sql.NVarChar(100), usuarioSesion(req))
            .input('Motivo', sql.NVarChar(200), texto)
            .execute('dbo.SP_RetiraMX_QuitarOV');
        const row = (r.recordset && r.recordset[0]) || { Ok: false, Mensaje: 'Sin respuesta' };
        if (!row.Ok) return res.status(400).json({ error: row.Mensaje });
        res.json({ ok: true, mensaje: row.Mensaje });
    } catch (err) {
        console.error('POST /api/retira/quitar error:', err);
        res.status(500).json({ error: 'Error al quitar la OV' });
    }
});

// ── Sala de espera (pantalla de TV, pública y de solo lectura) ──
// Solo centros registrados en CentroClienteRetira. Nunca devuelve teléfono ni
// líneas; el nombre del cliente va abreviado (nombre + inicial del apellido).
function abreviarNombre(n) {
    const partes = String(n || '').trim().split(/\s+/).filter(Boolean);
    if (!partes.length) return 'Cliente';
    const cap = s => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
    return partes.length === 1 ? cap(partes[0]) : `${cap(partes[0])} ${partes[1].charAt(0).toUpperCase()}.`;
}

router.get('/sala/:centro', async (req, res) => {
    try {
        const idCentro = parseInt(req.params.centro, 10);
        if (!Number.isInteger(idCentro) || idCentro <= 0) return res.status(400).json({ error: 'Centro inválido' });
        const pool = getPool();
        const cfg = await configCentro(pool, idCentro);
        if (!cfg) return res.status(404).json({ error: 'Centro sin cliente retira' });
        const r = await pool.request().input('c', sql.Int, idCentro).query(SQL_PEDIDOS);
        const ahora = Date.now();
        const fila = p => ({
            ov: p.OV_Number,
            cliente: abreviarNombre(p.ClienteNombre),
            avance: p.LineasTotal ? Math.round(100 * (p.LineasListas || 0) / p.LineasTotal) : 0,
            sinOperario: p.Estado === 'Pendiente',
            entrada: p.FechaEntrada,
            listo: p.FechaListo,
            entrega: p.FechaEntregaSAP
        });
        const ps = r.recordset;
        res.set('Cache-Control', 'no-store');
        res.json({
            centro: cfg.Centro,
            enPreparacion: ps.filter(p => ['Pendiente', 'Asignado', 'En Proceso'].includes(p.Estado))
                             .sort((a, b) => new Date(a.FechaEntrada) - new Date(b.FechaEntrada)).map(fila),
            listos: ps.filter(p => p.Estado === 'Finalizado' && !p.FechaEntregaSAP)
                      .sort((a, b) => new Date(a.FechaListo) - new Date(b.FechaListo)).map(fila),
            entregados: ps.filter(p => p.FechaEntregaSAP && ahora - new Date(p.FechaEntregaSAP).getTime() <= 60 * 60 * 1000)
                          .sort((a, b) => new Date(b.FechaEntregaSAP) - new Date(a.FechaEntregaSAP)).map(fila)
        });
    } catch (err) {
        console.error('GET /api/retira/sala error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

module.exports = router;
module.exports.abreviarNombre = abreviarNombre;
