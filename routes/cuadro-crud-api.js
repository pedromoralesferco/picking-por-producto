// ============================================================
// CRUD de cuadros de ruta (pivoteo en carril) — HUB Escuintla.
// App-first: edita el cuadro en el app y encola el cambio (CuadroEdicionCola)
// para sincronizar a SAP por Service Layer (Fase 3). NO escribe a SAP aquí.
// ============================================================
const express = require('express');
const router = express.Router();
const { getPool, sql } = require('../db');
const { getSapDb, getLisaDb } = require('../config/paises');

// Puede editar cuadros: priorizacion, operativo o Admin.
function requireCrud(req, res, next) {
    const u = req.session && req.session.user;
    if (!u) return res.status(401).json({ error: 'No autenticado' });
    if (u.rol === 'Admin' || (u.permisos && (u.permisos.includes('priorizacion') || u.permisos.includes('reportes_operativo')))) return next();
    return res.status(403).json({ error: 'Sin permiso para editar cuadros' });
}

// País con el que trabaja la pantalla de placas: México usa lo suyo, el resto sigue en Guatemala.
function paisPlacas(req) {
    const u = req.session && req.session.user;
    return u && u.selectedPais === 'MX' ? 'MX' : 'GT';
}

// México: su @camiones tiene solo unas cuantas unidades y Logística escribe la placa a mano
// en el cuadro, así que se suman las placas usadas en los cuadros de los últimos 90 días.
// La misma placa aparece con y sin guiones (YR-7559-E / YR7559E): se compara sin guiones.
async function buscarCamionesMX(q) {
    const db = getSapDb('MX');
    const norm = c => `REPLACE(REPLACE(UPPER(LTRIM(RTRIM(${c}))), '-', ''), ' ', '') COLLATE DATABASE_DEFAULT`;
    const r = await getPool().request()
        .input('q', sql.NVarChar(50), '%' + q + '%')
        .input('qn', sql.NVarChar(50), '%' + q.toUpperCase().replace(/[-\s]/g, '') + '%')
        .query(`
            WITH unidades AS (
                SELECT ${norm('c.U_Camion')} AS Clave, 0 AS Origen, CAST('20990101' AS DATETIME) AS Fecha, 0 AS Doc,
                       LTRIM(RTRIM(c.U_Camion)) COLLATE DATABASE_DEFAULT AS Placa,
                       CAST(c.U_Capacidad AS DECIMAL(10,2)) AS Capacidad,
                       LTRIM(RTRIM(c.U_Proveedor)) COLLATE DATABASE_DEFAULT AS Transportista,
                       CAST(c.U_CardCode AS NVARCHAR(50)) COLLATE DATABASE_DEFAULT AS CardCode,
                       LTRIM(RTRIM(c.U_Piloto)) COLLATE DATABASE_DEFAULT AS Piloto,
                       CAST(c.U_ID_Camion AS NVARCHAR(50)) COLLATE DATABASE_DEFAULT AS IDCamion
                FROM [server-sql].[${db}].dbo.[@CAMIONES] c WITH (NOLOCK)
                WHERE LTRIM(RTRIM(ISNULL(c.U_Camion, ''))) <> ''
                UNION ALL
                SELECT ${norm('e.U_Placa')}, 1, e.CreateDate, e.DocNum,
                       LTRIM(RTRIM(e.U_Placa)) COLLATE DATABASE_DEFAULT,
                       TRY_CAST(e.U_Capacidad AS DECIMAL(10,2)),
                       p.CardName COLLATE DATABASE_DEFAULT,
                       CAST(e.U_CardCode AS NVARCHAR(50)) COLLATE DATABASE_DEFAULT,
                       LTRIM(RTRIM(e.U_Chofer)) COLLATE DATABASE_DEFAULT,
                       CAST(e.U_ID_Camion AS NVARCHAR(50)) COLLATE DATABASE_DEFAULT
                FROM [server-sql].[${db}].dbo.[@CUADRO_RUTA_E] e WITH (NOLOCK)
                LEFT JOIN [server-sql].[${db}].dbo.OCRD p WITH (NOLOCK) ON p.CardCode = e.U_CardCode
                WHERE LTRIM(RTRIM(ISNULL(e.U_Placa, ''))) <> '' AND e.CreateDate >= DATEADD(DAY, -90, GETDATE())
            ), unicas AS (
                SELECT *, ROW_NUMBER() OVER (PARTITION BY Clave ORDER BY Origen, Fecha DESC, Doc DESC) AS rn FROM unidades
            )
            SELECT TOP 25 Placa, NULLIF(Capacidad, 0) AS Capacidad, Transportista, CardCode, Piloto, IDCamion
            FROM unicas
            WHERE rn = 1 AND (@q = '%%' OR Placa LIKE @q OR Transportista LIKE @q OR Piloto LIKE @q
                              OR (@qn <> '%%' AND Clave LIKE @qn))
            ORDER BY Placa`);
    return r.recordset;
}

// GET /api/cuadro/camiones/buscar?q= — búsqueda formateada contra @camiones (SAP)
router.get('/camiones/buscar', requireCrud, async (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        if (paisPlacas(req) === 'MX') return res.json(await buscarCamionesMX(q));
        const db = getSapDb('GT');
        const reqS = getPool().request().input('q', sql.NVarChar(50), '%' + q + '%');
        const r = await reqS.query(`
            SELECT TOP 25
                   LTRIM(RTRIM(c.U_Camion)) AS Placa,
                   c.U_Capacidad            AS Capacidad,
                   LTRIM(RTRIM(c.U_Proveedor)) AS Transportista,
                   c.U_CardCode             AS CardCode,
                   LTRIM(RTRIM(c.U_Piloto)) AS Piloto,
                   c.U_ID_Camion            AS IDCamion
            FROM [server-sql].[${db}].dbo.[@camiones] c WITH (NOLOCK)
            WHERE LTRIM(RTRIM(ISNULL(c.U_Camion,''))) <> ''
              AND ( @q = '%%'
                 OR c.U_Camion   COLLATE DATABASE_DEFAULT LIKE @q
                 OR c.U_Proveedor COLLATE DATABASE_DEFAULT LIKE @q
                 OR c.U_Piloto    COLLATE DATABASE_DEFAULT LIKE @q )
            ORDER BY c.U_Camion`);
        res.json(r.recordset);
    } catch (err) {
        console.error('GET /cuadro/camiones/buscar error:', err);
        res.status(500).json({ error: 'Error al buscar camiones' });
    }
});

// POST /api/cuadro/:routeNumber/placa — asignar placa al cuadro (app-first) y
// encolar el cambio para sincronizar el header en SAP (Service Layer, Fase 3).
router.post('/:routeNumber/placa', requireCrud, async (req, res) => {
    try {
        const rn = parseInt(req.params.routeNumber);
        if (!rn) return res.status(400).json({ error: 'RouteNumber requerido' });
        const placa = String(req.body.placa || '').trim();
        if (!placa) return res.status(400).json({ error: 'Placa requerida' });
        const capacidad = req.body.capacidad != null && req.body.capacidad !== '' ? Number(req.body.capacidad) : null;
        const idCamion = req.body.idCamion != null ? String(req.body.idCamion).trim() : null;
        const transportista = req.body.transportista != null ? String(req.body.transportista).trim() : null;
        const cardCode = req.body.cardCode != null ? String(req.body.cardCode).trim() : null;
        const pool = getPool();
        // SAP = fuente de la verdad: si el cuadro YA tiene placa en SAP, no se
        // reasigna desde el app (idempotente, respeta SAP). Solo se puede asignar
        // cuando SAP está vacío (rellenar el hueco).
        const pais = paisPlacas(req);
        const db = getSapDb(pais);
        const sapChk = await pool.request().input('rn', sql.Int, rn)
            .query(`SELECT TOP 1 LTRIM(RTRIM(ISNULL(U_Placa,''))) AS Placa
                    FROM [server-sql].[${db}].dbo.[@CUADRO_RUTA_E] WITH (NOLOCK)
                    WHERE DocNum = @rn`);
        const placaSap = sapChk.recordset[0] && sapChk.recordset[0].Placa;
        if (placaSap && placaSap.trim() !== '') {
            return res.status(409).json({ error: 'SAP_TIENE_PLACA', mensaje: 'Este cuadro ya tiene placa asignada en SAP (' + placaSap.trim() + '). No se reasigna desde el app.' });
        }
        const upd = await pool.request()
            .input('rn', sql.Int, rn)
            .input('placa', sql.NVarChar(20), placa)
            .input('cap', sql.Decimal(10, 2), capacidad)
            .input('idc', sql.NVarChar(30), idCamion)
            .input('tr', sql.NVarChar(100), transportista)
            .input('pais', sql.NVarChar(10), pais)
            .query(`
                UPDATE OrderRoutePlan
                SET PlacaApp = @placa, CapacidadApp = @cap, IDCamionApp = @idc,
                    TransportistaApp = @tr, PlacaPendienteSync = 1
                WHERE RouteNumber = @rn AND Pais = @pais AND (@pais = 'MX' OR ID_Centro = 3)`);
        if (upd.rowsAffected[0] === 0) return res.status(404).json({ error: pais === 'MX' ? 'Cuadro no encontrado en México' : 'Cuadro no encontrado en Escuintla' });
        // La cola de ediciones escribe en el SAP de Guatemala: la placa de México queda solo en el app.
        if (pais === 'MX') return res.json({ ok: true, placa, pendienteSync: false, soloApp: true });
        const autor = (req.session.user && (req.session.user.nombre || req.session.user.usuario)) || 'Sistema';
        await pool.request()
            .input('rn', sql.Int, rn)
            .input('payload', sql.NVarChar(sql.MAX), JSON.stringify({ placa, capacidad, idCamion, transportista, cardCode }))
            .input('autor', sql.NVarChar(100), autor)
            .query(`INSERT INTO dbo.CuadroEdicionCola (RouteNumber, Ambito, Accion, Payload, Usuario)
                    VALUES (@rn, 'HEADER', 'PLACA', @payload, @autor)`);
        res.json({ ok: true, placa, pendienteSync: true });
    } catch (err) {
        console.error('POST /cuadro/:rn/placa error:', err);
        res.status(500).json({ error: 'Error al asignar placa' });
    }
});

// ── Helpers ──────────────────────────────────────────────

// Busca un doc (OV/TR/RMA) en SAP/Lisa: tipo, cliente, líneas, en preparación.
async function lookupDoc(pool, docRaw, tipoForzado) {
    const forzar = (tipoForzado === 'OV' || tipoForzado === 'TR' || tipoForzado === 'RMA') ? tipoForzado : null;
    const num = parseInt(String(docRaw).replace(/\D/g, ''));
    const out = { doc: String(docRaw).trim(), tipo: null, cliente: null, lineas: null, enPrepa: false, encontrado: false };
    if (!num || isNaN(num)) return out;
    const db = getSapDb('GT'); const lisa = 'lisa_' + db;
    if (forzar !== 'TR' && forzar !== 'RMA') {
        try {
            const ov = await pool.request().input('d', sql.Int, num).query(`
                SELECT TOP 1 c.CardName AS Cliente, o.U_Estado2 AS Estado2
                FROM [server-sql].[${db}].dbo.ORDR o WITH (NOLOCK)
                LEFT JOIN [server-sql].[${db}].dbo.OCRD c WITH (NOLOCK) ON c.CardCode = o.CardCode
                WHERE o.DocNum = @d`);
            if (ov.recordset.length) {
                out.tipo = 'OV'; out.encontrado = true;
                out.cliente = ov.recordset[0].Cliente || null;
                out.enPrepa = String(ov.recordset[0].Estado2 || '').trim() === '03';
            }
        } catch (e) { console.error('lookupDoc OV:', e.message); }
    }
    if (!out.tipo && forzar !== 'OV' && forzar !== 'RMA') {
        try {
            const tr = await pool.request().input('d', sql.Int, num).query(`
                SELECT TOP 1 c.CardName AS Cliente, wh.WhsName AS Destino, o.U_Estado2 AS Estado2
                FROM [server-sql].[${db}].dbo.OWTQ o WITH (NOLOCK)
                LEFT JOIN [server-sql].[${db}].dbo.OCRD c WITH (NOLOCK) ON c.CardCode = o.CardCode
                LEFT JOIN [server-sql].[${db}].dbo.OWHS wh WITH (NOLOCK) ON wh.WhsCode = o.ToWhsCode
                WHERE o.DocNum = @d`);
            if (tr.recordset.length) {
                out.tipo = 'TR'; out.encontrado = true;
                out.cliente = tr.recordset[0].Destino || tr.recordset[0].Cliente || null;
                out.enPrepa = String(tr.recordset[0].Estado2 || '').trim() === '03';
            }
        } catch (e) { console.error('lookupDoc TR:', e.message); }
    }
    // RMA = llamada de servicio (OSCL). Misma vista que usa SP_AddDocToCuadroApp, que solo agrega las abiertas.
    // Solo si se pide el tipo: un número corto podría coincidir con otra cosa.
    if (forzar === 'RMA') {
        const r = await pool.request().input('d', sql.Int, num).query(`
            SELECT MAX(CustmrName) AS Cliente, MAX([Status]) AS Estado, COUNT(DISTINCT LineNum) AS Lineas,
                   SUM(RMAQty) AS Pedido, SUM(ShippedQty) AS Enviado, SUM(CASE WHEN OpenQty > 0 THEN 1 ELSE 0 END) AS Abiertas
            FROM [server-sql].[${db}].dbo.NWR_RMASTATUS WITH (NOLOCK)
            WHERE CallId = @d AND ItemCode IS NOT NULL`);
        const x = r.recordset[0];
        out.tipo = 'RMA';
        if (x && x.Lineas > 0) {
            out.encontrado = true; out.cliente = x.Cliente || null; out.lineas = x.Lineas;
            out.enPrepa = x.Estado === 'O'; out.cerrado = x.Estado !== 'O';
            out.pedido = Number(x.Pedido) || 0; out.enviado = Number(x.Enviado) || 0;
            out.yaEnviado = !x.Abiertas;   // Lisa ya registra como enviadas todas sus líneas
        }
    }
    if (!out.tipo && forzar) out.tipo = forzar;
    // líneas desde Lisa
    try {
        const d = String(num);
        if (out.tipo === 'OV') {
            const r = await pool.request().input('d', sql.VarChar(50), d).query(`
                SELECT COUNT(DISTINCT l.IdProduct) AS Lineas
                FROM [server-sql].[${lisa}].dbo.[CustomerOrder] co WITH (NOLOCK)
                JOIN [server-sql].[${lisa}].dbo.[CustomerOrderLine] l WITH (NOLOCK) ON l.IdCustomerOrder = co.IdCustomerOrder
                WHERE co.IdAccountableOrder = @d`);
            out.lineas = r.recordset[0].Lineas || 0;
        } else if (out.tipo === 'TR') {
            const r = await pool.request().input('d', sql.VarChar(50), d).query(`
                SELECT COUNT(DISTINCT l.IdProduct) AS Lineas
                FROM [server-sql].[${lisa}].dbo.[TransferRequest] co WITH (NOLOCK)
                JOIN [server-sql].[${lisa}].dbo.[TransferRequestLines] l WITH (NOLOCK) ON l.IdTransferRequest = co.IdTransferRequest
                WHERE co.DocNum = @d`);
            out.lineas = r.recordset[0].Lineas || 0;
        }
    } catch (e) { console.error('lookupDoc lineas:', e.message); }
    return out;
}

// Encola una edición de cuadro en el outbox (para sincronizar a SAP, Fase 3).
async function encolar(pool, { rn, ambito, accion, ov, tipo, payload, autor }) {
    await pool.request()
        .input('rn', sql.Int, rn)
        .input('ambito', sql.NVarChar(10), ambito)
        .input('accion', sql.NVarChar(10), accion)
        .input('ov', sql.NVarChar(50), ov || null)
        .input('tipo', sql.NVarChar(10), tipo || null)
        .input('payload', sql.NVarChar(sql.MAX), payload ? JSON.stringify(payload) : null)
        .input('autor', sql.NVarChar(100), autor || 'Sistema')
        .query(`INSERT INTO dbo.CuadroEdicionCola (RouteNumber, Ambito, Accion, OV_Number, DocType, Payload, Usuario)
                VALUES (@rn, @ambito, @accion, @ov, @tipo, @payload, @autor)`);
}

// ── Endpoints de edición de líneas ───────────────────────

// GET /api/cuadro/doc-lookup?doc=&tipo= — previsualiza un doc a agregar.
router.get('/doc-lookup', requireCrud, async (req, res) => {
    try {
        const pool = getPool();
        const info = await lookupDoc(pool, req.query.doc, req.query.tipo);
        // ¿ya está en un cuadro del app (Escuintla)?
        if (info.tipo) {
            const num = parseInt(String(req.query.doc).replace(/\D/g, ''));
            const r = await pool.request().input('ov', sql.NVarChar(50), String(num)).input('tipo', sql.NVarChar(10), info.tipo)
                .query(`SELECT TOP 1 orp.RouteNumber
                        FROM dbo.OrderPickingManagement opm
                        INNER JOIN dbo.OrderRoutePlan orp ON orp.ID_RoutePlan = opm.ID_RoutePlan
                        WHERE opm.OV_Number COLLATE DATABASE_DEFAULT = @ov COLLATE DATABASE_DEFAULT
                          AND opm.DocType = @tipo AND opm.NoDespachada = 0
                          AND orp.ID_Centro = 3 AND orp.Pais = 'GT'
                          -- Un cuadro ya despachado no cede el doc: se agrega nuevo con el saldo de Lisa.
                          AND ISNULL(orp.EstadoDespacho,'Pendiente') <> 'Finalizado'`);
            info.enCuadroApp = r.recordset[0] ? r.recordset[0].RouteNumber : null;
        }
        res.json(info);
    } catch (err) {
        console.error('GET /cuadro/doc-lookup error:', err);
        res.status(500).json({ error: 'Error al buscar el documento' });
    }
});

// GET /api/cuadro/cuadros-destino?q= — cuadros candidatos para mover documentos.
router.get('/cuadros-destino', requireCrud, async (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        const excluir = parseInt(req.query.excluir) || 0;
        const pool = getPool();
        const r = await pool.request().input('q', sql.NVarChar(50), '%' + q + '%').input('ex', sql.Int, excluir)
            .query(`SELECT TOP 25 orp.RouteNumber, orp.RouteName, orp.Estado, orp.EstadoDespacho,
                           (SELECT COUNT(*) FROM dbo.OrderPickingManagement o WHERE o.ID_RoutePlan = orp.ID_RoutePlan AND o.NoDespachada = 0) AS Docs
                    FROM dbo.OrderRoutePlan orp
                    WHERE orp.ID_Centro = 3 AND orp.Pais = 'GT'
                      AND ISNULL(orp.EstadoDespacho,'') <> 'Finalizado'
                      AND orp.RouteNumber <> @ex
                      AND (@q = '%%' OR CAST(orp.RouteNumber AS NVARCHAR(20)) LIKE @q OR orp.RouteName LIKE @q)
                    ORDER BY orp.RouteNumber DESC`);
        res.json(r.recordset);
    } catch (err) {
        console.error('GET /cuadro/cuadros-destino error:', err);
        res.status(500).json({ error: 'Error al listar cuadros' });
    }
});

// POST /api/cuadro/:routeNumber/editar — commit batch de la edición del cuadro.
// Body: { agregar:[{ov,tipo}], quitar:[{ov,tipo}], destino:'eliminar'|'nuevo'|{cuadro:N} }
// Lógica de edición de un cuadro (agregar / quitar / mover líneas). La usan la pantalla
// (POST /:routeNumber/editar) y el conector de Planificación (/api/planificacion), para
// que los dos caminos hagan exactamente lo mismo. Devuelve { status, body }.
// Nunca escribe a SAP: deja las órdenes en CuadroEdicionCola para el Sync.
async function editarCuadro(pool, rn, opciones, autor) {
    {
        const agregar = Array.isArray(opciones.agregar) ? opciones.agregar : [];
        const quitar = Array.isArray(opciones.quitar) ? opciones.quitar : [];
        const destino = opciones.destino; // 'eliminar' | 'nuevo' | {cuadro:N}
        autor = autor || 'Sistema';

        // Cuadro origen A
        const aRes = await pool.request().input('rn', sql.Int, rn)
            .query(`SELECT TOP 1 ID_RoutePlan, RouteName, AlmacenOrigen, FechaPlanificacion, FechaPlanDespacho,
                           Prioridad, Estado, ISNULL(EstadoDespacho,'Pendiente') AS EstadoDespacho
                    FROM dbo.OrderRoutePlan WHERE RouteNumber = @rn AND ID_Centro = 3 AND Pais = 'GT'`);
        const A = aRes.recordset[0];
        if (!A) return { status: 404, body: { error: 'Cuadro no encontrado en Escuintla' } };
        if (A.EstadoDespacho === 'Finalizado') return { status: 409, body: { error: 'El cuadro ya está despachado; no se puede editar.' } };

        const out = { quitados: [], agregados: [], errores: [], complemento: null };

        // ── Destino de los quitados ──
        let destinoRoutePlan = null, destinoRn = null, modoQuitar = 'eliminar', nombreComp = null;
        const esComplementoNuevo = destino === 'nuevo';
        if (quitar.length) {
            if (destino === 'nuevo') {
                modoQuitar = 'mover';
                const prov = await pool.request().query(`SELECT ISNULL(MIN(RouteNumber),0) - 1 AS Prov FROM dbo.OrderRoutePlan WHERE RouteNumber < 0 AND ISNULL(TipoRuta, 'Ruta') <> 'Retira'`);
                destinoRn = prov.recordset[0].Prov; // negativo provisional
                // Nombre del complemento = nombre de la ruta original + " - COMP"
                // (ej. "27 OCT SAC" -> "27 OCT SAC - COMP"). Tope 73 chars para no
                // pasar el U_NombreR de SAP (75). Fallback al número si no hay nombre.
                var baseName = (A.RouteName || ('Ruta ' + rn)).trim();
                // Si la ruta origen YA es un complemento ("... - COMP"), no duplicar el
                // sufijo: un complemento de complemento se sigue llamando "<ruta> - COMP".
                baseName = baseName.replace(/\s*-\s*COMP\s*$/i, '').trim();
                if (baseName.length > 66) baseName = baseName.substring(0, 66).trim();
                nombreComp = baseName + ' - COMP';
                const ins = await pool.request()
                    .input('rn', sql.Int, destinoRn)
                    .input('name', sql.NVarChar(200), nombreComp)
                    .input('alm', sql.NVarChar(50), A.AlmacenOrigen)
                    .input('fp', sql.DateTime, A.FechaPlanificacion)
                    .input('fpd', sql.Date, A.FechaPlanDespacho)
                    .input('prio', sql.Int, A.Prioridad)
                    .input('comp', sql.Int, rn)
                    .query(`INSERT INTO dbo.OrderRoutePlan
                               (RouteNumber, RouteName, AlmacenOrigen, FechaPlanificacion, FechaPlanDespacho,
                                Prioridad, Estado, EstadoDespacho, ID_Centro, Pais, EsComplemento, ComplementoDe, CreacionPendienteSync)
                            OUTPUT INSERTED.ID_RoutePlan
                            VALUES (@rn, @name, @alm, @fp, @fpd, @prio, 'Pendiente', 'Pendiente', 3, 'GT', 1, @comp, 1)`);
                destinoRoutePlan = ins.recordset[0].ID_RoutePlan;
                out.complemento = { routeNumber: destinoRn, provisional: true };
            } else if (destino && typeof destino === 'object' && destino.cuadro) {
                modoQuitar = 'mover';
                destinoRn = parseInt(destino.cuadro);
                const bRes = await pool.request().input('rn', sql.Int, destinoRn)
                    .query(`SELECT TOP 1 ID_RoutePlan FROM dbo.OrderRoutePlan WHERE RouteNumber=@rn AND ID_Centro=3 AND Pais='GT' AND ISNULL(EstadoDespacho,'')<>'Finalizado'`);
                if (!bRes.recordset[0]) return { status: 400, body: { error: 'Cuadro destino inválido o ya despachado' } };
                destinoRoutePlan = bRes.recordset[0].ID_RoutePlan;
            }

            for (const q of quitar) {
                const ov = String(q.ov).trim(), tipo = String(q.tipo || '').toUpperCase();
                const opmRes = await pool.request().input('idrp', sql.Int, A.ID_RoutePlan).input('ov', sql.NVarChar(50), ov).input('tipo', sql.NVarChar(10), tipo)
                    .query(`SELECT TOP 1 ID_OrderPicking FROM dbo.OrderPickingManagement
                            WHERE ID_RoutePlan=@idrp AND OV_Number COLLATE DATABASE_DEFAULT = @ov COLLATE DATABASE_DEFAULT AND DocType=@tipo AND NoDespachada=0`);
                if (!opmRes.recordset[0]) { out.errores.push(`${tipo} ${ov}: no está en el cuadro`); continue; }
                const idOP = opmRes.recordset[0].ID_OrderPicking;
                if (modoQuitar === 'mover') {
                    // mover (avance incluido): repuntar OPM + sus tareas al cuadro destino
                    await pool.request().input('id', sql.Int, idOP).input('drp', sql.Int, destinoRoutePlan).input('drn', sql.Int, destinoRn)
                        .query(`UPDATE dbo.OrderPickingManagement SET ID_RoutePlan=@drp, RouteNumber=@drn, PendienteSync=1, NoDespachada=0, RemocionPendienteSync=0 WHERE ID_OrderPicking=@id;
                                UPDATE dbo.OrderPickingTask SET RouteNumber=@drn WHERE ID_OrderPicking=@id;`);
                    await encolar(pool, { rn, ambito: 'LINEA', accion: 'REMOVE', ov, tipo, payload: { destino: esComplementoNuevo ? 'complemento' : 'mover', aCuadro: destinoRn }, autor });
                    // Complemento nuevo: nace completo con un solo CREATE (abajo), no ADD por doc.
                    // Mover a cuadro existente: sí ADD por doc en el destino.
                    if (!esComplementoNuevo) {
                        await encolar(pool, { rn: destinoRn, ambito: 'LINEA', accion: 'ADD', ov, tipo, payload: { origen: rn }, autor });
                    }
                } else {
                    // eliminar: ocultar del cuadro, baja pendiente de reflejar en SAP
                    await pool.request().input('id', sql.Int, idOP)
                        .query(`UPDATE dbo.OrderPickingManagement SET NoDespachada=1, RemocionPendienteSync=1, FechaNoDespachada=GETDATE() WHERE ID_OrderPicking=@id`);
                    await encolar(pool, { rn, ambito: 'LINEA', accion: 'REMOVE', ov, tipo, payload: { destino: 'eliminar' }, autor });
                }
                out.quitados.push(`${tipo} ${ov}`);
            }
            // Complemento nuevo con al menos un doc movido → una sola orden CREATE.
            // El robot crea el cuadro completo en SAP y remapea el RouteNumber provisional.
            if (esComplementoNuevo && out.quitados.length) {
                await encolar(pool, { rn: destinoRn, ambito: 'HEADER', accion: 'CREATE', payload: { nombre: nombreComp, almacen: A.AlmacenOrigen, origen: rn }, autor });
                // Conservar el peso: el complemento hereda el tonelaje de los docs movidos
                // (su PesoTotal ya viene pickeado), para que no quede en 0 TN en el plan.
                await pool.request().input('drp', sql.Int, destinoRoutePlan)
                    .query(`UPDATE dbo.OrderRoutePlan
                            SET PesoEstimado = ISNULL((SELECT SUM(ISNULL(opm.PesoTotal, 0))
                                                        FROM dbo.OrderPickingManagement opm
                                                        WHERE opm.ID_RoutePlan = @drp AND opm.NoDespachada = 0), 0)
                            WHERE ID_RoutePlan = @drp`);
            }
        }

        // ── Agregar ──
        for (const a of agregar) {
            const ov = String(a.ov).trim(), tipo = String(a.tipo || '').toUpperCase();
            if (!ov || !['OV', 'TR', 'RMA'].includes(tipo)) { out.errores.push(`${a.ov}: tipo inválido`); continue; }
            // ¿ya está (visible) en este cuadro?
            const yaAqui = await pool.request().input('idrp', sql.Int, A.ID_RoutePlan).input('ov', sql.NVarChar(50), ov).input('tipo', sql.NVarChar(10), tipo)
                .query(`SELECT TOP 1 ID_OrderPicking, NoDespachada FROM dbo.OrderPickingManagement
                        WHERE ID_RoutePlan=@idrp AND OV_Number COLLATE DATABASE_DEFAULT=@ov COLLATE DATABASE_DEFAULT AND DocType=@tipo`);
            if (yaAqui.recordset[0] && !yaAqui.recordset[0].NoDespachada) { out.errores.push(`${tipo} ${ov}: ya está en el cuadro`); continue; }
            // ¿existe en otro cuadro del app? → mover aquí (preserva avance)
            const enOtro = await pool.request().input('ov', sql.NVarChar(50), ov).input('tipo', sql.NVarChar(10), tipo).input('idrp', sql.Int, A.ID_RoutePlan)
                .query(`SELECT TOP 1 opm.ID_OrderPicking, orp.RouteNumber AS OrigenRn
                        FROM dbo.OrderPickingManagement opm INNER JOIN dbo.OrderRoutePlan orp ON orp.ID_RoutePlan = opm.ID_RoutePlan
                        WHERE opm.OV_Number COLLATE DATABASE_DEFAULT=@ov COLLATE DATABASE_DEFAULT AND opm.DocType=@tipo
                          AND opm.NoDespachada=0 AND orp.ID_Centro=3 AND orp.Pais='GT' AND opm.ID_RoutePlan<>@idrp
                          -- Cuadro despachado: no se mueve ni se toca (ni en el app ni en SAP); el doc
                          -- se materializa nuevo desde Lisa con su saldo pendiente (SP_AddDocToCuadroApp).
                          AND ISNULL(orp.EstadoDespacho,'Pendiente') <> 'Finalizado'`);
            try {
                // Estaba en ESTE cuadro pero se había quitado (NoDespachada=1) y no está en
                // otro cuadro → reactivarlo. Antes se llamaba a SP_AddDocToCuadroApp, que al
                // ver que el doc "ya existe" salía sin hacer nada y el app reportaba OK.
                if (yaAqui.recordset[0] && !enOtro.recordset[0]) {
                    const idOP = yaAqui.recordset[0].ID_OrderPicking;
                    await pool.request().input('id', sql.Int, idOP)
                        .query(`UPDATE dbo.OrderPickingManagement
                                SET NoDespachada=0, FechaNoDespachada=NULL, RemocionPendienteSync=0, PendienteSync=1
                                WHERE ID_OrderPicking=@id`);
                    await pool.request().input('idrp', sql.Int, A.ID_RoutePlan)
                        .query(`UPDATE dbo.OrderRoutePlan
                                SET PesoEstimado = ISNULL((SELECT SUM(ISNULL(opm.PesoTotal, 0))
                                                            FROM dbo.OrderPickingManagement opm
                                                            WHERE opm.ID_RoutePlan = @idrp AND opm.NoDespachada = 0), 0)
                                WHERE ID_RoutePlan = @idrp`);
                    // Si la baja aún no llegó a SAP, se descarta (SAP todavía tiene el doc) y no
                    // hace falta un ADD. Si ya llegó, se encola un ADD (uno solo, sin duplicar).
                    const desc = await pool.request().input('rn', sql.Int, rn).input('ov', sql.NVarChar(50), ov).input('tipo', sql.NVarChar(10), tipo)
                        .query(`UPDATE dbo.CuadroEdicionCola
                                SET Estado='descartado', Error='Cancelado: el documento se volvió a agregar al cuadro'
                                WHERE RouteNumber=@rn AND Ambito='LINEA' AND Accion='REMOVE' AND Estado IN ('pendiente','error')
                                  AND OV_Number COLLATE DATABASE_DEFAULT=@ov COLLATE DATABASE_DEFAULT AND DocType=@tipo`);
                    if (desc.rowsAffected[0] === 0) {
                        const yaEnCola = await pool.request().input('rn', sql.Int, rn).input('ov', sql.NVarChar(50), ov).input('tipo', sql.NVarChar(10), tipo)
                            .query(`SELECT TOP 1 1 AS x FROM dbo.CuadroEdicionCola
                                    WHERE RouteNumber=@rn AND Ambito='LINEA' AND Accion='ADD' AND Estado IN ('pendiente','error')
                                      AND OV_Number COLLATE DATABASE_DEFAULT=@ov COLLATE DATABASE_DEFAULT AND DocType=@tipo`);
                        if (!yaEnCola.recordset[0]) {
                            await encolar(pool, { rn, ambito: 'LINEA', accion: 'ADD', ov, tipo, payload: { origen: null, reactivado: true }, autor });
                        }
                    }
                    out.agregados.push(`${tipo} ${ov}`);
                    continue;
                }
                if (enOtro.recordset[0]) {
                    const idOP = enOtro.recordset[0].ID_OrderPicking, origenRn = enOtro.recordset[0].OrigenRn;
                    await pool.request().input('id', sql.Int, idOP).input('drp', sql.Int, A.ID_RoutePlan).input('drn', sql.Int, rn)
                        .query(`UPDATE dbo.OrderPickingManagement SET ID_RoutePlan=@drp, RouteNumber=@drn, PendienteSync=1, NoDespachada=0, RemocionPendienteSync=0 WHERE ID_OrderPicking=@id;
                                UPDATE dbo.OrderPickingTask SET RouteNumber=@drn WHERE ID_OrderPicking=@id;`);
                    await encolar(pool, { rn: origenRn, ambito: 'LINEA', accion: 'REMOVE', ov, tipo, payload: { destino: 'mover', aCuadro: rn }, autor });
                    await encolar(pool, { rn, ambito: 'LINEA', accion: 'ADD', ov, tipo, payload: { origen: origenRn }, autor });
                } else {
                    // materializar desde Lisa
                    await pool.request().input('idrp', sql.Int, A.ID_RoutePlan).input('ov', sql.NVarChar(50), ov).input('tipo', sql.NVarChar(10), tipo)
                        .query(`EXEC dbo.SP_AddDocToCuadroApp @ID_RoutePlan=@idrp, @OV=@ov, @DocType=@tipo, @EmitResult=0`);
                    // Candado: no reportar OK si el doc no quedó visible en el cuadro.
                    const chk = await pool.request().input('idrp', sql.Int, A.ID_RoutePlan).input('ov', sql.NVarChar(50), ov).input('tipo', sql.NVarChar(10), tipo)
                        .query(`SELECT TOP 1 1 AS x FROM dbo.OrderPickingManagement
                                WHERE ID_RoutePlan=@idrp AND NoDespachada=0
                                  AND OV_Number COLLATE DATABASE_DEFAULT=@ov COLLATE DATABASE_DEFAULT AND DocType=@tipo`);
                    if (!chk.recordset[0]) { out.errores.push(`${tipo} ${ov}: no se pudo agregar al cuadro`); continue; }
                    await encolar(pool, { rn, ambito: 'LINEA', accion: 'ADD', ov, tipo, payload: { origen: null }, autor });
                }
                out.agregados.push(`${tipo} ${ov}`);
            } catch (e) {
                out.errores.push(`${tipo} ${ov}: ${e.message.replace(/\s+/g, ' ').slice(0, 160)}`);
            }
        }

        return { status: 200, body: { ok: true, ...out } };
    }
}

router.post('/:routeNumber/editar', requireCrud, async (req, res) => {
    try {
        const rn = parseInt(req.params.routeNumber);
        if (!rn) return res.status(400).json({ error: 'RouteNumber requerido' });
        const autor = (req.session.user && (req.session.user.nombre || req.session.user.usuario)) || 'Sistema';
        const r = await editarCuadro(getPool(), rn, { agregar: req.body.agregar, quitar: req.body.quitar, destino: req.body.destino }, autor);
        res.status(r.status).json(r.body);
    } catch (err) {
        console.error('POST /cuadro/:rn/editar error:', err);
        res.status(500).json({ error: 'Error al guardar la edición del cuadro' });
    }
});

// ── Duplicar cuadro (despacho parcial en varios camiones) ──
// Crea un cuadro NUEVO con los mismos documentos, pesos y líneas del original,
// ya "Listo para Carga": el picking no se repite (la mercadería ya está pickeada,
// solo se reparte entre camiones). Usa el mismo camino que el complemento:
// RouteNumber provisional negativo + EsComplemento=1 / CreacionPendienteSync=1,
// así el robot SyncEdicionesCuadro lo crea en SAP (vw_ComplementoLineas) y
// SP_RemapComplemento le pone el DocNum real. El original NO se toca.
async function duplicarCuadro(pool, rn, autor) {
    autor = autor || 'Sistema';
    const aRes = await pool.request().input('rn', sql.Int, rn)
        .query(`SELECT TOP 1 ID_RoutePlan, RouteName, AlmacenOrigen, FechaPlanificacion, FechaPlanDespacho,
                       Prioridad, ISNULL(PesoEstimado, 0) AS PesoEstimado
                FROM dbo.OrderRoutePlan WHERE RouteNumber = @rn AND ID_Centro = 3 AND Pais = 'GT'`);
    const A = aRes.recordset[0];
    if (!A) return { status: 404, body: { error: 'Cuadro no encontrado en Escuintla' } };

    const docsRes = await pool.request().input('idrp', sql.Int, A.ID_RoutePlan)
        .query(`SELECT COUNT(*) AS n FROM dbo.OrderPickingManagement WHERE ID_RoutePlan = @idrp AND NoDespachada = 0`);
    if (!docsRes.recordset[0].n) return { status: 400, body: { error: 'El cuadro no tiene documentos para duplicar.' } };

    // Nombre: "<ruta> - 2", "- 3"… (sin arrastrar " - COMP" ni un sufijo numérico previo).
    // Tope 73 chars para el U_NombreR de SAP (75).
    let baseName = (A.RouteName || ('Ruta ' + rn)).trim()
        .replace(/\s*-\s*COMP\s*$/i, '').replace(/\s*-\s*\d{1,2}\s*$/, '').trim();
    if (baseName.length > 68) baseName = baseName.substring(0, 68).trim();
    const nomRes = await pool.request().input('pref', sql.NVarChar(200), baseName + ' - ')
        .query(`SELECT RouteName FROM dbo.OrderRoutePlan
                WHERE ID_Centro = 3 AND Pais = 'GT' AND LEFT(RouteName, LEN(@pref + 'x') - 1) = @pref`);
    let sufijo = 2;
    for (const r of nomRes.recordset) {
        const m = /-\s*(\d{1,2})\s*$/.exec(r.RouteName || '');
        if (m && parseInt(m[1]) >= sufijo) sufijo = parseInt(m[1]) + 1;
    }
    const nombre = baseName + ' - ' + sufijo;

    const tx = new sql.Transaction(pool);
    await tx.begin();
    let prov, nuevoRP, docs = 0, lineas = 0;
    try {
        const p = await new sql.Request(tx).query(`SELECT ISNULL(MIN(RouteNumber),0) - 1 AS Prov FROM dbo.OrderRoutePlan WITH (UPDLOCK, HOLDLOCK) WHERE RouteNumber < 0 AND ISNULL(TipoRuta, 'Ruta') <> 'Retira'`);
        prov = p.recordset[0].Prov;
        const ins = await new sql.Request(tx)
            .input('rn', sql.Int, prov)
            .input('name', sql.NVarChar(200), nombre)
            .input('alm', sql.NVarChar(50), A.AlmacenOrigen)
            .input('fp', sql.DateTime, A.FechaPlanificacion)
            .input('fpd', sql.Date, A.FechaPlanDespacho)
            .input('prio', sql.Int, A.Prioridad)
            .input('peso', sql.Decimal(18, 2), A.PesoEstimado)
            .input('orig', sql.Int, rn)
            .query(`INSERT INTO dbo.OrderRoutePlan
                       (RouteNumber, RouteName, AlmacenOrigen, FechaPlanificacion, FechaPlanDespacho, Prioridad, PesoEstimado,
                        Estado, FechaInicio, FechaFin, EstadoDespacho, ID_Centro, Pais, EsComplemento, ComplementoDe, CreacionPendienteSync)
                    OUTPUT INSERTED.ID_RoutePlan
                    VALUES (@rn, @name, @alm, @fp, @fpd, @prio, @peso,
                            'Finalizado', GETDATE(), GETDATE(), 'Listo para Carga', 3, 'GT', 1, @orig, 1)`);
        nuevoRP = ins.recordset[0].ID_RoutePlan;

        // Documentos: copia exacta (pesos, líneas, bultos, cliente), picking ya finalizado.
        // Sin operario/picker: el picking lo hizo el cuadro original y no debe contar dos veces.
        const op = await new sql.Request(tx).input('orig', sql.Int, A.ID_RoutePlan).input('nrp', sql.Int, nuevoRP).input('nrn', sql.Int, prov)
            .query(`INSERT INTO dbo.OrderPickingManagement
                       (ID_RoutePlan, RouteNumber, OV_Number, DocType, IDCustomerOrder, IdAccountableOrder,
                        TotalLineas, TotalUnidades, PesoTotal, Estado, FechaInicio, FechaFin, ID_Centro, Pais,
                        Bultos, NoDespachada, PendienteSync, RemocionPendienteSync, ClienteNombre, Telefono, ClienteTR)
                    SELECT @nrp, @nrn, OV_Number, DocType, IDCustomerOrder, IdAccountableOrder,
                           TotalLineas, TotalUnidades, PesoTotal, 'Finalizado', GETDATE(), GETDATE(), ID_Centro, Pais,
                           Bultos, 0, 1, 0, ClienteNombre, Telefono, ClienteTR
                    FROM dbo.OrderPickingManagement
                    WHERE ID_RoutePlan = @orig AND NoDespachada = 0`);
        docs = op.rowsAffected[0];

        const tk = await new sql.Request(tx).input('orig', sql.Int, A.ID_RoutePlan).input('nrp', sql.Int, nuevoRP).input('nrn', sql.Int, prov)
            .query(`INSERT INTO dbo.OrderPickingTask
                       (ID_OrderPicking, RouteNumber, OV_Number, DocType, IDCustomerOrder, IdAccountableOrder,
                        Line_ID, IdProduct, InternIdProduct, Descripcion, Cantidad, CantidadPendiente,
                        UnitWeight, Estado, FechaLiberacion, UltimaActualizacion, ID_Centro, Pais, Verificado)
                    SELECT n.ID_OrderPicking, @nrn, t.OV_Number, t.DocType, t.IDCustomerOrder, t.IdAccountableOrder,
                           t.Line_ID, t.IdProduct, t.InternIdProduct, t.Descripcion, t.Cantidad, 0,
                           t.UnitWeight, 'Finalizado', t.FechaLiberacion, GETDATE(), t.ID_Centro, t.Pais, 0
                    FROM dbo.OrderPickingTask t
                    INNER JOIN dbo.OrderPickingManagement o ON o.ID_OrderPicking = t.ID_OrderPicking
                    INNER JOIN dbo.OrderPickingManagement n
                            ON n.ID_RoutePlan = @nrp AND n.OV_Number = o.OV_Number AND n.DocType = o.DocType
                    WHERE o.ID_RoutePlan = @orig AND o.NoDespachada = 0`);
        lineas = tk.rowsAffected[0];

        await new sql.Request(tx)
            .input('rn', sql.Int, prov)
            .input('payload', sql.NVarChar(sql.MAX), JSON.stringify({ nombre, almacen: A.AlmacenOrigen, origen: rn, duplicado: true }))
            .input('autor', sql.NVarChar(100), autor)
            .query(`INSERT INTO dbo.CuadroEdicionCola (RouteNumber, Ambito, Accion, OV_Number, DocType, Payload, Usuario)
                    VALUES (@rn, 'HEADER', 'CREATE', NULL, NULL, @payload, @autor)`);

        await tx.commit();
    } catch (e) {
        try { await tx.rollback(); } catch (_) { /* ya revertida */ }
        throw e;
    }
    return { status: 200, body: { ok: true, duplicado: { routeNumber: prov, idRoutePlan: nuevoRP, nombre, provisional: true, documentos: docs, lineas } } };
}

// POST /api/cuadro/:rn/duplicar — crea un segundo cuadro idéntico, listo para despachar.
router.post('/:routeNumber/duplicar', requireCrud, async (req, res) => {
    try {
        const rn = parseInt(req.params.routeNumber);
        if (!rn) return res.status(400).json({ error: 'RouteNumber requerido' });
        const autor = (req.session.user && (req.session.user.nombre || req.session.user.usuario)) || 'Sistema';
        const r = await duplicarCuadro(getPool(), rn, autor);
        res.status(r.status).json(r.body);
    } catch (err) {
        console.error('POST /cuadro/:rn/duplicar error:', err);
        res.status(500).json({ error: 'Error al duplicar el cuadro' });
    }
});

// ── Interfaz para el robot UiPath (Fase 3: sync a SAP) ───
// El robot se autentica con un token compartido (ROBOT_API_TOKEN en .env), no con
// sesión de usuario. Lee pendientes, aplica en SAP y marca el resultado.
function requireRobot(req, res, next) {
    const tok = process.env.ROBOT_API_TOKEN;
    if (!tok) return res.status(503).json({ error: 'ROBOT_API_TOKEN no configurado en el servidor' });
    const auth = req.headers['authorization'] || '';
    const sent = auth.replace(/^Bearer\s+/i, '') || req.headers['x-robot-token'] || '';
    if (sent !== tok) return res.status(401).json({ error: 'Token de robot inválido' });
    next();
}

// GET /api/cuadro/edicion/pendientes[?accion=PLACA] — ediciones por aplicar en SAP.
router.get('/edicion/pendientes', requireRobot, async (req, res) => {
    try {
        const accion = req.query.accion ? String(req.query.accion).toUpperCase() : null;
        const r = await getPool().request()
            .input('accion', sql.NVarChar(10), accion)
            .query(`SELECT TOP 200 * FROM dbo.vw_CuadroEdicionPendiente
                    WHERE (@accion IS NULL OR Accion = @accion)
                    ORDER BY ID_Edicion`);
        res.json(r.recordset);
    } catch (err) {
        console.error('GET /cuadro/edicion/pendientes error:', err);
        res.status(500).json({ error: 'Error al leer pendientes' });
    }
});

// POST /api/cuadro/edicion/:id/estado — el robot marca el resultado de aplicar en SAP.
// body: { estado: 'confirmado'|'error'|'enviado', error?: '...' }
router.post('/edicion/:id/estado', requireRobot, async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const estado = String(req.body.estado || '').toLowerCase();
        if (!id || !['confirmado', 'error', 'enviado'].includes(estado)) return res.status(400).json({ error: 'id/estado inválido' });
        const err = req.body.error != null ? String(req.body.error).slice(0, 1000) : null;
        const upd = await getPool().request()
            .input('id', sql.Int, id)
            .input('estado', sql.NVarChar(12), estado)
            .input('err', sql.NVarChar(1000), err)
            .query(`UPDATE dbo.CuadroEdicionCola
                    SET Estado = @estado,
                        Error = @err,
                        Intentos = Intentos + CASE WHEN @estado = 'error' THEN 1 ELSE 0 END,
                        FechaSync = CASE WHEN @estado = 'confirmado' THEN GETDATE() ELSE FechaSync END
                    WHERE ID_Edicion = @id AND Estado NOT IN ('cerrado')`);
        if (upd.rowsAffected[0] === 0) return res.status(404).json({ error: 'Edición no encontrada o ya cerrada' });
        res.json({ ok: true, estado });
    } catch (err) {
        console.error('POST /cuadro/edicion/:id/estado error:', err);
        res.status(500).json({ error: 'Error al actualizar estado' });
    }
});

// Puede imprimir (cuadro + pases): cualquiera con acceso a despacho del HUB.
function requirePrint(req, res, next) {
    const u = req.session && req.session.user;
    if (!u) return res.status(401).json({ error: 'No autenticado' });
    if (u.rol === 'Admin' || (u.permisos && (u.permisos.includes('despacho') || u.permisos.includes('priorizacion') || u.permisos.includes('reportes_operativo') || u.permisos.includes('reportes')))) return next();
    return res.status(403).json({ error: 'Sin permiso' });
}

// GET /api/cuadro/:routeNumber/roll — datos para imprimir "Cuadro + Pases" en un PDF:
//   - cuadro: armado desde el APP (encabezado + placa app-first + documentos actuales)
//   - pases: una entrega = un pase. OV → ODLN (parciales reales). TR → REQDEL por fecha.
router.get('/:routeNumber/roll', requirePrint, async (req, res) => {
    try {
        const rn = parseInt(req.params.routeNumber);
        if (!rn) return res.status(400).json({ error: 'RouteNumber requerido' });
        const pool = getPool();
        const db = getSapDb('GT');
        const lisa = getLisaDb('GT');

        // ── Encabezado: app (placa/capacidad/transportista) + SAP (planificador/chofer/tel) ──
        const appH = await pool.request().input('rn', sql.Int, rn)
            .query(`SELECT TOP 1 RouteNumber, RouteName, AlmacenOrigen, PlacaApp, CapacidadApp, IDCamionApp,
                           TransportistaApp, PlacaPendienteSync, ID_RoutePlan, EsComplemento
                    FROM dbo.OrderRoutePlan WHERE RouteNumber=@rn AND ID_Centro=3 AND Pais='GT'`);
        const A = appH.recordset[0];
        if (!A) return res.status(404).json({ error: 'Cuadro no encontrado en Escuintla' });

        let sapH = {};
        try {
            const r = await pool.request().input('rn', sql.Int, rn).query(`
                SELECT TOP 1 T0.U_NombreR, T0.U_ID_Camion, T0.U_Placa, T0.U_Chofer, T0.U_Capacidad,
                       T0.U_Fecha_Entrega, T0.U_TelPiloto, T0.U_Almacen_origen,
                       PLN.Name AS Planificador, ISNULL(PRV.CardName,'') AS Transportista
                FROM [server-sql].[${db}].dbo.[@CUADRO_RUTA_E] T0 WITH (NOLOCK)
                LEFT JOIN [server-sql].[${db}].dbo.[@PLANIFICADORES] PLN WITH (NOLOCK) ON T0.U_Planificador = PLN.Code COLLATE DATABASE_DEFAULT
                LEFT JOIN [server-sql].[${db}].dbo.OCRD PRV WITH (NOLOCK) ON T0.U_CardCode = PRV.CardCode
                WHERE T0.DocNum=@rn`);
            sapH = r.recordset[0] || {};
        } catch (e) { console.error('roll: SAP header no disponible:', e.message); }

        const placaApp = A.PlacaPendienteSync && A.PlacaApp && String(A.PlacaApp).trim() !== '';
        const placa = placaApp ? String(A.PlacaApp).trim() : String(sapH.U_Placa || '').trim();

        // ── Documentos del cuadro (desde el app) ──
        const docsRes = await pool.request().input('idrp', sql.Int, A.ID_RoutePlan)
            .query(`SELECT OV_Number, DocType, ISNULL(PesoTotal,0) AS Peso, ISNULL(Bultos,1) AS Bultos
                    FROM dbo.OrderPickingManagement WHERE ID_RoutePlan=@idrp AND NoDespachada=0
                    ORDER BY DocType, OV_Number`);
        const docs = docsRes.recordset;
        const ovInts = [...new Set(docs.filter(d => d.DocType === 'OV').map(d => parseInt(d.OV_Number)).filter(n => !isNaN(n)))];
        const trInts = [...new Set(docs.filter(d => ['TR', 'RESURTIDO'].includes(d.DocType)).map(d => parseInt(d.OV_Number)).filter(n => !isNaN(n)))];

        // Enriquecer clientes/dirección/asesor desde SAP (OV y TR)
        const cliMap = {};
        if (ovInts.length) {
            try {
                const r = await pool.request().query(`
                    SELECT o.DocNum, c.CardCode, c.CardName, ISNULL(o.Address2, c.Address) AS Direccion, s.SlpName AS Asesor,
                           o.DocDueDate AS FechaEntrega, o.U_Celular AS Telefono, o.Comments AS Observaciones,
                           pag.PymntGroup AS TipoPago, ship.TrnspName AS TipoSalida, ISNULL(suc.U_BranchName,'') AS Sucursal
                    FROM [server-sql].[${db}].dbo.ORDR o WITH (NOLOCK)
                    LEFT JOIN [server-sql].[${db}].dbo.OCRD c WITH (NOLOCK) ON c.CardCode=o.CardCode
                    LEFT JOIN [server-sql].[${db}].dbo.OSLP s WITH (NOLOCK) ON s.SlpCode=o.SlpCode
                    LEFT JOIN [server-sql].[${db}].dbo.OCTG pag WITH (NOLOCK) ON pag.GroupNum=o.GroupNum
                    LEFT JOIN [server-sql].[${db}].dbo.OSHP ship WITH (NOLOCK) ON ship.TrnspCode=o.TrnspCode
                    LEFT JOIN [server-sql].[${db}].dbo.[@sucursal_ccosto] suc WITH (NOLOCK) ON suc.Name=o.U_sucursal
                    WHERE o.DocNum IN (${ovInts.join(',')})`);
                r.recordset.forEach(x => { cliMap['OV' + x.DocNum] = x; });
            } catch (e) { console.error('roll: enriquecer OV:', e.message); }
        }
        if (trInts.length) {
            try {
                const r = await pool.request().query(`
                    SELECT q.DocNum, c.CardName, w.WhsName AS Destino, q.DocDueDate AS FechaEntrega,
                           q.Comments AS Observaciones, s.SlpName AS Solicitante
                    FROM [server-sql].[${db}].dbo.OWTQ q WITH (NOLOCK)
                    LEFT JOIN [server-sql].[${db}].dbo.OCRD c WITH (NOLOCK) ON c.CardCode=q.CardCode
                    LEFT JOIN [server-sql].[${db}].dbo.OWHS w WITH (NOLOCK) ON w.WhsCode=q.ToWhsCode
                    LEFT JOIN [server-sql].[${db}].dbo.OSLP s WITH (NOLOCK) ON s.SlpCode=q.SlpCode
                    WHERE q.DocNum IN (${trInts.join(',')})`);
                r.recordset.forEach(x => { cliMap['TR' + x.DocNum] = x; });
            } catch (e) { console.error('roll: enriquecer TR:', e.message); }
        }

        let pesoTotal = 0;
        const lineas = docs.map(d => {
            const k = (d.DocType === 'OV' ? 'OV' : 'TR') + parseInt(d.OV_Number);
            const c = cliMap[k] || {};
            pesoTotal += Number(d.Peso) || 0;
            return {
                TipoDocumento: d.DocType,
                NumeroOV: d.OV_Number,
                ClienteCodigo: c.CardCode || '',
                ClienteNombre: c.CardName || (d.DocType === 'OV' ? '' : (c.Destino || '')),
                Direccion: (c.Direccion || c.Destino || '').replace(/\r/g, ' '),
                Asesor: c.Asesor || '',
                FechaEntrega: c.FechaEntrega || null,
                Peso: Number(d.Peso) || 0,
                Bultos: d.Bultos || 1
            };
        });

        const cuadro = {
            header: {
                DocNum: rn,
                NombreRuta: A.RouteName || sapH.U_NombreR || '',
                Placa: placa, PlacaPendiente: !!placaApp,
                Transporte: A.IDCamionApp || sapH.U_ID_Camion || '',
                Chofer: sapH.U_Chofer || '',
                Capacidad: (A.CapacidadApp != null ? A.CapacidadApp : sapH.U_Capacidad) || '',
                Transportista: A.TransportistaApp || sapH.Transportista || '',
                Planificador: sapH.Planificador || '',
                TelPiloto: sapH.U_TelPiloto || '',
                Almacen: A.AlmacenOrigen || sapH.U_Almacen_origen || '',
                FechaEntrega: sapH.U_Fecha_Entrega || null,
                PesoTotal: pesoTotal,
                EsComplemento: !!A.EsComplemento
            },
            lineas
        };

        // ── Pases: OV → ODLN (una entrega = un pase, parciales reales) ──
        const pases = [];
        const ovDeliv = {}; // OV -> [ {entrega, fecha, cliente, direccion, lineas:[]} ]
        if (ovInts.length) {
            try {
                const heads = await pool.request().query(`
                    SELECT dln.DocEntry, dln.DocNum AS Entrega, dln.DocDate, l.BaseRef AS OV,
                           dln.CardName, ISNULL(dln.Address2, dln.Address) AS Direccion, dln.Comments
                    FROM [server-sql].[${db}].dbo.DLN1 l WITH (NOLOCK)
                    JOIN [server-sql].[${db}].dbo.ODLN dln WITH (NOLOCK) ON dln.DocEntry = l.DocEntry
                    WHERE l.BaseType=17 AND l.BaseRef IN ('${ovInts.join("','")}')
                    GROUP BY dln.DocEntry, dln.DocNum, dln.DocDate, l.BaseRef, dln.CardName, dln.Address2, dln.Address, dln.Comments`);
                const linesR = await pool.request().query(`
                    SELECT l.DocEntry, l.BaseRef AS OV, l.ItemCode AS Codigo, MAX(l.Dscription) AS Nombre, SUM(l.Quantity) AS Cant
                    FROM [server-sql].[${db}].dbo.DLN1 l WITH (NOLOCK)
                    WHERE l.BaseType=17 AND l.BaseRef IN ('${ovInts.join("','")}')
                    GROUP BY l.DocEntry, l.BaseRef, l.ItemCode`);
                const linesByKey = {};
                linesR.recordset.forEach(r => {
                    const key = r.DocEntry + '|' + r.OV;
                    (linesByKey[key] = linesByKey[key] || []).push({ codigo: r.Codigo, nombre: r.Nombre, cantidad: Number(r.Cant) });
                });
                heads.recordset.forEach(h => {
                    const key = h.DocEntry + '|' + h.OV;
                    (ovDeliv[h.OV] = ovDeliv[h.OV] || []).push({
                        entrega: String(h.Entrega), fecha: h.DocDate, cliente: h.CardName,
                        direccion: (h.Direccion || '').replace(/\r/g, ' '), comentarios: h.Comments || '',
                        lineas: linesByKey[key] || []
                    });
                });
            } catch (e) { console.error('roll: pases OV (ODLN):', e.message); }
        }

        // ── Pases: TR → REQDEL agrupado por fecha ──
        const trDeliv = {};
        if (trInts.length) {
            try {
                const r = await pool.request().query(`
                    SELECT itl.DocNumSAP AS TR, CONVERT(date, itl.DateTimeTransaction) AS Fecha,
                           itl.InternIDProduct AS Codigo, MAX(p.ProductName) AS Nombre, SUM(itl.OldQty - itl.NewQty) AS Cant
                    FROM [server-sql].[${lisa}].dbo.InventoryTransactionLog itl WITH (NOLOCK)
                    LEFT JOIN [server-sql].[${lisa}].dbo.Product p WITH (NOLOCK) ON p.IDProduct = itl.IDProduct
                    WHERE itl.TransactionType='REQDEL' AND itl.OldQty > itl.NewQty AND itl.DocNumSAP IN (${trInts.join(',')})
                    GROUP BY itl.DocNumSAP, CONVERT(date, itl.DateTimeTransaction), itl.InternIDProduct
                    ORDER BY itl.DocNumSAP, Fecha`);
                r.recordset.forEach(x => {
                    const tr = String(x.TR), fkey = (x.Fecha instanceof Date ? x.Fecha.toISOString().slice(0, 10) : String(x.Fecha).slice(0, 10));
                    trDeliv[tr] = trDeliv[tr] || {};
                    (trDeliv[tr][fkey] = trDeliv[tr][fkey] || { fecha: x.Fecha, lineas: [] }).lineas.push({ codigo: x.Codigo, nombre: x.Nombre, cantidad: Number(x.Cant) });
                });
            } catch (e) { console.error('roll: pases TR (REQDEL):', e.message); }
        }

        // Ensamblar pases en el orden de los documentos del cuadro
        docs.forEach(d => {
            const num = String(parseInt(d.OV_Number));
            if (d.DocType === 'OV') {
                (ovDeliv[num] || []).sort((a, b) => new Date(a.fecha) - new Date(b.fecha)).forEach(dv => {
                    const c = cliMap['OV' + num] || {};
                    pases.push({ tipo: 'OV', doc: d.OV_Number, entrega: dv.entrega, fecha: dv.fecha,
                        cliente: dv.cliente || c.CardName || '', codigoCliente: c.CardCode || '',
                        direccion: dv.direccion || (c.Direccion || ''), asesor: c.Asesor || '',
                        telefono: c.Telefono || '', tipoPago: c.TipoPago || '', tipoSalida: c.TipoSalida || '',
                        sucursal: c.Sucursal || '', observaciones: c.Observaciones || '',
                        fechaComprometida: c.FechaEntrega || null, centro: A.AlmacenOrigen || '',
                        lineas: dv.lineas });
                });
            } else if (['TR', 'RESURTIDO'].includes(d.DocType)) {
                const byDate = trDeliv[num] || {};
                Object.keys(byDate).sort().forEach(fkey => {
                    const dv = byDate[fkey]; const c = cliMap['TR' + num] || {};
                    pases.push({ tipo: 'TR', doc: d.OV_Number, entrega: fkey, fecha: dv.fecha,
                        cliente: c.CardName || '', destino: c.Destino || '', direccion: c.Destino || '',
                        observaciones: c.Observaciones || '', solicitante: c.Solicitante || '',
                        tipoSalida: 'TRASLADO', fechaComprometida: c.FechaEntrega || null,
                        centro: A.AlmacenOrigen || '', lineas: dv.lineas });
                });
            }
        });

        res.json({ pais: 'GT', cuadro, pases, sinPase: lineas.filter(l => {
            const num = String(parseInt(l.NumeroOV));
            return l.TipoDocumento === 'OV' ? !(ovDeliv[num] && ovDeliv[num].length) : !(trDeliv[num] && Object.keys(trDeliv[num]).length);
        }).map(l => `${l.TipoDocumento} ${l.NumeroOV}`) });
    } catch (err) {
        console.error('GET /cuadro/:rn/roll error:', err);
        res.status(500).json({ error: 'Error al armar el cuadro + pases' });
    }
});

module.exports = router;
// Reusado por /api/planificacion (conector MCP)
module.exports.editarCuadro = editarCuadro;
