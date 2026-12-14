// ============================================================
// Reportes — módulo "Plan de Despachos" (tablero de control).
// En vivo, amarrado al centro seleccionado. Soporta modo pedido y producto.
// Permisos: 'reportes' (vista comercial) y 'reportes_operativo' (desbloquea
// la vista operativa con datos de transporte). Admin ve todo.
// ============================================================
const express = require('express');
const { getPool, sql } = require('../db');
const { getSapDb } = require('../config/paises');
const { getFlujoEnvio, MAX_DOCS: MAX_DOCS_FLUJO } = require('./flujo-envio');
const router = express.Router();

const esTraslado = (docType) => ['TR', 'RESURTIDO'].includes(docType);

// Acceso al módulo: reportes | reportes_operativo | Admin
function requireReportes(req, res, next) {
    const u = req.session && req.session.user;
    if (!u) return res.status(401).json({ error: 'No autenticado' });
    if (u.rol === 'Admin' || (u.permisos && (u.permisos.includes('reportes') || u.permisos.includes('reportes_operativo') || u.permisos.includes('reportes_comercial')))) {
        return next();
    }
    return res.status(403).json({ error: 'Sin permiso para reportes' });
}

const puedeOperativo = (u) => u.rol === 'Admin' || (u.permisos && u.permisos.includes('reportes_operativo'));

// Trae datos de transporte por cuadro desde SAP (@CUADRO_RUTA_E), por país.
async function getTransporteSAP(pool, pais, routeNumbers) {
    const map = {};
    const ints = [...new Set(routeNumbers.map(v => parseInt(v)).filter(v => !isNaN(v)))];
    if (ints.length === 0) return map;
    const db = getSapDb(pais);
    const req = pool.request();
    const inParams = ints.map((v, i) => { req.input('r' + i, sql.Int, v); return '@r' + i; }).join(',');
    try {
        const r = await req.query(`
            SELECT T0.DocNum AS Cuadro,
                   LTRIM(RTRIM(ISNULL(T0.U_Placa, '')))     AS Placa,
                   LTRIM(RTRIM(ISNULL(T0.U_Chofer, '')))    AS Chofer,
                   ISNULL(T0.U_Capacidad, '')               AS Capacidad,
                   ISNULL(T0.U_ID_Camion, '')               AS Transporte,
                   ISNULL(PRV.CardName, '')                 AS Transportista
            FROM [server-sql].[${db}].[dbo].[@CUADRO_RUTA_E] T0 WITH (NOLOCK)
            LEFT JOIN [server-sql].[${db}].[dbo].OCRD PRV WITH (NOLOCK) ON T0.U_CardCode = PRV.CardCode
            WHERE T0.DocNum IN (${inParams})`);
        r.recordset.forEach(row => {
            map[String(row.Cuadro)] = {
                Placa: row.Placa || null, Chofer: row.Chofer || null,
                Capacidad: row.Capacidad || null, Transporte: row.Transporte || null,
                Transportista: row.Transportista || null
            };
        });
    } catch (e) { console.error('getTransporteSAP error:', e.message); }
    return map;
}

const pct = (num, den) => (den > 0 ? Math.round((num / den) * 100) : 0);

// GET /api/reportes/plan-despachos — tablero del centro seleccionado
router.get('/plan-despachos', requireReportes, async (req, res) => {
    try {
        const u = req.session.user;
        const centro = u.selectedCentro;
        const modo = u.selectedModo || (['SV', 'HN'].includes(u.selectedPais) ? 'order' : 'product');
        const pais = u.selectedPais || 'GT';
        const verOperativo = puedeOperativo(u);
        if (!centro) return res.status(400).json({ error: 'Seleccioná un centro primero' });

        const pool = getPool();
        let cuadros = [];
        let confResumen = null; // resumen de confirmación de entregas (modo pedido)

        if (modo === 'order') {
            // Cabeceras de cuadros: activos + los del día (finalizados/despachados hoy).
            // Las 4 consultas van en paralelo, y avance/pedidos/confirmación se limitan a los
            // cuadros visibles (antes agregaban todo el histórico del centro).
            const VISIBLES = `
                SELECT v.RouteNumber, v.ID_RoutePlan FROM OrderRoutePlan v
                WHERE v.ID_Centro = @centro AND ISNULL(v.TipoRuta, 'Ruta') <> 'Retira'
                  AND ( v.Estado IN ('Pendiente', 'Iniciado')
                        OR (v.Estado = 'Finalizado' AND v.EstadoDespacho <> 'Finalizado')
                        OR (v.EstadoDespacho = 'Finalizado' AND CAST(v.FechaDespachoFin AS DATE) >= CAST(DATEADD(DAY, -1, GETDATE()) AS DATE)) )`;
            const pCab = pool.request().input('centro', sql.Int, centro).query(`
                SELECT orp.ID_RoutePlan, orp.RouteNumber, orp.RouteName, orp.Prioridad, orp.PrioridadDespacho,
                       orp.Estado, orp.EstadoDespacho, orp.FechaFin, orp.FechaDespachoFin,
                       orp.FechaPlanDespacho, orp.Comprometida,
                       ISNULL(orp.PesoEstimado, 0) AS PesoEstimado, c.Nombre AS CarrilNombre
                FROM OrderRoutePlan orp
                LEFT JOIN Carril c ON c.ID_Carril = orp.ID_Carril
                WHERE orp.ID_Centro = @centro AND ISNULL(orp.TipoRuta, 'Ruta') <> 'Retira'
                  AND ( orp.Estado IN ('Pendiente', 'Iniciado')
                        OR (orp.Estado = 'Finalizado' AND orp.EstadoDespacho <> 'Finalizado')
                        OR (orp.EstadoDespacho = 'Finalizado' AND CAST(orp.FechaDespachoFin AS DATE) >= CAST(DATEADD(DAY, -1, GETDATE()) AS DATE)) )
                ORDER BY CASE WHEN orp.FechaFin IS NULL THEN 1 ELSE 0 END, orp.FechaFin, orp.RouteNumber
            `);

            // Avance por cuadro (desde tareas; Cantidad se repite por fila → MAX por producto)
            const pAv = pool.request().input('centro', sql.Int, centro).query(`
                ;WITH prod AS (
                    SELECT t.RouteNumber, t.ID_OrderPicking, t.InternIdProduct,
                           MAX(ISNULL(t.Cantidad, 0)) AS Cant,
                           MAX(ISNULL(t.CantidadPendiente, 0)) AS Pend,
                           MAX(ISNULL(t.UnitWeight, 0)) AS UW
                    FROM OrderPickingTask t
                    INNER JOIN OrderPickingManagement opm ON opm.ID_OrderPicking = t.ID_OrderPicking
                    WHERE t.ID_Centro = @centro AND opm.NoDespachada = 0
                      AND t.RouteNumber IN (SELECT RouteNumber FROM (${VISIBLES}) vis)
                    GROUP BY t.RouteNumber, t.ID_OrderPicking, t.InternIdProduct
                )
                SELECT RouteNumber,
                       SUM(Cant) AS UnidadesTot, SUM(Cant - Pend) AS UnidadesPick,
                       SUM(Cant * UW) AS PesoTot, SUM((Cant - Pend) * UW) AS PesoPick,
                       COUNT(*) AS LineasTot, SUM(CASE WHEN Pend = 0 THEN 1 ELSE 0 END) AS LineasFin
                FROM prod GROUP BY RouteNumber
            `);
            const pPed = pool.request().input('centro', sql.Int, centro).query(`
                SELECT RouteNumber,
                       SUM(CASE WHEN NoDespachada = 0 THEN 1 ELSE 0 END) AS PedidosTot,
                       SUM(CASE WHEN NoDespachada = 0 AND Estado = 'Finalizado' THEN 1 ELSE 0 END) AS PedidosFin,
                       COUNT(*) AS DocsTot,
                       SUM(CASE WHEN NoDespachada = 0 THEN ISNULL(PesoTotal, 0) ELSE 0 END) AS PesoDocs
                FROM OrderPickingManagement WHERE ID_Centro = @centro
                  AND RouteNumber IN (SELECT RouteNumber FROM (${VISIBLES}) vis)
                GROUP BY RouteNumber
            `);
            const pConf = pool.request().input('centro', sql.Int, centro).query(`
                SELECT opm.ID_RoutePlan, COUNT(*) AS Tot,
                       SUM(CASE WHEN ce.Estado = 'Si' THEN 1 ELSE 0 END) AS Si,
                       SUM(CASE WHEN ce.Estado = 'No' THEN 1 ELSE 0 END) AS No
                FROM OrderPickingManagement opm
                LEFT JOIN dbo.ConfirmacionEntrega ce
                       ON ce.ID_RoutePlan = opm.ID_RoutePlan AND ce.OV_Number = LTRIM(RTRIM(opm.OV_Number))
                WHERE opm.ID_Centro = @centro AND opm.DocType = 'OV' AND opm.NoDespachada = 0
                  AND opm.ID_RoutePlan IN (SELECT ID_RoutePlan FROM (${VISIBLES}) vis)
                GROUP BY opm.ID_RoutePlan`)
                .catch(e => { console.error('Resumen confirmación de entregas no disponible:', e.message); return null; });
            const [cab, av, ped, confRes] = await Promise.all([pCab, pAv, pPed, pConf]);
            confResumen = confRes;
            const avMap = {}; av.recordset.forEach(r => { avMap[r.RouteNumber] = r; });

            const pedMap = {}; ped.recordset.forEach(r => { pedMap[r.RouteNumber] = r; });

            cuadros = cab.recordset.map(r => {
                const a = avMap[r.RouteNumber] || {};
                const p = pedMap[r.RouteNumber] || {};
                return {
                    ID_RoutePlan: r.ID_RoutePlan, Cuadro: r.RouteNumber, Ruta: r.RouteName,
                    Prioridad: r.Prioridad, PrioridadDespacho: r.PrioridadDespacho, Carril: r.CarrilNombre,
                    EstadoPicking: r.Estado, EstadoDespacho: r.EstadoDespacho,
                    FechaFin: r.FechaFin,
                    FechaDespacho: r.FechaDespachoFin,
                    FechaPlanDespacho: r.FechaPlanDespacho,
                    Comprometida: !!r.Comprometida,
                    // Peso = suma de los documentos que siguen en el cuadro (sin los "No
                    // despachada"), igual que el detalle. PesoEstimado se fija al crear el
                    // cuadro y no se ajusta al agregar/quitar documentos: solo se usa si el
                    // cuadro aún no tiene documentos (o las tareas, p.ej. complementos).
                    PesoEstimadoKg: (p.DocsTot || 0) > 0 ? (p.PesoDocs || 0)
                        : (r.PesoEstimado > 0 ? r.PesoEstimado : (a.PesoTot || 0)),
                    // Tonelaje pendiente: remanente por pickear si ya inició; si no tiene
                    // tareas aún (cuadro Pendiente), es el estimado completo.
                    PesoPendienteKg: (a.PesoTot || 0) > 0 ? Math.max(0, (a.PesoTot || 0) - (a.PesoPick || 0)) : (r.PesoEstimado || 0),
                    PesoTotalKg: (a.PesoTot || 0) > 0 ? (a.PesoTot || 0) : (r.PesoEstimado || 0),
                    PedidosTot: p.PedidosTot || 0, PedidosFin: p.PedidosFin || 0,
                    UnidadesTot: a.UnidadesTot || 0, UnidadesPick: a.UnidadesPick || 0,
                    LineasTot: a.LineasTot || 0, LineasFin: a.LineasFin || 0,
                    // Cuadro Finalizado SIN tareas (nació despachado con placa: ya se
                    // pickeó en el cuadro original) = completo por diseño, no 0%.
                    AvancePct: (r.Estado === 'Finalizado' && (a.LineasTot || 0) === 0)
                        ? 100 : pct(a.UnidadesPick || 0, a.UnidadesTot || 0)
                };
            });
        } else {
            // Modo producto (Zona 5): RoutePlan / RoutePickingManagement / RoutePickingTask
            const pCab = pool.request().query(`
                SELECT rp.RouteNumber, rp.RouteName, rp.Prioridad,
                       rp.Estado, rp.EstadoDespacho, rp.FechaFin, rp.FechaDespachoFin,
                       ISNULL(rp.PesoEstimado, 0) AS PesoEstimado, c.Nombre AS CarrilNombre
                FROM RoutePlan rp
                LEFT JOIN Carril c ON c.ID_Carril = rp.ID_Carril
                WHERE ( rp.Estado IN ('Pendiente', 'Iniciado')
                        OR (rp.Estado = 'Finalizado' AND rp.EstadoDespacho <> 'Finalizado')
                        OR (rp.EstadoDespacho = 'Finalizado' AND CAST(rp.FechaDespachoFin AS DATE) >= CAST(DATEADD(DAY, -1, GETDATE()) AS DATE)) )
                ORDER BY CASE WHEN rp.FechaFin IS NULL THEN 1 ELSE 0 END, rp.FechaFin, rp.RouteNumber
            `);
            const pAv = pool.request().query(`
                ;WITH prod AS (
                    SELECT t.Route_Number AS RouteNumber, t.OV_Number, t.InternIdProduct,
                           MAX(ISNULL(t.Cantidad, 0)) AS Cant,
                           MAX(ISNULL(t.CantidadPendiente, 0)) AS Pend,
                           MAX(ISNULL(t.UnitWeight, 0)) AS UW
                    FROM RoutePickingTask t
                    GROUP BY t.Route_Number, t.OV_Number, t.InternIdProduct
                )
                SELECT RouteNumber,
                       SUM(Cant) AS UnidadesTot, SUM(Cant - Pend) AS UnidadesPick,
                       SUM(Cant * UW) AS PesoTot, SUM((Cant - Pend) * UW) AS PesoPick,
                       COUNT(*) AS LineasTot, SUM(CASE WHEN Pend = 0 THEN 1 ELSE 0 END) AS LineasFin
                FROM prod GROUP BY RouteNumber
            `);
            const pPed = pool.request().query(`
                SELECT RouteNumber, COUNT(*) AS PedidosTot,
                       SUM(CASE WHEN Estado = 'Finalizado' THEN 1 ELSE 0 END) AS PedidosFin
                FROM RoutePickingManagement GROUP BY RouteNumber
            `);
            const [cab, av, ped] = await Promise.all([pCab, pAv, pPed]); // independientes: en paralelo
            const avMap = {}; av.recordset.forEach(r => { avMap[r.RouteNumber] = r; });
            const pedMap = {}; ped.recordset.forEach(r => { pedMap[r.RouteNumber] = r; });

            cuadros = cab.recordset.map(r => {
                const a = avMap[r.RouteNumber] || {};
                const p = pedMap[r.RouteNumber] || {};
                return {
                    ID_RoutePlan: null, Cuadro: r.RouteNumber, Ruta: r.RouteName,
                    Prioridad: r.Prioridad, Carril: r.CarrilNombre,
                    EstadoPicking: r.Estado, EstadoDespacho: r.EstadoDespacho,
                    FechaFin: r.FechaFin,
                    FechaDespacho: r.FechaDespachoFin,
                    PesoEstimadoKg: (r.PesoEstimado > 0 ? r.PesoEstimado : (a.PesoTot || 0)),
                    PesoPendienteKg: (a.PesoTot || 0) > 0 ? Math.max(0, (a.PesoTot || 0) - (a.PesoPick || 0)) : (r.PesoEstimado || 0),
                    PesoTotalKg: (a.PesoTot || 0) > 0 ? (a.PesoTot || 0) : (r.PesoEstimado || 0),
                    PedidosTot: p.PedidosTot || 0, PedidosFin: p.PedidosFin || 0,
                    UnidadesTot: a.UnidadesTot || 0, UnidadesPick: a.UnidadesPick || 0,
                    LineasTot: a.LineasTot || 0, LineasFin: a.LineasFin || 0,
                    // Cuadro Finalizado SIN tareas (nació despachado con placa: ya se
                    // pickeó en el cuadro original) = completo por diseño, no 0%.
                    AvancePct: (r.Estado === 'Finalizado' && (a.LineasTot || 0) === 0)
                        ? 100 : pct(a.UnidadesPick || 0, a.UnidadesTot || 0)
                };
            });
        }

        // Resumen de confirmación de entregas por cuadro (solo OV, modo pedido). Se consultó
        // en paralelo arriba; si la tabla no existe, confResumen es null y no se agrega.
        if (confResumen) {
            const cm = {}; confResumen.recordset.forEach(r => { cm[r.ID_RoutePlan] = r; });
            cuadros.forEach(c => { const x = cm[c.ID_RoutePlan]; if (x) c.Confirmacion = { tot: x.Tot, si: x.Si, no: x.No }; });
        }

        // Transporte (solo si el usuario puede ver la vista operativa)
        if (verOperativo && cuadros.length > 0) {
            const transp = await getTransporteSAP(pool, pais, cuadros.map(c => c.Cuadro));
            cuadros.forEach(c => {
                const t = transp[String(c.Cuadro)] || {};
                c.Placa = t.Placa || null;
                c.Chofer = t.Chofer || null;
                c.TipoUnidad = t.Capacidad ? (String(t.Capacidad).replace(/\.0+$/, '') + ' TN') : null;
                c.Transportista = t.Transportista || null;
            });
        }

        // KPIs del centro
        const kpis = {
            cuadros: cuadros.length,
            despachados: cuadros.filter(c => c.EstadoDespacho === 'Finalizado').length,
            listos: cuadros.filter(c => c.EstadoDespacho === 'Listo para Carga').length,
            enPicking: cuadros.filter(c => c.EstadoPicking === 'Iniciado' && c.EstadoDespacho !== 'Finalizado').length,
            pendientes: cuadros.filter(c => c.EstadoPicking === 'Pendiente').length,
            tonTotal: cuadros.reduce((s, c) => s + (c.PesoEstimadoKg || 0), 0) / 1000,
            tonDespachada: cuadros.filter(c => c.EstadoDespacho === 'Finalizado').reduce((s, c) => s + (c.PesoEstimadoKg || 0), 0) / 1000,
            unidadesTot: cuadros.reduce((s, c) => s + (c.UnidadesTot || 0), 0),
            unidadesPick: cuadros.reduce((s, c) => s + (c.UnidadesPick || 0), 0)
        };
        kpis.avancePctGlobal = pct(kpis.unidadesPick, kpis.unidadesTot);
        kpis.tonPendiente = kpis.tonTotal - kpis.tonDespachada;

        // ¿Puede definir fecha planificada / repriorizar? (solo priorizacion en Escuintla)
        const puedePriorizar = (u.rol === 'Admin' || (u.permisos && u.permisos.includes('priorizacion'))) && modo === 'order' && centro === 3;

        res.json({
            modo, verOperativo, puedePriorizar, esEscuintla: centro === 3,
            centro: { id: centro, nombre: u.selectedCentroNombre || null, pais },
            generado: new Date(),
            kpis, cuadros
        });
    } catch (err) {
        console.error('GET /api/reportes/plan-despachos error:', err);
        res.status(500).json({ error: 'Error al generar el plan de despachos' });
    }
});

// Cliente/asesor/monto de OVs desde SAP
async function getDocInfoSAP(pool, pais, ovNumbers) {
    const map = {};
    const ints = [...new Set(ovNumbers.map(v => parseInt(v)).filter(v => !isNaN(v)))];
    if (ints.length === 0) return map;
    const db = getSapDb(pais);
    const req = pool.request();
    const inParams = ints.map((v, i) => { req.input('o' + i, sql.Int, v); return '@o' + i; }).join(',');
    try {
        const r = await req.query(`
            SELECT o.DocNum AS OV, MAX(c.CardName) AS Cliente,
                   MAX(s.SlpName) AS Asesor, MAX(o.DocTotal) AS Monto
            FROM [server-sql].[${db}].dbo.ORDR o WITH (NOLOCK)
            LEFT JOIN [server-sql].[${db}].dbo.OCRD c WITH (NOLOCK) ON c.CardCode = o.CardCode
            LEFT JOIN [server-sql].[${db}].dbo.OSLP s WITH (NOLOCK) ON s.SlpCode = o.SlpCode
            WHERE o.DocNum IN (${inParams}) GROUP BY o.DocNum`);
        r.recordset.forEach(row => { map[String(row.OV)] = { cliente: row.Cliente, asesor: row.Asesor, monto: row.Monto }; });
    } catch (e) { console.error('getDocInfoSAP error:', e.message); }
    return map;
}

// Destino de traslados (OWTQ) desde SAP
async function getTrDestinoSAP(pool, pais, trNumbers) {
    const map = {};
    const ints = [...new Set(trNumbers.map(v => parseInt(v)).filter(v => !isNaN(v)))];
    if (ints.length === 0) return map;
    const db = getSapDb(pais);
    const req = pool.request();
    const inParams = ints.map((v, i) => { req.input('t' + i, sql.Int, v); return '@t' + i; }).join(',');
    try {
        const r = await req.query(`
            SELECT o.DocNum AS TR, MAX(o.ToWhsCode) AS ToWhs, MAX(wh.WhsName) AS Destino
            FROM [server-sql].[${db}].dbo.OWTQ o WITH (NOLOCK)
            LEFT JOIN [server-sql].[${db}].dbo.OWHS wh WITH (NOLOCK) ON wh.WhsCode = o.ToWhsCode
            WHERE o.DocNum IN (${inParams}) GROUP BY o.DocNum`);
        r.recordset.forEach(row => { map[String(row.TR)] = row.Destino || (row.ToWhs ? ('Almacén ' + row.ToWhs) : null); });
    } catch (e) { console.error('getTrDestinoSAP error:', e.message); }
    return map;
}

// GET /api/reportes/plan-despachos/detalle — sección 3: documentos por cuadro (para el PDF)
router.get('/plan-despachos/detalle', requireReportes, async (req, res) => {
    try {
        const u = req.session.user;
        const centro = u.selectedCentro;
        const modo = u.selectedModo || (['SV', 'HN'].includes(u.selectedPais) ? 'order' : 'product');
        const pais = u.selectedPais || 'GT';
        if (!centro) return res.status(400).json({ error: 'Seleccioná un centro primero' });
        const pool = getPool();

        let docs = [];
        if (modo === 'order') {
            const r = await pool.request().input('centro', sql.Int, centro).query(`
                SELECT orp.RouteNumber AS Cuadro, orp.RouteName AS Ruta, orp.Prioridad,
                       opm.OV_Number, opm.DocType, ISNULL(opm.PesoTotal, 0) AS PesoKg,
                       opm.NoDespachada, opm.ClienteTR
                FROM OrderPickingManagement opm
                INNER JOIN OrderRoutePlan orp ON orp.ID_RoutePlan = opm.ID_RoutePlan
                WHERE orp.ID_Centro = @centro AND ISNULL(orp.TipoRuta, 'Ruta') <> 'Retira'
                  AND opm.NoDespachada = 0   -- No Despachada: no se muestran
                  AND ( orp.Estado IN ('Pendiente', 'Iniciado')
                        OR orp.EstadoDespacho = 'Listo para Carga'
                        OR (orp.Estado = 'Finalizado' AND CAST(orp.FechaFin AS DATE) = CAST(GETDATE() AS DATE))
                        OR (orp.EstadoDespacho = 'Finalizado' AND CAST(orp.FechaDespachoFin AS DATE) = CAST(GETDATE() AS DATE)) )
                ORDER BY CASE WHEN orp.Estado = 'Finalizado' THEN 0 ELSE 1 END,
                         CASE WHEN orp.Estado = 'Finalizado' THEN orp.PrioridadDespacho END,
                         CASE WHEN orp.Estado = 'Finalizado' THEN orp.FechaFin END,
                         CASE WHEN orp.Estado <> 'Finalizado' AND orp.Prioridad IS NULL THEN 1 ELSE 0 END,
                         CASE WHEN orp.Estado <> 'Finalizado' THEN orp.Prioridad END,
                         orp.RouteNumber, opm.OV_Number
            `);
            docs = r.recordset;
        } else {
            const r = await pool.request().query(`
                ;WITH prod AS (
                    SELECT t.Route_Number AS Cuadro, t.OV_Number, t.InternIdProduct,
                           MAX(t.DocType) AS DocType,
                           MAX(ISNULL(t.Cantidad, 0)) * MAX(ISNULL(t.UnitWeight, 0)) AS Peso
                    FROM RoutePickingTask t GROUP BY t.Route_Number, t.OV_Number, t.InternIdProduct
                )
                SELECT p.Cuadro, rp.RouteName AS Ruta, rp.Prioridad, p.OV_Number,
                       MAX(p.DocType) AS DocType, SUM(p.Peso) AS PesoKg
                FROM prod p INNER JOIN RoutePlan rp ON rp.RouteNumber = p.Cuadro
                WHERE ( rp.Estado IN ('Pendiente', 'Iniciado')
                        OR rp.EstadoDespacho = 'Listo para Carga'
                        OR (rp.Estado = 'Finalizado' AND CAST(rp.FechaFin AS DATE) = CAST(GETDATE() AS DATE))
                        OR (rp.EstadoDespacho = 'Finalizado' AND CAST(rp.FechaDespachoFin AS DATE) = CAST(GETDATE() AS DATE)) )
                GROUP BY p.Cuadro, rp.RouteName, rp.Prioridad, p.OV_Number
                ORDER BY CASE WHEN MIN(rp.Estado) = 'Finalizado' THEN 0 ELSE 1 END,
                         CASE WHEN MIN(rp.Estado) = 'Finalizado' THEN MIN(rp.FechaFin) END,
                         CASE WHEN MIN(rp.Estado) <> 'Finalizado' AND rp.Prioridad IS NULL THEN 1 ELSE 0 END,
                         CASE WHEN MIN(rp.Estado) <> 'Finalizado' THEN rp.Prioridad END,
                         p.Cuadro, p.OV_Number
            `);
            docs = r.recordset;
        }

        const info = await getDocInfoSAP(pool, pais, docs.filter(d => d.DocType === 'OV').map(d => d.OV_Number));
        const dest = await getTrDestinoSAP(pool, pais, docs.filter(d => d.DocType === 'TR').map(d => d.OV_Number));
        const flujo = await getFlujoEnvio(pool, pais, {
            ovs: docs.filter(d => d.DocType === 'OV').map(d => d.OV_Number),
            trs: docs.filter(d => esTraslado(d.DocType)).map(d => d.OV_Number)
        });

        const map = new Map();
        for (const d of docs) {
            if (!map.has(d.Cuadro)) map.set(d.Cuadro, { Cuadro: d.Cuadro, Ruta: d.Ruta, Prioridad: d.Prioridad, docs: [], subtotalPeso: 0, subtotalMonto: 0 });
            const g = map.get(d.Cuadro);
            const i = d.DocType === 'OV' ? (info[String(d.OV_Number)] || {}) : {};
            const cliente = d.DocType === 'TR'
                ? ((d.ClienteTR ? d.ClienteTR + ' · ' : '') + 'Traslado → ' + (dest[String(d.OV_Number)] || 'destino s/d'))
                : (i.cliente || '');
            const monto = d.DocType === 'OV' ? (i.monto != null ? Number(i.monto) : null) : null;
            const peso = Number(d.PesoKg) || 0;
            const noDesp = !!d.NoDespachada;
            const f = (d.DocType === 'OV' ? flujo.ov : esTraslado(d.DocType) ? flujo.tr : {})[String(parseInt(d.OV_Number))] || {};
            g.docs.push({ OV_Number: d.OV_Number, DocType: d.DocType, Cliente: cliente, Asesor: i.asesor || '', PesoKg: peso, Monto: monto, NoDespachada: noDesp,
                          Flujo: f.Flujo || null, FormaEnvioCodigo: f.FormaEnvioCodigo ?? null, OVVinculada: f.OVVinculada || null,
                          TrasladoTR: f.Traslados && f.Traslados[0] ? f.Traslados[0].TR : null });
            // Las no despachadas no suman al cuadro (van en otro cuadro).
            if (!noDesp) { g.subtotalPeso += peso; g.subtotalMonto += (monto || 0); }
        }
        res.json({ modo, cuadros: Array.from(map.values()) });
    } catch (err) {
        console.error('GET /api/reportes/plan-despachos/detalle error:', err);
        res.status(500).json({ error: 'Error al obtener el detalle' });
    }
});

// GET /api/reportes/plan-despachos/flujo?ov=1,2&tr=3,4 — forma de envío y traslado HUB→Z5
// de los documentos que el tablero muestra al abrir un cuadro (ver routes/flujo-envio.js).
router.get('/plan-despachos/flujo', requireReportes, async (req, res) => {
    try {
        const u = req.session.user;
        const lista = (v) => String(v || '').split(',').map(s => s.trim()).filter(Boolean);
        const ovs = lista(req.query.ov), trs = lista(req.query.tr);
        if (ovs.length + trs.length > MAX_DOCS_FLUJO) return res.status(400).json({ error: `Máximo ${MAX_DOCS_FLUJO} documentos` });
        res.json(await getFlujoEnvio(getPool(), u.selectedPais || 'GT', { ovs, trs }));
    } catch (err) {
        console.error('GET /api/reportes/plan-despachos/flujo error:', err);
        res.status(500).json({ error: 'Error al leer el flujo de entrega' });
    }
});

// GET /api/reportes/plan-despachos/buscar?q= — ubica una OV o un cuadro en el centro
router.get('/plan-despachos/buscar', requireReportes, async (req, res) => {
    try {
        const u = req.session.user;
        const centro = u.selectedCentro;
        const modo = u.selectedModo || (['SV', 'HN'].includes(u.selectedPais) ? 'order' : 'product');
        if (!centro) return res.status(400).json({ error: 'Seleccioná un centro primero' });
        const q = String(req.query.q || '').trim();
        if (!q) return res.json({ resultados: [] });
        const qi = /^\d+$/.test(q) ? parseInt(q) : null;
        const pool = getPool();
        // SAP db para buscar la OV en el cuadro aunque la ruta aún no se haya
        // iniciado (los cuadros Pendientes no tienen filas en OrderPickingManagement).
        const sapDb = getSapDb(u.selectedPais || 'GT');
        const sapDbProd = getSapDb('GT');
        let rows;
        if (modo === 'order') {
            rows = (await pool.request().input('centro', sql.Int, centro).input('q', sql.NVarChar, q)
                .input('qi', sql.Int, qi).query(`
                SELECT orp.RouteNumber AS Cuadro, orp.RouteName AS Ruta, orp.Estado AS EstadoPicking,
                       orp.EstadoDespacho, orp.FechaDespachoFin AS FechaDespacho,
                       CAST(NULL AS NVARCHAR(50)) AS OV, 'cuadro' AS Tipo
                FROM OrderRoutePlan orp WHERE orp.ID_Centro = @centro AND orp.RouteNumber = @qi AND ISNULL(orp.TipoRuta, 'Ruta') <> 'Retira'
                UNION
                SELECT orp.RouteNumber, orp.RouteName, orp.Estado, orp.EstadoDespacho, orp.FechaDespachoFin,
                       opm.OV_Number, 'ov'
                FROM OrderPickingManagement opm
                INNER JOIN OrderRoutePlan orp ON orp.ID_RoutePlan = opm.ID_RoutePlan
                WHERE orp.ID_Centro = @centro AND LTRIM(RTRIM(opm.OV_Number)) = @q AND ISNULL(orp.TipoRuta, 'Ruta') <> 'Retira'
                UNION
                SELECT orp.RouteNumber, orp.RouteName, orp.Estado, orp.EstadoDespacho, orp.FechaDespachoFin,
                       LTRIM(RTRIM(d.U_No_OV)), 'ov'
                FROM [server-sql].[${sapDb}].dbo.[@CUADRO_RUTA_E] e WITH (NOLOCK)
                INNER JOIN [server-sql].[${sapDb}].dbo.[@CUADRO_RUTA_D] d WITH (NOLOCK) ON d.DocEntry = e.DocEntry
                INNER JOIN OrderRoutePlan orp ON orp.RouteNumber = e.DocNum AND orp.ID_Centro = @centro
                WHERE LTRIM(RTRIM(d.U_No_OV)) = @q
            `)).recordset;
        } else {
            rows = (await pool.request().input('q', sql.NVarChar, q).input('qi', sql.Int, qi).query(`
                SELECT rp.RouteNumber AS Cuadro, rp.RouteName AS Ruta, rp.Estado AS EstadoPicking,
                       rp.EstadoDespacho, rp.FechaDespachoFin AS FechaDespacho,
                       CAST(NULL AS NVARCHAR(50)) AS OV, 'cuadro' AS Tipo
                FROM RoutePlan rp WHERE rp.RouteNumber = @qi
                UNION
                SELECT rp.RouteNumber, rp.RouteName, rp.Estado, rp.EstadoDespacho, rp.FechaDespachoFin,
                       t.OV_Number, 'ov'
                FROM (SELECT DISTINCT Route_Number, OV_Number FROM RoutePickingTask WHERE LTRIM(RTRIM(OV_Number)) = @q) t
                INNER JOIN RoutePlan rp ON rp.RouteNumber = t.Route_Number
                UNION
                SELECT rp.RouteNumber, rp.RouteName, rp.Estado, rp.EstadoDespacho, rp.FechaDespachoFin,
                       LTRIM(RTRIM(d.U_No_OV)), 'ov'
                FROM [server-sql].[${sapDbProd}].dbo.[@CUADRO_RUTA_E] e WITH (NOLOCK)
                INNER JOIN [server-sql].[${sapDbProd}].dbo.[@CUADRO_RUTA_D] d WITH (NOLOCK) ON d.DocEntry = e.DocEntry
                INNER JOIN RoutePlan rp ON rp.RouteNumber = e.DocNum
                WHERE LTRIM(RTRIM(d.U_No_OV)) = @q
            `)).recordset;
        }
        // Dedup por Cuadro+OV
        const seen = new Set(); const resultados = [];
        for (const r of rows) {
            const k = r.Cuadro + '|' + (r.OV || '');
            if (seen.has(k)) continue; seen.add(k);
            resultados.push(r);
        }
        res.json({ q, resultados });
    } catch (err) {
        console.error('GET /api/reportes/plan-despachos/buscar error:', err);
        res.status(500).json({ error: 'Error en la búsqueda' });
    }
});

// GET /api/reportes/plan-despachos/buscar-cliente?q= — todas las OV/TR de un cliente
// en el centro, con su cuadro. Usa OPM.ClienteNombre (persistido en la ingesta); no SAP.
router.get('/plan-despachos/buscar-cliente', requireReportes, async (req, res) => {
    try {
        const u = req.session.user;
        const centro = u.selectedCentro;
        const modo = u.selectedModo || (['SV', 'HN'].includes(u.selectedPais) ? 'order' : 'product');
        if (!centro) return res.status(400).json({ error: 'Seleccioná un centro primero' });
        const q = String(req.query.q || '').trim();
        if (q.length < 2) return res.json({ q, resultados: [] });
        // El filtro por cliente aplica a modo pedido (OPM tiene ClienteNombre).
        if (modo !== 'order') return res.json({ q, resultados: [], nota: 'Filtro por cliente disponible en modo pedido.' });
        const pool = getPool();
        const rows = (await pool.request().input('centro', sql.Int, centro).input('q', sql.NVarChar(150), '%' + q + '%').query(`
            SELECT orp.RouteNumber AS Cuadro, orp.RouteName AS Ruta, orp.Estado AS EstadoPicking,
                   orp.EstadoDespacho, orp.FechaDespachoFin AS FechaDespacho,
                   opm.OV_Number AS OV, opm.DocType,
                   ISNULL(NULLIF(opm.ClienteTR, ''), opm.ClienteNombre) AS Cliente
            FROM OrderPickingManagement opm
            INNER JOIN OrderRoutePlan orp ON orp.ID_RoutePlan = opm.ID_RoutePlan
            WHERE orp.ID_Centro = @centro AND opm.NoDespachada = 0 AND ISNULL(orp.TipoRuta, 'Ruta') <> 'Retira'
              AND ( opm.ClienteNombre COLLATE DATABASE_DEFAULT LIKE @q COLLATE DATABASE_DEFAULT
                    OR opm.ClienteTR COLLATE DATABASE_DEFAULT LIKE @q COLLATE DATABASE_DEFAULT )
            ORDER BY Cliente, orp.RouteNumber, opm.OV_Number
        `)).recordset;
        res.json({ q, resultados: rows });
    } catch (err) {
        console.error('GET /api/reportes/plan-despachos/buscar-cliente error:', err);
        res.status(500).json({ error: 'Error en la búsqueda por cliente' });
    }
});

// GET /api/reportes/plan-despachos/export — Excel (.xlsx) de cuadros pendientes:
// hoja "Programados" (con FechaPlanDespacho) y "Listos para programar" (sin fecha).
router.get('/plan-despachos/export', requireReportes, async (req, res) => {
    try {
        const u = req.session.user;
        const centro = u.selectedCentro;
        const pais = u.selectedPais || 'GT';
        const modo = u.selectedModo || (['SV', 'HN'].includes(pais) ? 'order' : 'product');
        if (!centro) return res.status(400).json({ error: 'Seleccioná un centro primero' });
        if (modo !== 'order') return res.status(400).json({ error: 'Export disponible en modo pedido.' });

        let ExcelJS;
        try { ExcelJS = require('exceljs'); }
        catch (e) { return res.status(500).json({ error: 'Falta la librería exceljs en el servidor. Corré npm install exceljs y reiniciá (pm2 restart picking).' }); }

        const pool = getPool();
        const rows = (await pool.request().input('centro', sql.Int, centro).input('pais', sql.NVarChar(10), pais).query(`
            ;WITH av AS (
                SELECT RouteNumber, SUM(Cant * UW) AS PesoTot FROM (
                    SELECT t.RouteNumber, t.ID_OrderPicking, t.InternIdProduct,
                           MAX(ISNULL(t.Cantidad,0)) AS Cant, MAX(ISNULL(t.UnitWeight,0)) AS UW
                    FROM OrderPickingTask t
                    INNER JOIN OrderPickingManagement opm ON opm.ID_OrderPicking = t.ID_OrderPicking
                    WHERE t.ID_Centro = @centro AND opm.NoDespachada = 0
                    GROUP BY t.RouteNumber, t.ID_OrderPicking, t.InternIdProduct
                ) p GROUP BY RouteNumber
            ),
            docs AS (
                SELECT RouteNumber, SUM(CASE WHEN NoDespachada = 0 THEN ISNULL(PesoTotal, 0) ELSE 0 END) AS PesoDocs
                FROM OrderPickingManagement WHERE ID_Centro = @centro GROUP BY RouteNumber
            )
            SELECT orp.RouteNumber, orp.RouteName, orp.Prioridad, orp.FechaPlanDespacho,
                   ISNULL(orp.Comprometida,0) AS Comprometida, orp.Estado AS EstadoPicking,
                   ISNULL(orp.EstadoDespacho,'Pendiente') AS EstadoDespacho,
                   CASE WHEN docs.RouteNumber IS NOT NULL THEN docs.PesoDocs
                        WHEN ISNULL(orp.PesoEstimado,0) > 0 THEN orp.PesoEstimado ELSE ISNULL(av.PesoTot,0) END AS PesoKg
            FROM OrderRoutePlan orp
            LEFT JOIN av ON av.RouteNumber = orp.RouteNumber
            LEFT JOIN docs ON docs.RouteNumber = orp.RouteNumber
            WHERE orp.ID_Centro = @centro AND orp.Pais = @pais AND ISNULL(orp.TipoRuta, 'Ruta') <> 'Retira'
              AND ISNULL(orp.EstadoDespacho,'') <> 'Finalizado'
            ORDER BY CASE WHEN orp.FechaPlanDespacho IS NULL THEN 1 ELSE 0 END,
                     orp.FechaPlanDespacho, ISNULL(orp.Prioridad, 999999), orp.RouteNumber
        `)).recordset;

        const fmtFecha = d => d ? new Date(d).toISOString().slice(0, 10) : '';
        // Listos para despachar: picking finalizado, aún no despachado (incl. "Listo para Carga").
        const listosDespachar = rows.filter(r => r.EstadoPicking === 'Finalizado');
        const pendientes = rows.filter(r => r.EstadoPicking !== 'Finalizado');
        const programados = pendientes.filter(r => r.FechaPlanDespacho);
        const listos = pendientes.filter(r => !r.FechaPlanDespacho);

        const wb = new ExcelJS.Workbook();
        wb.creator = 'Picking por Producto';
        wb.created = new Date();
        const addSheet = (name, data, conFecha) => {
            const ws = wb.addWorksheet(name);
            const cols = [
                { header: 'Cuadro', key: 'Cuadro', width: 10 },
                { header: 'Ruta', key: 'Ruta', width: 42 },
                { header: 'Prioridad', key: 'Prioridad', width: 10 },
            ];
            if (conFecha) cols.push({ header: 'Fecha Plan.', key: 'Fecha', width: 14 });
            cols.push(
                { header: 'Ton', key: 'Ton', width: 10 },
                { header: 'Comprometida', key: 'Comprometida', width: 13 },
                { header: 'Estado Picking', key: 'EstadoPicking', width: 16 },
            );
            ws.columns = cols;
            ws.getRow(1).font = { bold: true };
            ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3864' } };
            ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
            data.forEach(r => {
                const row = {
                    Cuadro: r.RouteNumber, Ruta: r.RouteName, Prioridad: r.Prioridad,
                    Ton: Math.round((r.PesoKg || 0) / 100) / 10,
                    Comprometida: r.Comprometida ? 'Sí' : '', EstadoPicking: r.EstadoPicking,
                };
                if (conFecha) row.Fecha = fmtFecha(r.FechaPlanDespacho);
                ws.addRow(row);
            });
            ws.getColumn('Ton').numFmt = '#,##0.0';
        };
        addSheet('Programados', programados, true);
        addSheet('Listos para programar', listos, false);
        addSheet('Listos para despachar', listosDespachar, true);

        const hoy = new Date().toISOString().slice(0, 10);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="cuadros_${hoy}.xlsx"`);
        await wb.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('GET /api/reportes/plan-despachos/export error:', err);
        if (!res.headersSent) res.status(500).json({ error: 'Error al generar el Excel' });
    }
});

// Acceso para definir fecha plan / repriorizar: permiso 'priorizacion' o Admin
function requirePriorizar(req, res, next) {
    const u = req.session && req.session.user;
    if (!u) return res.status(401).json({ error: 'No autenticado' });
    if (u.rol === 'Admin' || (u.permisos && u.permisos.includes('priorizacion'))) return next();
    return res.status(403).json({ error: 'Sin permiso de priorización' });
}

// POST /api/reportes/plan-despachos/comprometida — marca/desmarca un cuadro como
// "Comprometida" (entrega comprometida a destacar). Mismo permiso que priorizar.
router.post('/plan-despachos/comprometida', requirePriorizar, async (req, res) => {
    try {
        const id = parseInt(req.body.id_routePlan);
        if (!id) return res.status(400).json({ error: 'id_routePlan requerido' });
        const val = req.body.comprometida ? 1 : 0;
        const pool = getPool();
        const r = await pool.request()
            .input('id', sql.Int, id).input('v', sql.Bit, val).input('centro', sql.Int, 3)
            .query(`UPDATE OrderRoutePlan SET Comprometida = @v WHERE ID_RoutePlan = @id AND ID_Centro = @centro`);
        if (r.rowsAffected[0] === 0) return res.status(404).json({ error: 'Ruta no encontrada o no es de Escuintla' });
        res.json({ ok: true, comprometida: !!val });
    } catch (err) {
        console.error('POST /api/reportes/plan-despachos/comprometida error:', err);
        res.status(500).json({ error: 'Error al marcar comprometida' });
    }
});

// POST /api/reportes/plan-despachos/fecha-plan — fija la Fecha Planificada de un cuadro (Escuintla)
router.post('/plan-despachos/fecha-plan', requirePriorizar, async (req, res) => {
    try {
        const id = parseInt(req.body.id_routePlan);
        if (!id) return res.status(400).json({ error: 'id_routePlan requerido' });
        const raw = req.body.fecha;
        let fecha = null; // vacío = quitar
        if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
            fecha = String(raw).trim().slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ error: 'Fecha inválida (YYYY-MM-DD)' });
        }
        const pool = getPool();
        // Pasar la fecha como texto y convertirla en SQL (estilo 23 = ISO yyyy-mm-dd).
        // Con sql.Date el driver (useUTC:false) la interpreta en hora local y resta un día.
        const r = await pool.request()
            .input('id', sql.Int, id).input('f', sql.VarChar(10), fecha).input('centro', sql.Int, 3)
            .query(`
                UPDATE OrderRoutePlan SET FechaPlanDespacho = CONVERT(date, @f, 23)
                WHERE ID_RoutePlan = @id AND ID_Centro = @centro AND EstadoDespacho <> 'Finalizado'
            `);
        if (r.rowsAffected[0] === 0) return res.status(404).json({ error: 'Ruta no encontrada, no es de Escuintla o ya finalizó' });
        res.json({ ok: true });
    } catch (err) {
        console.error('POST /api/reportes/plan-despachos/fecha-plan error:', err);
        res.status(500).json({ error: 'Error al guardar la fecha' });
    }
});

// POST /api/reportes/plan-despachos/sync-fecha — alinea la Fecha Planificada con la prioridad.
// Se llama DESPUÉS de repriorizar: el cuadro hereda la fecha del que le queda justo encima
// en la cola (Prioridad - 1). Si queda de #1 o encima no tiene fecha, cae a HOY.
// "Subir prio = traer a hoy". Solo Escuintla, Pendiente/Iniciado, con permiso de priorización.
router.post('/plan-despachos/sync-fecha', requirePriorizar, async (req, res) => {
    try {
        const id = parseInt(req.body.id_routePlan);
        if (!id) return res.status(400).json({ error: 'id_routePlan requerido' });
        const pool = getPool();
        const r = await pool.request()
            .input('id', sql.Int, id).input('centro', sql.Int, 3)
            .query(`
                UPDATE orp
                SET orp.FechaPlanDespacho = COALESCE(prev.FechaPlanDespacho, CAST(GETDATE() AS DATE))
                FROM OrderRoutePlan orp
                OUTER APPLY (
                    SELECT TOP 1 p.FechaPlanDespacho
                    FROM OrderRoutePlan p
                    WHERE p.ID_Centro = @centro AND p.Estado IN ('Pendiente', 'Iniciado')
                      AND p.Prioridad IS NOT NULL AND p.Prioridad < orp.Prioridad
                    ORDER BY p.Prioridad DESC
                ) prev
                WHERE orp.ID_RoutePlan = @id AND orp.ID_Centro = @centro
                  AND orp.Estado IN ('Pendiente', 'Iniciado') AND orp.Prioridad IS NOT NULL
            `);
        res.json({ ok: true, updated: r.rowsAffected[0] });
    } catch (err) {
        console.error('POST /api/reportes/plan-despachos/sync-fecha error:', err);
        res.status(500).json({ error: 'Error al sincronizar la fecha' });
    }
});

// POST /api/reportes/plan-despachos/prioridad-despacho — mueve un cuadro dentro de la
// cola de DESPACHO (picking terminado, sin despachar). Recorre a los demás para hacerle
// lugar, compacta 1..N y alinea la Fecha Planificada con el cuadro que le queda justo
// encima (si queda de #1 o encima no tiene fecha → HOY). Solo Escuintla.
// La cola y su asignación FIFO las mantiene SP_NormalizePrioridadDespacho.
router.post('/plan-despachos/prioridad-despacho', requirePriorizar, async (req, res) => {
    const id = parseInt(req.body.id_routePlan);
    const prio = parseInt(req.body.prioridad);
    if (!id) return res.status(400).json({ error: 'id_routePlan requerido' });
    if (isNaN(prio) || prio < 1) return res.status(400).json({ error: 'Prioridad inválida (1 o mayor)' });
    const CENTRO = 3;
    const tx = new sql.Transaction(getPool());
    try {
        await tx.begin();
        const rq = () => new sql.Request(tx).input('centro', sql.Int, CENTRO);
        await rq().query(`EXEC sp_getapplock @Resource = N'PrioridadDespacho_3', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 15000`);
        // Asegura que la cola esté al día (incluye recién terminados) antes de mover.
        await new sql.Request(tx).input('ID_Centro', sql.Int, CENTRO).execute('SP_NormalizePrioridadDespacho');
        const cur = (await rq().input('id', sql.Int, id).query(`
            SELECT PrioridadDespacho,
                   (SELECT COUNT(*) FROM OrderRoutePlan q
                    WHERE q.ID_Centro = @centro AND q.Estado = 'Finalizado'
                      AND ISNULL(q.EstadoDespacho, 'Pendiente') <> 'Finalizado') AS Total
            FROM OrderRoutePlan
            WHERE ID_RoutePlan = @id AND ID_Centro = @centro AND Estado = 'Finalizado'
              AND ISNULL(EstadoDespacho, 'Pendiente') <> 'Finalizado'`)).recordset[0];
        if (!cur || cur.PrioridadDespacho == null) {
            await tx.rollback();
            return res.status(409).json({ error: 'El cuadro no está en la cola de despacho (picking sin terminar, ya despachado o no es de Escuintla)' });
        }
        const viejo = cur.PrioridadDespacho;
        const nuevo = Math.min(prio, cur.Total);
        if (nuevo !== viejo) {
            const cola = `ID_Centro = @centro AND Estado = 'Finalizado' AND ISNULL(EstadoDespacho, 'Pendiente') <> 'Finalizado' AND ID_RoutePlan <> @id`;
            const r2 = rq().input('id', sql.Int, id).input('viejo', sql.Int, viejo).input('nuevo', sql.Int, nuevo);
            await r2.query(nuevo < viejo
                ? `UPDATE OrderRoutePlan SET PrioridadDespacho = PrioridadDespacho + 1 WHERE ${cola} AND PrioridadDespacho >= @nuevo AND PrioridadDespacho < @viejo;
                   UPDATE OrderRoutePlan SET PrioridadDespacho = @nuevo WHERE ID_RoutePlan = @id;`
                : `UPDATE OrderRoutePlan SET PrioridadDespacho = PrioridadDespacho - 1 WHERE ${cola} AND PrioridadDespacho > @viejo AND PrioridadDespacho <= @nuevo;
                   UPDATE OrderRoutePlan SET PrioridadDespacho = @nuevo WHERE ID_RoutePlan = @id;`);
            // La fecha es resultado de la prioridad: hereda la del cuadro de arriba; #1 → hoy.
            await rq().input('id', sql.Int, id).input('nuevo', sql.Int, nuevo).query(`
                UPDATE orp
                SET orp.FechaPlanDespacho = COALESCE(prev.FechaPlanDespacho, CAST(GETDATE() AS DATE))
                FROM OrderRoutePlan orp
                OUTER APPLY (
                    SELECT TOP 1 p.FechaPlanDespacho FROM OrderRoutePlan p
                    WHERE p.ID_Centro = @centro AND p.Estado = 'Finalizado'
                      AND ISNULL(p.EstadoDespacho, 'Pendiente') <> 'Finalizado'
                      AND p.PrioridadDespacho = @nuevo - 1
                ) prev
                WHERE orp.ID_RoutePlan = @id`);
            await new sql.Request(tx).input('ID_Centro', sql.Int, CENTRO).execute('SP_NormalizePrioridadDespacho');
        }
        await tx.commit();
        res.json({ ok: true, antes: viejo, ahora: nuevo });
    } catch (err) {
        try { await tx.rollback(); } catch { /* ya revertida */ }
        console.error('POST /api/reportes/plan-despachos/prioridad-despacho error:', err);
        res.status(500).json({ error: 'Error al guardar la prioridad de despacho' });
    }
});

// ── Confirmación de entregas con el cliente (modo pedido) ──
// Teléfono = OPM.Telefono (ORDR.U_Celular, persistido en la ingesta). Estado por OV
// dentro del cuadro: 'Si' (recibe) / 'No' (+ fecha en que sí puede recibir) / sin fila.

// Cuadro del centro seleccionado (o null)
async function rutaDelCentro(pool, idRoutePlan, centro) {
    const r = await pool.request().input('id', sql.Int, idRoutePlan).input('centro', sql.Int, centro)
        .query(`SELECT ID_RoutePlan, EstadoDespacho FROM OrderRoutePlan WHERE ID_RoutePlan = @id AND ID_Centro = @centro`);
    return r.recordset[0] || null;
}

// GET /api/reportes/plan-despachos/confirmaciones/:idRoutePlan
router.get('/plan-despachos/confirmaciones/:idRoutePlan', requireReportes, async (req, res) => {
    try {
        const id = parseInt(req.params.idRoutePlan);
        if (!id) return res.status(400).json({ error: 'Cuadro inválido' });
        const pool = getPool();
        const ruta = await rutaDelCentro(pool, id, req.session.user.selectedCentro);
        if (!ruta) return res.status(404).json({ error: 'Cuadro no encontrado en este centro' });
        const r = await pool.request().input('id', sql.Int, id).query(`
            SELECT LTRIM(RTRIM(opm.OV_Number)) AS OV_Number, opm.DocType, opm.Telefono,
                   ce.Estado, CONVERT(varchar(10), ce.FechaRecepcion, 23) AS FechaRecepcion,
                   ce.Comentario, ce.Usuario, ce.Fecha, ce.ComentarioUsuario, ce.ComentarioFecha
            FROM OrderPickingManagement opm
            LEFT JOIN dbo.ConfirmacionEntrega ce
                   ON ce.ID_RoutePlan = opm.ID_RoutePlan AND ce.OV_Number = LTRIM(RTRIM(opm.OV_Number))
            WHERE opm.ID_RoutePlan = @id`);
        const u = req.session.user;
        const puedeMarcar = u.rol === 'Admin' || (u.permisos && u.permisos.includes('priorizacion'));
        res.json({ editable: puedeMarcar && ruta.EstadoDespacho !== 'Finalizado', docs: r.recordset });
    } catch (err) {
        console.error('GET confirmaciones', err);
        res.status(500).json({ error: 'Error al cargar confirmaciones' });
    }
});

// Valida que la OV esté en el cuadro del centro y que el cuadro no esté despachado.
// Devuelve { status, error } o null si todo está bien.
async function validarOvConfirmable(pool, req, id, ov) {
    if (!id || !ov) return { status: 400, error: 'Cuadro y OV requeridos' };
    const ruta = await rutaDelCentro(pool, id, req.session.user.selectedCentro);
    if (!ruta) return { status: 404, error: 'Cuadro no encontrado en este centro' };
    if (ruta.EstadoDespacho === 'Finalizado') return { status: 409, error: 'El cuadro ya fue despachado' };
    const doc = await pool.request().input('id', sql.Int, id).input('ov', sql.NVarChar(50), ov).query(`
        SELECT 1 AS ok FROM OrderPickingManagement
        WHERE ID_RoutePlan = @id AND LTRIM(RTRIM(OV_Number)) = @ov AND DocType = 'OV' AND NoDespachada = 0`);
    if (!doc.recordset.length) return { status: 404, error: 'La OV no está en este cuadro' };
    return null;
}
function usuarioSesion(req) {
    const u = req.session.user;
    return (u && (u.nombre || u.usuario)) || 'Sistema';
}

// POST /api/reportes/plan-despachos/confirmacion
// { id_routePlan, ov, estado: 'Si' | 'No' | null, fecha (YYYY-MM-DD, requerida si 'No'), comentario? }
// Solo quien puede priorizar marca la confirmación (ver: cualquiera con Plan de Despachos).
// El comentario es independiente de la marca: solo se toca si viene 'comentario' con estado 'No'
// (el popover del No lo trae precargado). Quitar la marca conserva el comentario.
router.post('/plan-despachos/confirmacion', requirePriorizar, async (req, res) => {
    try {
        const id = parseInt(req.body.id_routePlan);
        const ov = String(req.body.ov || '').trim();
        const estado = req.body.estado == null || req.body.estado === '' ? null : String(req.body.estado);
        if (estado !== null && estado !== 'Si' && estado !== 'No') return res.status(400).json({ error: 'Estado inválido' });
        let fecha = null;
        if (estado === 'No') {
            fecha = String(req.body.fecha || '').trim().slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ error: 'Indicá la fecha en que el cliente sí puede recibir' });
        }
        const conComentario = estado === 'No' && Object.prototype.hasOwnProperty.call(req.body, 'comentario');
        const comentario = conComentario ? (String(req.body.comentario || '').trim().slice(0, 500) || null) : null;
        const pool = getPool();
        const inval = await validarOvConfirmable(pool, req, id, ov);
        if (inval) return res.status(inval.status).json({ error: inval.error });
        if (estado === 'No') {
            const hoy = await pool.request().input('f', sql.VarChar(10), fecha)
                .query(`SELECT CASE WHEN CONVERT(date, @f, 23) >= CAST(GETDATE() AS date) THEN 1 ELSE 0 END AS ok`);
            if (!hoy.recordset[0].ok) return res.status(400).json({ error: 'La fecha no puede ser anterior a hoy' });
        }
        const usuario = usuarioSesion(req);
        const rq = pool.request().input('id', sql.Int, id).input('ov', sql.NVarChar(50), ov);
        if (estado === null) {
            // Quitar la marca: si hay comentario la fila se queda (solo comentario).
            await rq.query(`
                UPDATE dbo.ConfirmacionEntrega SET Estado = NULL, FechaRecepcion = NULL, Usuario = NULL
                 WHERE ID_RoutePlan = @id AND OV_Number = @ov;
                DELETE FROM dbo.ConfirmacionEntrega
                 WHERE ID_RoutePlan = @id AND OV_Number = @ov AND ISNULL(Comentario, '') = '';`);
        } else {
            // Fecha como texto + CONVERT estilo 23 (con sql.Date el driver resta un día)
            await rq.input('e', sql.NVarChar(10), estado).input('f', sql.VarChar(10), fecha)
                .input('cs', sql.Bit, conComentario ? 1 : 0)
                .input('c', sql.NVarChar(500), comentario).input('u', sql.NVarChar(100), usuario)
                .query(`
                    UPDATE dbo.ConfirmacionEntrega
                       SET Estado = @e, FechaRecepcion = CONVERT(date, @f, 23), Usuario = @u, Fecha = GETDATE(),
                           ComentarioUsuario = CASE WHEN @cs = 1 AND ISNULL(Comentario, N'') <> ISNULL(@c, N'') THEN @u ELSE ComentarioUsuario END,
                           ComentarioFecha   = CASE WHEN @cs = 1 AND ISNULL(Comentario, N'') <> ISNULL(@c, N'') THEN GETDATE() ELSE ComentarioFecha END,
                           Comentario        = CASE WHEN @cs = 1 THEN @c ELSE Comentario END
                     WHERE ID_RoutePlan = @id AND OV_Number = @ov;
                    IF @@ROWCOUNT = 0
                        INSERT INTO dbo.ConfirmacionEntrega (ID_RoutePlan, OV_Number, Estado, FechaRecepcion, Comentario, Usuario, ComentarioUsuario, ComentarioFecha)
                        VALUES (@id, @ov, @e, CONVERT(date, @f, 23), @c, @u,
                                CASE WHEN @c IS NULL THEN NULL ELSE @u END, CASE WHEN @c IS NULL THEN NULL ELSE GETDATE() END);`);
        }
        res.json({ ok: true });
    } catch (err) {
        console.error('POST confirmacion', err);
        res.status(500).json({ error: 'Error al guardar la confirmación' });
    }
});

// POST /api/reportes/plan-despachos/confirmacion/comentario
// { id_routePlan, ov, comentario } — comentario de la OV, con o sin marca Sí/No.
// Vacío = borrar el comentario (y la fila si no tiene marca).
router.post('/plan-despachos/confirmacion/comentario', requirePriorizar, async (req, res) => {
    try {
        const id = parseInt(req.body.id_routePlan);
        const ov = String(req.body.ov || '').trim();
        const comentario = String(req.body.comentario || '').trim().slice(0, 500) || null;
        const pool = getPool();
        const inval = await validarOvConfirmable(pool, req, id, ov);
        if (inval) return res.status(inval.status).json({ error: inval.error });
        const rq = pool.request().input('id', sql.Int, id).input('ov', sql.NVarChar(50), ov)
            .input('c', sql.NVarChar(500), comentario).input('u', sql.NVarChar(100), usuarioSesion(req));
        if (comentario === null) {
            await rq.query(`
                UPDATE dbo.ConfirmacionEntrega SET Comentario = NULL, ComentarioUsuario = NULL, ComentarioFecha = NULL
                 WHERE ID_RoutePlan = @id AND OV_Number = @ov;
                DELETE FROM dbo.ConfirmacionEntrega
                 WHERE ID_RoutePlan = @id AND OV_Number = @ov AND Estado IS NULL;`);
        } else {
            await rq.query(`
                UPDATE dbo.ConfirmacionEntrega SET Comentario = @c, ComentarioUsuario = @u, ComentarioFecha = GETDATE()
                 WHERE ID_RoutePlan = @id AND OV_Number = @ov;
                IF @@ROWCOUNT = 0
                    INSERT INTO dbo.ConfirmacionEntrega (ID_RoutePlan, OV_Number, Estado, Comentario, ComentarioUsuario, ComentarioFecha)
                    VALUES (@id, @ov, NULL, @c, @u, GETDATE());`);
        }
        res.json({ ok: true });
    } catch (err) {
        console.error('POST confirmacion/comentario', err);
        res.status(500).json({ error: 'Error al guardar el comentario' });
    }
});

module.exports = router;
