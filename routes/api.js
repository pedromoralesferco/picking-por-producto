const express = require('express');
const { getPool, sql } = require('../db');
const { getSapDb, getLisaDb, esOrderMode } = require('../config/paises');
const { TODOS_LOS_PAISES, limpiarPaises, adminVePais } = require('../config/roles');
const router = express.Router();

/*
── SQL para crear tabla Carril y modificar RoutePlan ──
CREATE TABLE Carril (
    ID_Carril INT IDENTITY(1,1) PRIMARY KEY,
    Nombre NVARCHAR(50) NOT NULL,
    ID_Centro INT NOT NULL REFERENCES CentroDistribucion(ID_Centro),
    Activo BIT NOT NULL DEFAULT 1
);

ALTER TABLE RoutePlan ADD
    ID_Carril INT NULL,
    EstadoDespacho NVARCHAR(20) NULL DEFAULT 'Pendiente',
    FechaDespachoFin DATETIME NULL;

── SQL para crear tabla UsuarioCentro ──
CREATE TABLE UsuarioCentro (
    ID_Usuario INT NOT NULL REFERENCES Usuario(ID_Usuario),
    ID_Centro INT NOT NULL REFERENCES CentroDistribucion(ID_Centro),
    PRIMARY KEY (ID_Usuario, ID_Centro)
);
*/

// Helper: get user's active centro(s) from session
// If a centro is selected, return only that one; otherwise return all assigned
function getUserCentros(req) {
    if (!req.session || !req.session.user) return null;
    const user = req.session.user;
    if (user.selectedCentro) return [user.selectedCentro];
    return user.centros;
}

// ── Carriles ──

router.get('/carriles', async (req, res) => {
    try {
        const pool = getPool();
        const centro = req.query.centro;
        const centros = getUserCentros(req);
        let query = `SELECT ID_Carril, Nombre, ID_Centro FROM Carril WHERE Activo = 1`;
        const request = pool.request();
        if (centro) {
            query += ` AND ID_Centro = @centro`;
            request.input('centro', sql.Int, centro);
        }
        if (centros && centros.length > 0) {
            query += ` AND ID_Centro IN (${centros.map((_, i) => `@uc${i}`).join(',')})`;
            centros.forEach((c, i) => request.input(`uc${i}`, sql.Int, c));
        }
        query += ` ORDER BY Nombre`;
        const result = await request.query(query);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/carriles error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

// ── Rutas (agregadas desde RoutePickingManagement) ──

router.get('/rutas', async (req, res) => {
    try {
        const pool = getPool();
        const centros = getUserCentros(req);
        let centroFilter = '';
        const request = pool.request();
        if (centros && centros.length > 0) {
            const params = centros.map((_, i) => `@uc${i}`).join(',');
            centros.forEach((c, i) => request.input(`uc${i}`, sql.Int, c));
            centroFilter = ` AND (c.ID_Centro IN (${params}) OR rp.ID_Carril IS NULL)`;
        }
        const result = await request.query(`
            SELECT
                rp.RouteNumber,
                rp.RouteName,
                rp.FechaPlanificacion,
                rp.AlmacenOrigen,
                rp.Estado,
                rp.FechaInicio,
                rp.FechaFin,
                rp.ID_Carril,
                rp.EstadoDespacho,
                c.Nombre AS CarrilNombre,
                ISNULL(rpm.TotalProductos, 0) AS TotalProductos,
                ISNULL(rpm.TotalArticulos, 0) AS TotalArticulos,
                ISNULL(rpm.PesoTotal, 0) AS PesoTotal,
                ISNULL(rpm.ProductosFinalizados, 0) AS ProductosFinalizados
            FROM RoutePlan rp
            LEFT JOIN Carril c ON c.ID_Carril = rp.ID_Carril
            LEFT JOIN (
                SELECT RouteNumber,
                       COUNT(*) AS TotalProductos,
                       SUM(ISNULL(TotalArticulo, 0)) AS TotalArticulos,
                       SUM(ISNULL(PesoTotal, 0)) AS PesoTotal,
                       SUM(CASE WHEN Estado = 'Finalizado' THEN 1 ELSE 0 END) AS ProductosFinalizados
                FROM RoutePickingManagement
                GROUP BY RouteNumber
            ) rpm ON rpm.RouteNumber = rp.RouteNumber
            WHERE (rp.Estado IN ('Pendiente', 'Iniciado')
               OR (rp.Estado = 'Finalizado' AND rp.FechaFin > DATEADD(MINUTE, -30, GETDATE())))
               ${centroFilter}
            ORDER BY
                CASE rp.Estado
                    WHEN 'Iniciado' THEN 0
                    WHEN 'Pendiente' THEN 1
                    WHEN 'Finalizado' THEN 2
                END,
                ISNULL(rp.Prioridad, 999999),
                rp.FechaPlanificacion DESC
        `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/rutas error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

router.get('/rutas/:routeNumber/productos', async (req, res) => {
    try {
        const pool = getPool();
        const result = await pool.request()
            .input('routeNumber', sql.Int, req.params.routeNumber)
            .query(`
                SELECT rpm.RouteNumber, rpm.RouteName, rpm.Product, rpm.ProductName,
                       rpm.TotalArticulo, rpm.PesoTotal, rpm.Estado,
                       rpm.ID_Operario, rpm.FechaAsignacion, rpm.FechaInicio, rpm.FechaFin,
                       o.Nombre AS PickerNombre
                FROM RoutePickingManagement rpm
                LEFT JOIN Operario o ON o.ID_Operario = rpm.ID_Operario
                WHERE rpm.RouteNumber = @routeNumber
                ORDER BY
                    CASE rpm.Estado
                        WHEN 'En Proceso' THEN 0
                        WHEN 'Asignado' THEN 1
                        WHEN 'Pendiente' THEN 2
                        WHEN 'Finalizado' THEN 3
                    END,
                    rpm.Product
            `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/rutas/:routeNumber/productos error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

router.get('/rutas/:routeNumber/resumen', async (req, res) => {
    try {
        const pool = getPool();
        const result = await pool.request()
            .input('routeNumber', sql.Int, req.params.routeNumber)
            .query(`
                SELECT
                    COUNT(*) AS TotalProductos,
                    SUM(CASE WHEN Estado = 'Finalizado' THEN 1 ELSE 0 END) AS ProductosFinalizados,
                    SUM(CASE WHEN Estado IN ('Asignado','En Proceso') THEN 1 ELSE 0 END) AS ProductosAsignados,
                    SUM(CASE WHEN Estado = 'Pendiente' THEN 1 ELSE 0 END) AS ProductosPendientes,
                    SUM(ISNULL(TotalArticulo, 0)) AS TotalArticulos,
                    SUM(ISNULL(PesoTotal, 0)) AS PesoTotal
                FROM RoutePickingManagement
                WHERE RouteNumber = @routeNumber
            `);
        const resumen = result.recordset[0] || {};

        // Avance de picking: artículos/kg ya pickeados (desde las tareas).
        try {
            const av = await pool.request()
                .input('routeNumber', sql.Int, req.params.routeNumber)
                .query(`
                    ;WITH prod AS (
                        SELECT OV_Number, InternIdProduct,
                               MAX(ISNULL(Cantidad, 0)) AS Cant,
                               MAX(ISNULL(CantidadPendiente, 0)) AS Pend,
                               MAX(ISNULL(UnitWeight, 0)) AS UW
                        FROM RoutePickingTask
                        WHERE Route_Number = @routeNumber
                        GROUP BY OV_Number, InternIdProduct
                    )
                    SELECT
                        SUM(CASE WHEN Pend = 0 THEN 1 ELSE 0 END) AS ProductosPickeados,
                        SUM(Cant - Pend) AS ArticulosPickeados,
                        SUM((Cant - Pend) * UW) AS PesoPickeado
                    FROM prod
                `);
            const a = av.recordset[0] || {};
            resumen.ArticulosPickeados = a.ArticulosPickeados || 0;
            resumen.PesoPickeado = a.PesoPickeado || 0;
        } catch (e) { console.error('avance resumen (producto):', e.message); }

        res.json(resumen);
    } catch (err) {
        console.error('GET /api/rutas/:routeNumber/resumen error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

// ── Iniciar ruta ──

router.post('/rutas/:routeNumber/iniciar', async (req, res) => {
    try {
        const pool = getPool();
        const { idCarril } = req.body || {};
        const request = pool.request()
            .input('routeNumber', sql.Int, parseInt(req.params.routeNumber));

        let setClause = `Estado = 'Iniciado', FechaInicio = GETDATE()`;
        if (idCarril) {
            request.input('idCarril', sql.Int, parseInt(idCarril));
            setClause += `, ID_Carril = @idCarril, EstadoDespacho = 'Pendiente'`;
        }

        await request.query(`
            UPDATE RoutePlan
            SET ${setClause}
            WHERE RouteNumber = @routeNumber AND Estado = 'Pendiente'
        `);
        res.json({ ok: true });
    } catch (err) {
        console.error('POST /api/rutas/:routeNumber/iniciar error:', err);
        res.status(500).json({ error: 'Error al iniciar ruta' });
    }
});

// ── Tareas de un producto en una ruta ──

router.get('/rutas/:routeNumber/productos/:product/tareas', async (req, res) => {
    try {
        const pool = getPool();
        const result = await pool.request()
            .input('routeNumber', sql.NVarChar, req.params.routeNumber)
            .input('product', sql.NVarChar, req.params.product)
            .query(`
                SELECT MIN(ID_Task) AS ID_Task, Route_Number, OV_Number, DocType,
                       MAX(IDCustomerORder) AS IDCustomerORder,
                       MAX(IdAccountableOrder) AS IdAccountableOrder,
                       MAX(Line_ID) AS Line_ID,
                       MAX(IdProduct) AS IdProduct,
                       @product AS InternIdProduct,
                       MAX(Descripcion) AS Descripcion,
                       MAX(Cantidad) AS Cantidad,
                       MAX(CantidadPendiente) AS CantidadPendiente,
                       MAX(UnitWeight) AS UnitWeight,
                       CASE WHEN MAX(CantidadPendiente) = 0 THEN 'Finalizado' ELSE MAX(Estado) END AS Estado,
                       MAX(ID_Operario) AS ID_Operario,
                       MAX(FechaLiberacion) AS FechaLiberacion,
                       MAX(UltimaActualizacion) AS UltimaActualizacion
                FROM RoutePickingTask
                WHERE Route_Number = @routeNumber AND InternIdProduct = @product
                GROUP BY Route_Number, OV_Number, DocType
                ORDER BY
                    CASE WHEN MAX(CantidadPendiente) = 0 THEN 1 ELSE 0 END,
                    OV_Number
            `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET tareas error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

// ── Asignar operario a un producto ──

router.post('/productos/asignar', async (req, res) => {
    try {
        const { routeNumber, product, operarioId, pickerId } = req.body;
        const idOperario = operarioId || pickerId; // backward compat
        const pool = getPool();
        await pool.request()
            .input('routeNumber', sql.Int, routeNumber)
            .input('product', sql.NVarChar, product)
            .input('operarioId', sql.Int, idOperario)
            .query(`
                UPDATE RoutePickingManagement
                SET ID_Operario = @operarioId
                WHERE RouteNumber = @routeNumber AND Product = @product
            `);
        res.json({ ok: true });
    } catch (err) {
        console.error('POST /api/productos/asignar error:', err);
        res.status(500).json({ error: 'Error al asignar operario' });
    }
});

// ── Cerrar un producto (forzar finalización) ──

router.post('/productos/cerrar', async (req, res) => {
    try {
        const { routeNumber, product } = req.body;
        const pool = getPool();

        await pool.request()
            .input('routeNumber', sql.NVarChar, routeNumber)
            .input('product', sql.NVarChar, product)
            .query(`
                UPDATE RoutePickingTask
                SET CantidadPendiente = 0, UltimaActualizacion = GETDATE()
                WHERE Route_Number = @routeNumber AND InternIdProduct = @product
                  AND Estado <> 'Finalizado'
            `);

        await pool.request()
            .input('routeNumber', sql.Int, routeNumber)
            .input('product', sql.NVarChar, product)
            .query(`
                UPDATE RoutePickingManagement
                SET Estado = 'Finalizado', FechaFin = GETDATE()
                WHERE RouteNumber = @routeNumber AND Product = @product
                  AND Estado <> 'Finalizado'
            `);

        res.json({ ok: true });
    } catch (err) {
        console.error('POST /api/productos/cerrar error:', err);
        res.status(500).json({ error: 'Error al cerrar producto' });
    }
});

// ── Finalizar ruta completa ──

router.post('/rutas/:routeNumber/finalizar', async (req, res) => {
    try {
        const pool = getPool();
        const rn = req.params.routeNumber;

        await pool.request()
            .input('routeNumber', sql.NVarChar, rn)
            .query(`
                UPDATE RoutePickingTask
                SET CantidadPendiente = 0, UltimaActualizacion = GETDATE()
                WHERE Route_Number = @routeNumber AND Estado <> 'Finalizado'
            `);

        await pool.request()
            .input('routeNumber', sql.Int, rn)
            .query(`
                UPDATE RoutePickingManagement
                SET Estado = 'Finalizado', FechaFin = GETDATE()
                WHERE RouteNumber = @routeNumber AND Estado <> 'Finalizado'
            `);

        await pool.request()
            .input('routeNumber', sql.Int, rn)
            .query(`
                UPDATE RoutePlan
                SET Estado = 'Finalizado'
                WHERE RouteNumber = @routeNumber AND Estado <> 'Finalizado'
            `);

        res.json({ ok: true });
    } catch (err) {
        console.error('POST /api/rutas/:routeNumber/finalizar error:', err);
        res.status(500).json({ error: 'Error al finalizar ruta' });
    }
});

// ── Limpiar tareas huérfanas de rutas finalizadas ──

router.post('/admin/limpiar-rutas-finalizadas', async (req, res) => {
    try {
        const pool = getPool();

        // Cerrar tareas de rutas ya finalizadas
        const taskResult = await pool.request().query(`
            UPDATE rt
            SET rt.CantidadPendiente = 0, rt.UltimaActualizacion = GETDATE()
            FROM RoutePickingTask rt
            INNER JOIN RoutePlan rp ON rp.RouteNumber = rt.Route_Number
            WHERE rp.Estado = 'Finalizado' AND rt.Estado <> 'Finalizado'
        `);

        // Cerrar productos de rutas ya finalizadas
        const mgmtResult = await pool.request().query(`
            UPDATE rpm
            SET rpm.Estado = 'Finalizado', rpm.FechaFin = GETDATE()
            FROM RoutePickingManagement rpm
            INNER JOIN RoutePlan rp ON rp.RouteNumber = rpm.RouteNumber
            WHERE rp.Estado = 'Finalizado' AND rpm.Estado <> 'Finalizado'
        `);

        res.json({
            ok: true,
            tareasActualizadas: taskResult.rowsAffected[0],
            productosActualizados: mgmtResult.rowsAffected[0]
        });
    } catch (err) {
        console.error('POST /api/admin/limpiar-rutas-finalizadas error:', err);
        res.status(500).json({ error: 'Error al limpiar' });
    }
});

// ── Operarios (para modal de asignación) ──

async function getOperarios(req, res) {
    try {
        const pool = getPool();
        const centros = getUserCentros(req);
        let centroFilter = '';
        const request = pool.request();
        if (centros && centros.length > 0) {
            const params = centros.map((_, i) => `@uc${i}`).join(',');
            centros.forEach((c, i) => request.input(`uc${i}`, sql.Int, c));
            centroFilter = ` AND o.ID_Centro IN (${params})`;
        }
        const result = await request.query(`
            SELECT o.ID_Operario, o.Nombre, o.ID_Centro, o.Pais,
                   cd.Nombre AS CentroNombre,
                (SELECT COUNT(*) FROM RoutePickingManagement
                 WHERE ID_Operario = o.ID_Operario AND Estado IN ('Asignado','En Proceso')) AS Asignados,
                (SELECT COUNT(*) FROM RoutePickingManagement
                 WHERE ID_Operario = o.ID_Operario AND Estado = 'Finalizado'
                   AND CAST(FechaFin AS DATE) = CAST(GETDATE() AS DATE)) AS CompletadosHoy
            FROM Operario o
            LEFT JOIN CentroDistribucion cd ON cd.ID_Centro = o.ID_Centro
            WHERE o.Activo = 1${centroFilter}
            ORDER BY o.Nombre
        `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/operarios error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
}

router.get('/operarios', getOperarios);
router.get('/pickers', getOperarios); // backward compat

// ── Picker view endpoints ──

router.get('/centros', async (req, res) => {
    try {
        const pool = getPool();
        // Lista de centros para ELEGIR: todos los asignados al usuario (no el ya
        // seleccionado). Así el selector "cambiar centro" muestra todas las opciones.
        const centros = (req.session && req.session.user) ? req.session.user.centros : null;
        const request = pool.request();
        let where = '';
        if (centros && centros.length > 0) {
            const params = centros.map((_, i) => `@uc${i}`).join(',');
            centros.forEach((c, i) => request.input(`uc${i}`, sql.Int, c));
            where = ` WHERE ID_Centro IN (${params})`;
        }
        // Las tiendas (Tipo 'Tienda', Rutas Locales) solo se listan si se piden: los
        // selectores de los módulos de CEDI (Despacho, Picker) no las muestran.
        const conTiendas = req.query.incluir === 'tiendas';
        let filas;
        try {
            const r = await request.query(`
                SELECT ID_Centro, Nombre, Pais, Modo, Codigo, ISNULL(Tipo, 'CEDI') AS Tipo FROM CentroDistribucion${where}
                ORDER BY CASE WHEN Tipo = 'Tienda' THEN 1 ELSE 0 END, Pais, Nombre`);
            filas = r.recordset.filter(c => conTiendas || c.Tipo !== 'Tienda');
        } catch (e) {   // sin la columna Tipo (antes de sql/RutasLocales_01_Schema.sql)
            const r = await request.query(`SELECT ID_Centro, Nombre, Pais, Modo, Codigo, 'CEDI' AS Tipo FROM CentroDistribucion${where} ORDER BY Pais, Nombre`);
            filas = r.recordset;
        }
        res.json(filas);
    } catch (err) {
        console.error('GET /api/centros error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

router.get('/centros/:id/pickers', async (req, res) => {
    try {
        const pool = getPool();
        // Detectar la MODALIDAD del centro (por centro; fallback por país)
        const centroRes = await pool.request()
            .input('idCentro', sql.Int, req.params.id)
            .query(`SELECT Pais, Modo FROM CentroDistribucion WHERE ID_Centro = @idCentro`);
        const pais = centroRes.recordset[0]?.Pais || 'GT';
        const modo = centroRes.recordset[0]?.Modo || (esOrderMode(pais) ? 'order' : 'product');

        let query;
        if (modo === 'order') {
            // Order mode: count from OrderPickingManagement / OrderPickingTask
            query = `
                SELECT o.ID_Operario, o.Nombre,
                    (SELECT COUNT(*) FROM OrderPickingManagement
                     WHERE ID_Operario = o.ID_Operario AND Estado IN ('Asignado','En Proceso')) AS ProductosPendientes,
                    (SELECT COUNT(*) FROM OrderPickingTask
                     WHERE ID_Operario = o.ID_Operario AND Estado <> 'Finalizado') AS TareasPendientes
                FROM Operario o
                WHERE o.ID_Centro = @idCentro AND o.Activo = 1
                ORDER BY o.Nombre`;
        } else {
            // Product mode: count from RoutePickingManagement / RoutePickingTask
            query = `
                SELECT o.ID_Operario, o.Nombre,
                    (SELECT COUNT(*) FROM RoutePickingManagement
                     WHERE ID_Operario = o.ID_Operario AND Estado IN ('Asignado','En Proceso')) AS ProductosPendientes,
                    (SELECT COUNT(*) FROM RoutePickingTask
                     WHERE ID_Operario = o.ID_Operario AND Estado <> 'Finalizado') AS TareasPendientes
                FROM Operario o
                WHERE o.ID_Centro = @idCentro AND o.Activo = 1
                ORDER BY o.Nombre`;
        }

        const result = await pool.request()
            .input('idCentro', sql.Int, req.params.id)
            .query(query);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/centros/:id/pickers error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

router.get('/pickers/:id/productos', async (req, res) => {
    try {
        const pool = getPool();
        const result = await pool.request()
            .input('pickerId', sql.Int, req.params.id)
            .query(`
                ;WITH UniqueTasks AS (
                    SELECT Route_Number, OV_Number, DocType, InternIdProduct,
                           MAX(Descripcion) AS Descripcion,
                           MAX(Cantidad) AS Cantidad,
                           MAX(CantidadPendiente) AS CantidadPendiente,
                           MAX(UnitWeight) AS UnitWeight,
                           MAX(Estado) AS Estado,
                           MAX(UltimaActualizacion) AS UltimaActualizacion
                    FROM RoutePickingTask
                    WHERE ID_Operario = @pickerId
                    GROUP BY Route_Number, OV_Number, DocType, InternIdProduct
                )
                SELECT t.Route_Number AS RouteNumber,
                       MAX(rp.RouteName) AS RouteName,
                       t.InternIdProduct AS Product,
                       MAX(t.Descripcion) AS ProductName,
                       COUNT(*) AS TotalArticulo,
                       SUM(t.Cantidad * ISNULL(t.UnitWeight, 0)) AS PesoTotal,
                       CASE
                           WHEN SUM(t.CantidadPendiente) = 0 THEN 'Finalizado'
                           WHEN MAX(t.Estado) = 'En Proceso' THEN 'En Proceso'
                           ELSE 'Asignado'
                       END AS Estado,
                       MIN(t.UltimaActualizacion) AS FechaAsignacion,
                       MAX(car.Nombre) AS CarrilNombre
                FROM UniqueTasks t
                LEFT JOIN RoutePlan rp ON rp.RouteNumber = t.Route_Number
                LEFT JOIN Carril car ON car.ID_Carril = rp.ID_Carril
                GROUP BY t.Route_Number, t.InternIdProduct
                HAVING SUM(t.CantidadPendiente) > 0
                   OR (SUM(t.CantidadPendiente) = 0 AND CAST(MAX(t.UltimaActualizacion) AS DATE) = CAST(GETDATE() AS DATE))
                ORDER BY
                    CASE
                        WHEN SUM(t.CantidadPendiente) > 0 AND MAX(t.Estado) = 'En Proceso' THEN 0
                        WHEN SUM(t.CantidadPendiente) > 0 THEN 1
                        ELSE 2
                    END,
                    MIN(t.UltimaActualizacion),
                    t.Route_Number, t.InternIdProduct
            `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/pickers/:id/productos error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

router.get('/pickers/:id/resumen', async (req, res) => {
    try {
        const pool = getPool();
        const result = await pool.request()
            .input('pickerId', sql.Int, req.params.id)
            .query(`
                ;WITH UniqueTasks AS (
                    SELECT Route_Number, OV_Number, DocType, InternIdProduct,
                           MAX(Cantidad) AS Cantidad,
                           MAX(CantidadPendiente) AS CantidadPendiente,
                           MAX(UnitWeight) AS UnitWeight,
                           CASE WHEN MAX(CantidadPendiente) = 0 THEN 'Finalizado' ELSE MAX(Estado) END AS Estado,
                           MAX(UltimaActualizacion) AS UltimaActualizacion
                    FROM RoutePickingTask
                    WHERE ID_Operario = @pickerId
                    GROUP BY Route_Number, OV_Number, DocType, InternIdProduct
                )
                SELECT
                    (SELECT COUNT(*) FROM UniqueTasks WHERE Estado <> 'Finalizado') AS TareasPendientes,
                    (SELECT ISNULL(SUM(CantidadPendiente * ISNULL(UnitWeight, 0)), 0) FROM UniqueTasks WHERE Estado <> 'Finalizado') AS KgPendientes,
                    (SELECT COUNT(*) FROM UniqueTasks WHERE Estado = 'Finalizado' AND CAST(UltimaActualizacion AS DATE) = CAST(GETDATE() AS DATE)) AS TareasCompletadasHoy,
                    (SELECT ISNULL(SUM(Cantidad * ISNULL(UnitWeight, 0)), 0) FROM UniqueTasks WHERE Estado = 'Finalizado' AND CAST(UltimaActualizacion AS DATE) = CAST(GETDATE() AS DATE)) AS KgCompletadosHoy
            `);
        res.json(result.recordset[0]);
    } catch (err) {
        console.error('GET /api/pickers/:id/resumen error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

// GET /api/pickers/:id/tareas-productos — las tareas de TODOS los productos del picker en
// una sola consulta (antes la tablet pedía /producto-tareas una vez por producto en cada
// refresco). Mismo resultado por producto que /producto-tareas: todas las OV de esa ruta y
// producto, pendientes primero.
router.get('/pickers/:id/tareas-productos', async (req, res) => {
    try {
        const pool = getPool();
        const result = await pool.request()
            .input('pickerId', sql.Int, req.params.id)
            .query(`
                ;WITH UniqueTasks AS (
                    SELECT Route_Number, OV_Number, DocType, InternIdProduct,
                           MAX(CantidadPendiente) AS CantidadPendiente,
                           MAX(UltimaActualizacion) AS UltimaActualizacion
                    FROM RoutePickingTask
                    WHERE ID_Operario = @pickerId
                    GROUP BY Route_Number, OV_Number, DocType, InternIdProduct
                ),
                -- Mismos productos que lista /pickers/:id/productos (pendientes o terminados hoy)
                Mios AS (
                    SELECT Route_Number, InternIdProduct
                    FROM UniqueTasks
                    GROUP BY Route_Number, InternIdProduct
                    HAVING SUM(CantidadPendiente) > 0
                       OR (SUM(CantidadPendiente) = 0 AND CAST(MAX(UltimaActualizacion) AS DATE) = CAST(GETDATE() AS DATE))
                )
                SELECT t.Route_Number AS RouteNumber, t.InternIdProduct AS Product,
                       MIN(t.ID_Task) AS ID_Task, t.OV_Number, t.DocType,
                       MAX(t.Descripcion) AS Descripcion,
                       MAX(t.Cantidad) AS Cantidad,
                       MAX(t.CantidadPendiente) AS CantidadPendiente,
                       MAX(t.UnitWeight) AS UnitWeight,
                       CASE WHEN MAX(t.CantidadPendiente) = 0 THEN 'Finalizado' ELSE MAX(t.Estado) END AS Estado
                FROM RoutePickingTask t
                JOIN Mios m ON m.Route_Number = t.Route_Number AND m.InternIdProduct = t.InternIdProduct
                GROUP BY t.Route_Number, t.InternIdProduct, t.OV_Number, t.DocType
                ORDER BY t.Route_Number, t.InternIdProduct,
                    CASE WHEN MAX(t.CantidadPendiente) = 0 THEN 1 ELSE 0 END,
                    t.OV_Number
            `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/pickers/:id/tareas-productos error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

router.get('/pickers/:id/producto-tareas', async (req, res) => {
    try {
        const { routeNumber, product } = req.query;
        const pool = getPool();
        const result = await pool.request()
            .input('routeNumber', sql.NVarChar, routeNumber)
            .input('product', sql.NVarChar, product)
            .query(`
                SELECT MIN(ID_Task) AS ID_Task, OV_Number, DocType,
                       MAX(Descripcion) AS Descripcion,
                       MAX(Cantidad) AS Cantidad,
                       MAX(CantidadPendiente) AS CantidadPendiente,
                       MAX(UnitWeight) AS UnitWeight,
                       CASE WHEN MAX(CantidadPendiente) = 0 THEN 'Finalizado' ELSE MAX(Estado) END AS Estado
                FROM RoutePickingTask
                WHERE Route_Number = @routeNumber AND InternIdProduct = @product
                GROUP BY OV_Number, DocType
                ORDER BY
                    CASE WHEN MAX(CantidadPendiente) = 0 THEN 1 ELSE 0 END,
                    OV_Number
            `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/pickers/:id/producto-tareas error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

// ── Priorización de Rutas ──

router.get('/priorizacion/rutas', async (req, res) => {
    try {
        const pool = getPool();
        const centros = getUserCentros(req);
        let centroFilter = '';
        const request = pool.request();
        if (centros && centros.length > 0) {
            const params = centros.map((_, i) => `@uc${i}`).join(',');
            centros.forEach((c, i) => request.input(`uc${i}`, sql.Int, c));
            centroFilter = ` AND (c.ID_Centro IN (${params}) OR rp.ID_Carril IS NULL)`;
        }
        const result = await request.query(`
            SELECT rp.RouteNumber, rp.RouteName, rp.FechaPlanificacion, rp.AlmacenOrigen,
                   rp.Estado, rp.Prioridad, rp.FechaInicio,
                   ISNULL(rp.PesoEstimado, 0) AS PesoTotal,
                   CASE WHEN rp.Estado = 'Iniciado'
                        THEN ISNULL(rp.PesoEstimado, 0) - ISNULL(rpm.PesoFinalizado, 0)
                        ELSE ISNULL(rp.PesoEstimado, 0)
                   END AS PesoPendiente,
                   ISNULL(rpm.TotalProductos, 0) AS TotalProductos,
                   ISNULL(rpm.ProductosFinalizados, 0) AS ProductosFinalizados
            FROM RoutePlan rp
            LEFT JOIN Carril c ON c.ID_Carril = rp.ID_Carril
            LEFT JOIN (
                SELECT RouteNumber,
                       COUNT(DISTINCT Product) AS TotalProductos,
                       SUM(CASE WHEN Estado = 'Finalizado' THEN 1 ELSE 0 END) AS ProductosFinalizados,
                       SUM(CASE WHEN Estado = 'Finalizado' THEN ISNULL(PesoTotal, 0) ELSE 0 END) AS PesoFinalizado
                FROM RoutePickingManagement
                WHERE RouteNumber IN (SELECT RouteNumber FROM RoutePlan WHERE Estado = 'Iniciado')
                GROUP BY RouteNumber
            ) rpm ON rpm.RouteNumber = rp.RouteNumber
            WHERE rp.Estado IN ('Iniciado', 'Pendiente')
              AND (rp.Estado = 'Iniciado' OR rp.FechaPlanificacion >= DATEADD(DAY, -3, CAST(GETDATE() AS DATE)))
              ${centroFilter}
            ORDER BY
                CASE rp.Estado WHEN 'Iniciado' THEN 0 ELSE 1 END,
                ISNULL(rp.Prioridad, 999999),
                rp.FechaPlanificacion DESC
        `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/priorizacion/rutas error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

router.post('/priorizacion/guardar', async (req, res) => {
    try {
        const { orden } = req.body;
        if (!Array.isArray(orden)) {
            return res.status(400).json({ error: 'Se requiere un array de rutas' });
        }
        const pool = getPool();
        for (let i = 0; i < orden.length; i++) {
            await pool.request()
                .input('routeNumber', sql.Int, orden[i])
                .input('prioridad', sql.Int, i + 1)
                .query(`
                    UPDATE RoutePlan
                    SET Prioridad = @prioridad
                    WHERE RouteNumber = @routeNumber AND Estado = 'Pendiente'
                `);
        }
        res.json({ ok: true, actualizadas: orden.length });
    } catch (err) {
        console.error('POST /api/priorizacion/guardar error:', err);
        res.status(500).json({ error: 'Error al guardar prioridades' });
    }
});

// ── Despacho endpoints ──

router.get('/despacho/rutas', async (req, res) => {
    try {
        const pool = getPool();
        const centros = getUserCentros(req);
        let centroFilter = '';
        const request = pool.request();
        if (centros && centros.length > 0) {
            const params = centros.map((_, i) => `@uc${i}`).join(',');
            centros.forEach((c, i) => request.input(`uc${i}`, sql.Int, c));
            centroFilter = ` AND c.ID_Centro IN (${params})`;
        }
        const result = await request.query(`
            SELECT
                rp.RouteNumber,
                rp.RouteName,
                rp.Estado,
                rp.EstadoDespacho,
                rp.FechaDespachoFin,
                rp.ID_Carril,
                c.Nombre AS CarrilNombre,
                c.ID_Centro,
                ISNULL(rp.PesoEstimado, 0) AS PesoEstimado,
                ISNULL(rpm.TotalProductos, 0) AS TotalProductos,
                ISNULL(rpm.ProductosFinalizados, 0) AS ProductosFinalizados
            FROM RoutePlan rp
            LEFT JOIN Carril c ON c.ID_Carril = rp.ID_Carril
            LEFT JOIN (
                SELECT RouteNumber,
                       COUNT(*) AS TotalProductos,
                       SUM(CASE WHEN Estado = 'Finalizado' THEN 1 ELSE 0 END) AS ProductosFinalizados
                FROM RoutePickingManagement
                GROUP BY RouteNumber
            ) rpm ON rpm.RouteNumber = rp.RouteNumber
            -- Sin requisito de carril: cuadros que nacen completos (directas,
            -- complementos, paqueteria) no reciben carril y antes no salian aqui.
            WHERE (
                  (rp.Estado IN ('Iniciado', 'Finalizado') AND rp.EstadoDespacho IN ('Pendiente', 'Listo para Carga'))
                  OR (rp.EstadoDespacho = 'Finalizado' AND rp.FechaDespachoFin > DATEADD(MINUTE, -2, GETDATE()))
              )
              ${centroFilter}
            ORDER BY c.Nombre, rp.RouteNumber
        `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/despacho/rutas error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

router.post('/despacho/estado', async (req, res) => {
    try {
        const { routeNumber, estado } = req.body;
        if (!routeNumber || !estado) {
            return res.status(400).json({ error: 'routeNumber y estado requeridos' });
        }

        const validEstados = ['Pendiente', 'Listo para Carga', 'Finalizado'];
        if (!validEstados.includes(estado)) {
            return res.status(400).json({ error: 'Estado no valido' });
        }

        const pool = getPool();

        // Validate: can't set 'Listo para Carga' unless picking is Finalizado
        if (estado === 'Listo para Carga') {
            const check = await pool.request()
                .input('routeNumber', sql.Int, routeNumber)
                .query(`SELECT Estado FROM RoutePlan WHERE RouteNumber = @routeNumber`);
            if (check.recordset.length === 0) {
                return res.status(404).json({ error: 'Ruta no encontrada' });
            }
            if (check.recordset[0].Estado !== 'Finalizado') {
                return res.status(400).json({ error: 'El picking debe estar Finalizado para marcar como Listo para Carga' });
            }
        }

        // Despachar (Finalizado) solo desde 'Listo para Carga' — hay que revisarla antes
        if (estado === 'Finalizado') {
            const check = await pool.request()
                .input('routeNumber', sql.Int, routeNumber)
                .query(`SELECT EstadoDespacho FROM RoutePlan WHERE RouteNumber = @routeNumber`);
            if (check.recordset.length === 0) {
                return res.status(404).json({ error: 'Ruta no encontrada' });
            }
            if (check.recordset[0].EstadoDespacho !== 'Listo para Carga') {
                return res.status(400).json({ error: 'La ruta debe estar Lista para Carga antes de despacharla' });
            }
        }

        let setClause = `EstadoDespacho = @estado`;
        if (estado === 'Finalizado') {
            setClause += `, FechaDespachoFin = GETDATE()`;
        }

        await pool.request()
            .input('routeNumber', sql.Int, routeNumber)
            .input('estado', sql.NVarChar, estado)
            .query(`
                UPDATE RoutePlan
                SET ${setClause}
                WHERE RouteNumber = @routeNumber
            `);

        res.json({ ok: true });
    } catch (err) {
        console.error('POST /api/despacho/estado error:', err);
        res.status(500).json({ error: 'Error al cambiar estado de despacho' });
    }
});

// ── Documentos de una ruta (para despacho detail) ──

router.get('/despacho/rutas/:routeNumber/documentos', async (req, res) => {
    try {
        const pool = getPool();
        const result = await pool.request()
            .input('routeNumber', sql.Int, parseInt(req.params.routeNumber))
            .query(`
                SELECT
                    OV_Number,
                    DocType,
                    MAX(IDCustomerORder) AS IDCustomerOrder,
                    COUNT(DISTINCT InternIdProduct) AS TotalProductos,
                    SUM(CASE WHEN CantidadPendiente = 0 THEN 1 ELSE 0 END) AS ProductosFinalizados,
                    SUM(ISNULL(Cantidad, 0) * ISNULL(UnitWeight, 0)) AS PesoTotal,
                    CASE WHEN SUM(CantidadPendiente) = 0 THEN 'Finalizado' ELSE 'Pendiente' END AS Estado
                FROM RoutePickingTask
                WHERE Route_Number = @routeNumber
                GROUP BY OV_Number, DocType
                ORDER BY
                    CASE WHEN SUM(CantidadPendiente) = 0 THEN 1 ELSE 0 END,
                    OV_Number
            `);

        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/despacho/rutas/:routeNumber/documentos error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

router.get('/despacho/rutas/:routeNumber/documentos/:ovNumber/productos', async (req, res) => {
    try {
        const pool = getPool();
        const result = await pool.request()
            .input('routeNumber', sql.Int, parseInt(req.params.routeNumber))
            .input('ovNumber', sql.NVarChar, req.params.ovNumber)
            .query(`
                SELECT
                    InternIdProduct AS Product,
                    MAX(Descripcion) AS ProductName,
                    MAX(Cantidad) AS Cantidad,
                    MAX(CantidadPendiente) AS CantidadPendiente,
                    MAX(UnitWeight) AS UnitWeight,
                    CASE WHEN MAX(CantidadPendiente) = 0 THEN 'Finalizado' ELSE MAX(Estado) END AS Estado,
                    CAST(MIN(CAST(Verificado AS INT)) AS BIT) AS Verificado,
                    MAX(FechaVerificacion) AS FechaVerificacion,
                    MAX(VerificadoPor) AS VerificadoPor
                FROM RoutePickingTask
                WHERE Route_Number = @routeNumber AND OV_Number = @ovNumber
                GROUP BY InternIdProduct
                ORDER BY
                    CASE WHEN MAX(CantidadPendiente) = 0 THEN 1 ELSE 0 END,
                    InternIdProduct
            `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET documentos productos error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

// POST /api/despacho/verificar — QC de una línea (producto de una OV en una ruta), modo producto
router.post('/despacho/verificar', async (req, res) => {
    try {
        const { routeNumber, ovNumber, product, verificado } = req.body || {};
        if (!routeNumber || !ovNumber || product === undefined) {
            return res.status(400).json({ error: 'routeNumber, ovNumber y product requeridos' });
        }
        const usuario = req.session?.user?.nombre || 'Sistema';
        const marcar = verificado ? 1 : 0;
        const pool = getPool();
        await pool.request()
            .input('routeNumber', sql.Int, parseInt(routeNumber))
            .input('ovNumber', sql.NVarChar, String(ovNumber))
            .input('product', sql.NVarChar, String(product))
            .input('verificado', sql.Bit, marcar)
            .input('usuario', sql.NVarChar, usuario)
            .query(`
                UPDATE RoutePickingTask
                SET Verificado = @verificado,
                    FechaVerificacion = CASE WHEN @verificado = 1 THEN GETDATE() ELSE NULL END,
                    VerificadoPor = CASE WHEN @verificado = 1 THEN @usuario ELSE NULL END
                WHERE Route_Number = @routeNumber AND OV_Number = @ovNumber AND InternIdProduct = @product
            `);
        res.json({ ok: true });
    } catch (err) {
        console.error('POST /api/despacho/verificar error:', err);
        res.status(500).json({ error: 'Error al verificar' });
    }
});

// GET /api/despacho/packing/:routeNumber — datos de packing list modo producto (ruta + OVs + líneas)
router.get('/despacho/packing/:routeNumber', async (req, res) => {
    try {
        const pool = getPool();
        const routeNumber = parseInt(req.params.routeNumber);

        const rutaRes = await pool.request()
            .input('routeNumber', sql.Int, routeNumber)
            .query(`
                SELECT rp.RouteNumber, rp.RouteName, rp.AlmacenOrigen,
                       c.Nombre AS CarrilNombre
                FROM RoutePlan rp
                LEFT JOIN Carril c ON c.ID_Carril = rp.ID_Carril
                WHERE rp.RouteNumber = @routeNumber
            `);
        if (rutaRes.recordset.length === 0) return res.status(404).json({ error: 'Ruta no encontrada' });
        const ruta = rutaRes.recordset[0];

        const lineasRes = await pool.request()
            .input('routeNumber', sql.Int, routeNumber)
            .query(`
                SELECT t.OV_Number, MAX(t.DocType) AS DocType, MAX(t.IDCustomerORder) AS IDCustomerOrder,
                       t.InternIdProduct AS Product, MAX(t.Descripcion) AS ProductName,
                       MAX(t.Cantidad) AS Cantidad, MAX(t.UnitWeight) AS UnitWeight,
                       MAX(o.Nombre) AS OperarioNombre, MAX(t.UltimaActualizacion) AS UltimoPick,
                       CAST(MIN(CAST(t.Verificado AS INT)) AS BIT) AS Verificado,
                       MAX(t.FechaVerificacion) AS FechaVerificacion, MAX(t.VerificadoPor) AS VerificadoPor
                FROM RoutePickingTask t
                LEFT JOIN Operario o ON o.ID_Operario = t.ID_Operario
                WHERE t.Route_Number = @routeNumber
                GROUP BY t.OV_Number, t.InternIdProduct
                ORDER BY t.OV_Number, t.InternIdProduct
            `);

        // Nombre de cliente desde SAP (producto = GT), solo OVs
        const clientes = {};
        const ovInts = [...new Set(lineasRes.recordset.filter(r => r.DocType === 'OV')
            .map(r => parseInt(r.OV_Number)).filter(v => !isNaN(v)))];
        if (ovInts.length > 0) {
            const sapDb = getSapDb('GT');
            const reqC = pool.request();
            const inParams = ovInts.map((v, i) => { reqC.input('ov' + i, sql.Int, v); return '@ov' + i; }).join(',');
            try {
                const cRes = await reqC.query(`
                    SELECT o.DocNum AS OV, MAX(c.CardName) AS CardName,
                           MAX(ISNULL(NULLIF(o.Address2, ''), o.Address)) AS ShipTo,
                           MAX(o.Comments) AS Comentarios
                    FROM [server-sql].[${sapDb}].dbo.ORDR o WITH (NOLOCK)
                    LEFT JOIN [server-sql].[${sapDb}].dbo.OCRD c WITH (NOLOCK) ON c.CardCode = o.CardCode
                    WHERE o.DocNum IN (${inParams}) GROUP BY o.DocNum`);
                cRes.recordset.forEach(row => { clientes[String(row.OV)] = { name: row.CardName, address: row.ShipTo, comentarios: row.Comentarios }; });
            } catch (e) { console.error('packing producto cliente SAP:', e.message); }
        }

        // Destino de traslados (TR) = almacén destino de la solicitud OWTQ (producto = GT)
        const destinosTR = {};
        const trInts = [...new Set(lineasRes.recordset.filter(r => r.DocType === 'TR')
            .map(r => parseInt(r.OV_Number)).filter(v => !isNaN(v)))];
        if (trInts.length > 0) {
            const sapDb = getSapDb('GT');
            const reqT = pool.request();
            const inParams = trInts.map((v, i) => { reqT.input('tr' + i, sql.Int, v); return '@tr' + i; }).join(',');
            try {
                const tRes = await reqT.query(`
                    SELECT o.DocNum AS TR, MAX(o.ToWhsCode) AS ToWhs, MAX(wh.WhsName) AS Destino,
                           MAX(o.Comments) AS Comentarios
                    FROM [server-sql].[${sapDb}].dbo.OWTQ o WITH (NOLOCK)
                    LEFT JOIN [server-sql].[${sapDb}].dbo.OWHS wh WITH (NOLOCK) ON wh.WhsCode = o.ToWhsCode
                    WHERE o.DocNum IN (${inParams}) GROUP BY o.DocNum`);
                tRes.recordset.forEach(row => { destinosTR[String(row.TR)] = { destino: row.Destino || (row.ToWhs ? ('Almacén ' + row.ToWhs) : null), comentarios: row.Comentarios || null }; });
            } catch (e) { console.error('packing producto TR destino SAP:', e.message); }
        }

        const pedidosMap = new Map();
        for (const r of lineasRes.recordset) {
            if (!pedidosMap.has(r.OV_Number)) {
                const cli = clientes[String(r.OV_Number)] || null;
                const tr = r.DocType === 'TR' ? (destinosTR[String(r.OV_Number)] || null) : null;
                pedidosMap.set(r.OV_Number, {
                    OV_Number: r.OV_Number, DocType: r.DocType,
                    ClienteNombre: cli ? cli.name : null,
                    ClienteDireccion: tr ? tr.destino : (cli ? cli.address : null),
                    SucursalDestino: tr ? tr.destino : null,
                    Comentarios: tr ? tr.comentarios : (cli ? cli.comentarios : null),
                    OperarioNombre: r.OperarioNombre, FechaPicking: r.UltimoPick || null,
                    RouteNumber: ruta.RouteNumber, RouteName: ruta.RouteName, lineas: []
                });
            }
            const pedProd = pedidosMap.get(r.OV_Number);
            if (r.UltimoPick && (!pedProd.FechaPicking || new Date(r.UltimoPick) > new Date(pedProd.FechaPicking))) {
                pedProd.FechaPicking = r.UltimoPick;
            }
            pedidosMap.get(r.OV_Number).lineas.push({
                Product: r.Product, ProductName: r.ProductName, Cantidad: r.Cantidad,
                UnitWeight: r.UnitWeight, Verificado: r.Verificado,
                FechaVerificacion: r.FechaVerificacion, VerificadoPor: r.VerificadoPor
            });
        }
        // Anti-duplicados: conservar la copia con más líneas de cada OV y descartar vacías
        const porOV = new Map();
        for (const p of pedidosMap.values()) {
            const key = String(p.OV_Number) + '|' + (p.DocType || '');
            const ex = porOV.get(key);
            if (!ex || (p.lineas.length > ex.lineas.length)) porOV.set(key, p);
        }
        const pedidosDedup = Array.from(porOV.values()).filter(p => p.lineas.length > 0);

        res.json({ ruta, pedidos: pedidosDedup });
    } catch (err) {
        console.error('GET /api/despacho/packing error:', err);
        res.status(500).json({ error: 'Error al obtener packing list' });
    }
});

// GET /api/despacho/cuadro-ruta/:routeNumber/info — datos de la unidad (placa) para cabecera/validación
router.get('/despacho/cuadro-ruta/:routeNumber/info', async (req, res) => {
    try {
        const pool = getPool();
        const routeNumber = parseInt(req.params.routeNumber);
        const pais = req.query.pais || req.session?.user?.selectedPais || 'GT';
        const db = getSapDb(pais);
        // 1) Placa real del cuadro en SAP = SIEMPRE la fuente de la verdad.
        const result = await pool.request()
            .input('routeNumber', sql.Int, routeNumber)
            .query(`
                SELECT TOP 1
                    LTRIM(RTRIM(ISNULL(U_Placa, ''))) AS Placa,
                    ISNULL(U_ID_Camion, '') AS Camion,
                    ISNULL(U_Chofer, '') AS Chofer
                FROM [server-sql].[${db}].[dbo].[@CUADRO_RUTA_E] WITH (NOLOCK)
                WHERE DocNum = @routeNumber
            `);
        const sap = result.recordset[0] || { Placa: '', Camion: '', Chofer: '' };
        // Si SAP ya trae placa, gana SAP (idempotente). El app solo rellena el hueco:
        // mostramos PlacaApp (pendiente de sync) únicamente cuando SAP está vacío.
        if (!sap.Placa || String(sap.Placa).trim() === '') {
            try {
                const appRow = await pool.request().input('rn', sql.Int, routeNumber).input('pais', sql.NVarChar(10), pais)
                    .query(`SELECT TOP 1 PlacaApp, IDCamionApp, TransportistaApp, PlacaPendienteSync
                            FROM dbo.OrderRoutePlan
                            WHERE RouteNumber = @rn AND ((@pais = 'MX' AND Pais = 'MX') OR (@pais <> 'MX' AND ID_Centro = 3))`);
                const a = appRow.recordset[0];
                if (a && a.PlacaPendienteSync && a.PlacaApp && String(a.PlacaApp).trim() !== '') {
                    return res.json({ Placa: String(a.PlacaApp).trim(), Camion: a.IDCamionApp || '', Chofer: '', Transportista: a.TransportistaApp || '', Pendiente: true, SoloApp: pais === 'MX' });
                }
            } catch (e) { /* columnas aún no desplegadas: seguir con SAP */ }
        }
        res.json(sap);
    } catch (err) {
        console.error('GET cuadro-ruta info error:', err);
        res.status(500).json({ error: 'Error al consultar la unidad' });
    }
});

// ── Cuadro de Ruta (print data) ──

router.get('/despacho/cuadro-ruta/:routeNumber', async (req, res) => {
    try {
        const pool = getPool();
        const routeNumber = parseInt(req.params.routeNumber);

        // Detect country from query param or session
        const pais = req.query.pais || req.session?.user?.selectedPais || 'GT';
        const db = getSapDb(pais);

        // Header + lines with joins
        const reqJoin = pais === 'GT'
            ? `LEFT JOIN [server-sql].[${db}].[dbo].[@REQ_ENTREGA] REQ WITH (NOLOCK)
                    ON CLI.U_ReqEntrega = REQ.Code COLLATE DATABASE_DEFAULT`
            : '';
        // México: parte de las OV del cuadro vienen como "FF-<OV>"; se quita el prefijo para el cruce.
        const ovCuadro = pais === 'MX'
            ? `CASE WHEN T1.U_No_OV LIKE 'FF-%' THEN SUBSTRING(T1.U_No_OV, 4, 50) ELSE T1.U_No_OV END`
            : `T1.U_No_OV`;
        const reqSelect = pais === 'GT'
            ? `ISNULL(REQ.U_U_Descripcion, '') AS TextoLargo,`
            : `'' AS TextoLargo,`;

        const result = await pool.request()
            .input('routeNumber', sql.Int, routeNumber)
            .query(`
                SELECT
                    T0.DocNum, T0.U_NombreR, T0.U_ID_Camion, T0.U_Placa, T0.U_Chofer,
                    T0.U_Capacidad, T0.U_Fecha_Entrega, T0.U_CardCode,
                    T0.U_Planificador, T0.U_TelPiloto, T0.U_Almacen_origen,
                    PLN.Name AS Planificador,
                    ISNULL(PRV.CardName, '') AS Nombre_Transportista,
                    T1.LineId, T1.U_No_OV, T1.U_Codigo_Cliente, T1.U_Direccion,
                    T1.U_Comentarios, T1.U_Asesor, T1.U_Peso_1,
                    T1.U_Tipo_Documento,
                    ODR.CardCode AS ClienteCode,
                    CLI.CardName AS ClienteNombre,
                    ODR.DocDate AS FechaCreacion,
                    ODR.DocDueDate AS FechaEntrega,
                    ${reqSelect}
                    T0.U_Fecha_Salida
                FROM [server-sql].[${db}].[dbo].[@CUADRO_RUTA_E] T0 WITH (NOLOCK)
                INNER JOIN [server-sql].[${db}].[dbo].[@CUADRO_RUTA_D] T1 WITH (NOLOCK)
                    ON T0.DocEntry = T1.DocEntry
                LEFT JOIN [server-sql].[${db}].[dbo].[@PLANIFICADORES] PLN WITH (NOLOCK)
                    ON T0.U_Planificador = PLN.Code COLLATE DATABASE_DEFAULT
                LEFT JOIN [server-sql].[${db}].[dbo].OCRD PRV WITH (NOLOCK)
                    ON T0.U_CardCode = PRV.CardCode
                LEFT JOIN [server-sql].[${db}].[dbo].ORDR ODR WITH (NOLOCK)
                    ON ${ovCuadro} = CAST(ODR.DocNum AS NVARCHAR) COLLATE DATABASE_DEFAULT
                LEFT JOIN [server-sql].[${db}].[dbo].OCRD CLI WITH (NOLOCK)
                    ON ODR.CardCode = CLI.CardCode
                ${reqJoin}
                WHERE T0.DocNum = @routeNumber
                ORDER BY T1.LineId
            `);

        if (result.recordset.length === 0) {
            return res.status(404).json({ error: 'Cuadro de ruta no encontrado' });
        }

        // Build response: header + lines
        const first = result.recordset[0];
        const pesoTotal = result.recordset.reduce((sum, r) => sum + (r.U_Peso_1 || 0), 0);
        const capacidad = parseFloat(first.U_Capacidad) || 0;
        const ocupacion = capacidad > 0 ? ((pesoTotal / 1000) / capacidad * 100) : 0;

        const header = {
            DocNum: first.DocNum,
            NombreRuta: first.U_NombreR,
            Transporte: first.U_ID_Camion,
            Placa: first.U_Placa,
            Chofer: first.U_Chofer,
            Capacidad: first.U_Capacidad,
            FechaEntrega: first.U_Fecha_Entrega,
            Transportista: first.Nombre_Transportista,
            Planificador: first.Planificador,
            TelPiloto: first.U_TelPiloto,
            Almacen: first.U_Almacen_origen,
            PesoTotal: pesoTotal,
            Ocupacion: ocupacion
        };

        // México: si SAP no tiene placa, se imprime la que asignaron en el app.
        if (pais === 'MX' && !String(header.Placa || '').trim()) {
            const a = (await pool.request().input('rn', sql.Int, routeNumber)
                .query(`SELECT TOP 1 PlacaApp, CapacidadApp, IDCamionApp, TransportistaApp
                        FROM dbo.OrderRoutePlan WHERE RouteNumber = @rn AND Pais = 'MX'`)).recordset[0];
            if (a && a.PlacaApp) {
                header.Placa = a.PlacaApp;
                header.Transporte = header.Transporte || a.IDCamionApp;
                header.Transportista = header.Transportista || a.TransportistaApp;
                if (!capacidad && a.CapacidadApp) {
                    header.Capacidad = a.CapacidadApp;
                    header.Ocupacion = (pesoTotal / 1000) / Number(a.CapacidadApp) * 100;
                }
            }
        }

        const lineas = result.recordset.map(r => ({
            LineId: r.LineId,
            TipoDocumento: r.U_Tipo_Documento,
            NumeroOV: r.U_No_OV,
            ClienteCodigo: r.ClienteCode || r.U_Codigo_Cliente,
            ClienteNombre: r.ClienteNombre,
            Direccion: r.U_Direccion,
            Comentarios: r.U_Comentarios,
            Asesor: r.U_Asesor,
            Peso: r.U_Peso_1,
            FechaCreacion: r.FechaCreacion,
            FechaEntrega: r.FechaEntrega,
            TextoLargo: r.TextoLargo
        }));

        res.json({ header, lineas });
    } catch (err) {
        console.error('GET /api/despacho/cuadro-ruta error:', err);
        res.status(500).json({ error: 'Error al obtener cuadro de ruta' });
    }
});

// ══════════════════════════════════════════════
// ── Pase de Salida ──
// ══════════════════════════════════════════════

// Search: find DL (OV delivery) or REQDEL (transfer shipment) transactions by document number
// ── Pase de salida: quién puede ver qué almacén ──
// Requiere sesión. Un usuario que solo tiene tiendas (centros de tipo 'Tienda') ve y
// reimprime únicamente los pases de sus tiendas; Admin y usuarios de CEDI, como siempre.
function requireSesionPase(req, res, next) {
    if (!req.session || !req.session.user) return res.status(401).json({ error: 'No autenticado' });
    next();
}
// Almacenes del país `pais` que el usuario puede ver: null = todos; [] = ninguno; si no, la
// lista de códigos permitidos. Por país, porque los códigos se repiten entre países (39 es
// Nebaj en Guatemala y Cancún en México).
//  SuperAdmin: todos. Admin: todos los de sus países, ninguno de los demás.
//  Supervisor/Tienda: con un CEDI de ese país, todos; con solo tiendas de ese país, esas.
async function almacenesPase(pool, u, pais) {
    if (!u) return [];
    if (u.rol === 'Admin') return adminVePais(u, pais) ? null : [];
    let filas;
    try {
        filas = (await pool.request().input('id', sql.Int, u.id).query(`
            SELECT c.Codigo, c.Pais, ISNULL(c.Tipo, 'CEDI') AS Tipo FROM UsuarioCentro uc
            JOIN CentroDistribucion c ON c.ID_Centro = uc.ID_Centro WHERE uc.ID_Usuario = @id`)).recordset;
    } catch (e) { return null; }   // sin la columna Tipo: comportamiento de siempre
    if (!filas.length) return null;   // usuario sin centros: como siempre
    const delPais = filas.filter(f => (f.Pais || 'GT') === pais);
    if (delPais.some(f => f.Tipo !== 'Tienda')) return null;
    return delPais.map(f => String(f.Codigo || '').trim()).filter(Boolean);
}
// Países que el usuario puede elegir en Pases de Salida.
async function paisesPase(pool, u) {
    if (u.rol === 'Admin') return u.superAdmin || !u.paises ? TODOS_LOS_PAISES.slice() : u.paises.slice();
    const r = await pool.request().input('id', sql.Int, u.id).query(`
        SELECT DISTINCT ISNULL(c.Pais, 'GT') AS Pais FROM UsuarioCentro uc
        JOIN CentroDistribucion c ON c.ID_Centro = uc.ID_Centro WHERE uc.ID_Usuario = @id`);
    const l = limpiarPaises(r.recordset.map(x => x.Pais));
    return l.length ? l : [u.selectedPais || 'GT'];
}
const NOMBRE_PAIS = { GT: 'Guatemala', SV: 'El Salvador', HN: 'Honduras', MX: 'México' };

// GET /api/pase-salida/paises — países que el usuario puede elegir
router.get('/pase-salida/paises', requireSesionPase, async (req, res) => {
    try {
        const l = await paisesPase(getPool(), req.session.user);
        res.json(l.map(p => ({ codigo: p, nombre: NOMBRE_PAIS[p] || p })));
    } catch (err) {
        console.error('GET /api/pase-salida/paises error:', err);
        res.status(500).json({ error: 'Error al obtener países' });
    }
});

router.get('/pase-salida/buscar/:docNum', requireSesionPase, async (req, res) => {
    try {
        const pool = getPool();
        const docNum = parseInt(req.params.docNum);
        if (isNaN(docNum)) return res.status(400).json({ error: 'Número de documento inválido' });

        const pais = req.query.pais || 'GT';
        if (!TODOS_LOS_PAISES.includes(pais)) return res.status(400).json({ error: 'País inválido' });
        const permitidos = await almacenesPase(pool, req.session.user, pais);
        if (permitidos && !permitidos.length) return res.status(403).json({ error: 'No tienes acceso a los pases de ese país' });
        // Una tienda solo ve pases que salieron de sus almacenes.
        const fueraDeTienda = (cod) => permitidos && !permitidos.includes(String(cod || '').trim());
        const lisaDb = getLisaDb(pais);
        const sapDb  = getSapDb(pais);

        // 1) Try as OV first (DL transactions)
        const ovResult = await pool.request()
            .input('docNum', sql.Int, docNum)
            .query(`
                SELECT DISTINCT
                    'OV' AS TipoDocumento,
                    t0.DocNumSAP AS NumeroDocumento,
                    t0.DateTimeTransaction AS FechaTransaccion,
                    t8.CardCode AS CodigoCliente,
                    t8.CardName AS NombreCliente,
                    t8.Address2 AS Direccion,
                    t8.U_Celular AS Telefono,
                    slp.SlpName AS Vendedor,
                    t8.DocDueDate AS FechaComprometida,
                    pag.PymntGroup AS TipoPago,
                    ship.TrnspName AS TipoSalida,
                    t8.Comments AS Observaciones,
                    t5.Code AS CodAlmacen,
                    t5.Name AS Almacen,
                    ISNULL(suc.U_BranchName, '') AS Sucursal
                FROM [server-sql].[${lisaDb}].dbo.InventoryTransactionLog t0 WITH (NOLOCK)
                LEFT JOIN [server-sql].[${lisaDb}].dbo.Product t4 WITH (NOLOCK) ON t4.IDProduct = t0.IDProduct
                LEFT JOIN [server-sql].[${lisaDb}].dbo.WareHouse t5 WITH (NOLOCK) ON t5.IDWareHouse = t0.IDWarehouse
                LEFT JOIN [server-sql].[${sapDb}].dbo.ORDR t8 WITH (NOLOCK) ON t8.DocNum = t0.DocNumSAP
                LEFT JOIN [server-sql].[${sapDb}].dbo.OSLP slp WITH (NOLOCK) ON slp.SlpCode = t8.SlpCode
                LEFT JOIN [server-sql].[${sapDb}].dbo.OCTG pag WITH (NOLOCK) ON pag.GroupNum = t8.GroupNum
                LEFT JOIN [server-sql].[${sapDb}].dbo.OSHP ship WITH (NOLOCK) ON ship.TrnspCode = t8.TrnspCode
                LEFT JOIN [server-sql].[${sapDb}].dbo.[@sucursal_ccosto] suc WITH (NOLOCK) ON suc.Name = t8.U_sucursal
                WHERE t0.TransactionType = 'DL'
                AND t0.DocNumSAP = @docNum
            `);

        if (ovResult.recordset.length > 0) {
            // Get detail lines
            const lines = await pool.request()
                .input('docNum', sql.Int, docNum)
                .query(`
                    SELECT
                        t0.InternIDProduct AS CodigoMaterial,
                        t4.ProductName AS NombreMaterial,
                        SUM(t0.OldQty - t0.NewQty) AS Cantidad
                    FROM [server-sql].[${lisaDb}].dbo.InventoryTransactionLog t0 WITH (NOLOCK)
                    LEFT JOIN [server-sql].[${lisaDb}].dbo.Product t4 WITH (NOLOCK) ON t4.IDProduct = t0.IDProduct
                    WHERE t0.TransactionType = 'DL'
                    AND t0.DocNumSAP = @docNum
                    GROUP BY t0.InternIDProduct, t4.ProductName
                    ORDER BY t0.InternIDProduct
                `);

            const h = ovResult.recordset[0];
            if (fueraDeTienda(h.CodAlmacen)) return res.status(403).json({ error: `El documento ${docNum} salió de otro almacén (${h.CodAlmacen || 'sin almacén'}).` });
            return res.json({
                tipo: 'OV',
                header: {
                    Fecha: h.FechaTransaccion,
                    CodigoCliente: h.CodigoCliente,
                    NombreCliente: h.NombreCliente,
                    NumeroDocumento: h.NumeroDocumento,
                    Direccion: (h.Direccion || '').replace(/\r/g, ' '),
                    Telefono: h.Telefono || '',
                    Vendedor: h.Vendedor,
                    FechaComprometida: h.FechaComprometida,
                    TipoPago: h.TipoPago,
                    TipoSalida: h.TipoSalida,
                    Observaciones: h.Observaciones,
                    CodAlmacen: h.CodAlmacen,
                    Almacen: h.Almacen,
                    Sucursal: h.Sucursal
                },
                lineas: lines.recordset.map(l => ({
                    CodigoMaterial: l.CodigoMaterial,
                    NombreMaterial: l.NombreMaterial,
                    Cantidad: l.Cantidad
                }))
            });
        }

        // 2) Try as TR (REQDEL transactions from OWTQ)
        const trResult = await pool.request()
            .input('docNum', sql.Int, docNum)
            .query(`
                SELECT DISTINCT
                    'TR' AS TipoDocumento,
                    t0.DocNumSAP AS NumeroDocumento,
                    t0.DateTimeTransaction AS FechaTransaccion,
                    t5.Code AS CodAlmacenOrigen,
                    t5.Name AS AlmacenOrigen,
                    tq.ToWhsCode AS CodAlmacenDestino,
                    whd.WhsName AS AlmacenDestino,
                    tq.Comments AS Observaciones,
                    tq.DocDate AS FechaDocumento,
                    slp.SlpName AS Solicitante
                FROM [server-sql].[${lisaDb}].dbo.InventoryTransactionLog t0 WITH (NOLOCK)
                LEFT JOIN [server-sql].[${lisaDb}].dbo.Product t4 WITH (NOLOCK) ON t4.IDProduct = t0.IDProduct
                LEFT JOIN [server-sql].[${lisaDb}].dbo.WareHouse t5 WITH (NOLOCK) ON t5.IDWareHouse = t0.IDWarehouse
                LEFT JOIN [server-sql].[${sapDb}].dbo.OWTQ tq WITH (NOLOCK) ON tq.DocNum = t0.DocNumSAP
                LEFT JOIN [server-sql].[${sapDb}].dbo.OWHS whd WITH (NOLOCK) ON whd.WhsCode = tq.ToWhsCode
                LEFT JOIN [server-sql].[${sapDb}].dbo.OSLP slp WITH (NOLOCK) ON slp.SlpCode = tq.SlpCode
                WHERE t0.TransactionType = 'REQDEL'
                AND t0.OldQty > t0.NewQty
                AND t0.DocNumSAP = @docNum
            `);

        if (trResult.recordset.length > 0) {
            const lines = await pool.request()
                .input('docNum', sql.Int, docNum)
                .query(`
                    SELECT
                        t0.InternIDProduct AS CodigoMaterial,
                        t4.ProductName AS NombreMaterial,
                        SUM(t0.OldQty - t0.NewQty) AS Cantidad
                    FROM [server-sql].[${lisaDb}].dbo.InventoryTransactionLog t0 WITH (NOLOCK)
                    LEFT JOIN [server-sql].[${lisaDb}].dbo.Product t4 WITH (NOLOCK) ON t4.IDProduct = t0.IDProduct
                    WHERE t0.TransactionType = 'REQDEL'
                    AND t0.OldQty > t0.NewQty
                    AND t0.DocNumSAP = @docNum
                    GROUP BY t0.InternIDProduct, t4.ProductName
                    ORDER BY t0.InternIDProduct
                `);

            const h = trResult.recordset[0];
            if (fueraDeTienda(h.CodAlmacenOrigen)) return res.status(403).json({ error: `El documento ${docNum} salió de otro almacén (${h.CodAlmacenOrigen || 'sin almacén'}).` });
            return res.json({
                tipo: 'TR',
                header: {
                    Fecha: h.FechaTransaccion,
                    CodigoCliente: '',
                    NombreCliente: h.AlmacenDestino || '',
                    NumeroDocumento: h.NumeroDocumento,
                    Direccion: h.AlmacenDestino || '',
                    Telefono: '',
                    Vendedor: h.Solicitante || '',
                    FechaComprometida: h.FechaDocumento,
                    TipoPago: '',
                    TipoSalida: 'TRASLADO',
                    Observaciones: h.Observaciones,
                    CodAlmacen: h.CodAlmacenOrigen,
                    Almacen: h.AlmacenOrigen,
                    Sucursal: h.AlmacenDestino || ''
                },
                lineas: lines.recordset.map(l => ({
                    CodigoMaterial: l.CodigoMaterial,
                    NombreMaterial: l.NombreMaterial,
                    Cantidad: l.Cantidad
                }))
            });
        }

        // 3) Not found as DL or REQDEL — try to find OV in SAP (maybe not dispatched yet)
        const sapOV = await pool.request()
            .input('docNum', sql.Int, docNum)
            .query(`
                SELECT TOP 1 t8.DocNum
                FROM [server-sql].[${sapDb}].dbo.ORDR t8 WITH (NOLOCK)
                WHERE t8.DocNum = @docNum
            `);

        if (sapOV.recordset.length > 0) {
            return res.status(404).json({
                error: 'El documento ' + docNum + ' existe como OV en SAP pero aún no tiene despacho (entrega) registrado en LISA.'
            });
        }

        const sapTR = await pool.request()
            .input('docNum', sql.Int, docNum)
            .query(`
                SELECT TOP 1 tq.DocNum
                FROM [server-sql].[${sapDb}].dbo.OWTQ tq WITH (NOLOCK)
                WHERE tq.DocNum = @docNum
            `);

        if (sapTR.recordset.length > 0) {
            return res.status(404).json({
                error: 'El documento ' + docNum + ' existe como Solicitud de Traslado en SAP pero aún no tiene envío registrado en LISA.'
            });
        }

        res.status(404).json({ error: 'No se encontró el documento ' + docNum + ' como OV ni como TR.' });
    } catch (err) {
        console.error('GET /api/pase-salida/buscar error:', err);
        res.status(500).json({ error: 'Error al buscar documento: ' + err.message });
    }
});

// List recent dispatches (DL + REQDEL) for a warehouse, for browsing
router.get('/pase-salida/recientes', requireSesionPase, async (req, res) => {
    try {
        const pool = getPool();
        const pais = req.query.pais || 'GT';
        if (!TODOS_LOS_PAISES.includes(pais)) return res.status(400).json({ error: 'País inválido' });
        const permitidos = await almacenesPase(pool, req.session.user, pais);
        let codAlmacen = req.query.almacen || '';
        if (permitidos) {
            if (!permitidos.length) return res.json([]);
            if (!permitidos.includes(codAlmacen)) codAlmacen = permitidos[0];
        }
        const lisaDb = getLisaDb(pais);
        const sapDb  = getSapDb(pais);

        let almacenFilter = '';
        if (codAlmacen) {
            almacenFilter = `AND t5.Code = @codAlmacen`;
        }

        const result = await pool.request()
            .input('codAlmacen', sql.VarChar(8), codAlmacen)
            .query(`
                SELECT TOP 50
                    t0.DocNumSAP AS NumeroDocumento,
                    CASE WHEN t0.TransactionType = 'DL' THEN 'OV' ELSE 'TR' END AS Tipo,
                    MAX(t0.DateTimeTransaction) AS Fecha,
                    MAX(t8.CardName) AS Cliente,
                    MAX(t5.Code) AS CodAlmacen,
                    MAX(t5.Name) AS Almacen,
                    MAX(ship.TrnspName) AS TipoSalida,
                    COUNT(DISTINCT t0.InternIDProduct) AS CantArticulos,
                    SUM(t0.OldQty - t0.NewQty) AS TotalPiezas
                FROM [server-sql].[${lisaDb}].dbo.InventoryTransactionLog t0 WITH (NOLOCK)
                LEFT JOIN [server-sql].[${lisaDb}].dbo.WareHouse t5 WITH (NOLOCK) ON t5.IDWareHouse = t0.IDWarehouse
                LEFT JOIN [server-sql].[${sapDb}].dbo.ORDR t8 WITH (NOLOCK) ON t8.DocNum = t0.DocNumSAP AND t0.TransactionType = 'DL'
                LEFT JOIN [server-sql].[${sapDb}].dbo.OSHP ship WITH (NOLOCK) ON ship.TrnspCode = t8.TrnspCode
                WHERE t0.TransactionType IN ('DL', 'REQDEL')
                AND t0.OldQty > t0.NewQty
                AND t0.DateTimeTransaction > DATEADD(HOUR, -4, GETDATE())
                ${almacenFilter}
                GROUP BY t0.DocNumSAP, t0.TransactionType
                ORDER BY MAX(t0.DateTimeTransaction) DESC
            `);

        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/pase-salida/recientes error:', err);
        res.status(500).json({ error: 'Error al obtener recientes: ' + err.message });
    }
});

// Get list of warehouses for filter dropdown
router.get('/pase-salida/almacenes', requireSesionPase, async (req, res) => {
    try {
        const pool = getPool();
        const pais = req.query.pais || 'GT';
        if (!TODOS_LOS_PAISES.includes(pais)) return res.status(400).json({ error: 'País inválido' });
        const sapDb = getSapDb(pais);
        const permitidos = await almacenesPase(pool, req.session.user, pais);
        if (permitidos) {
            if (!permitidos.length) return res.json([]);
            const r = await pool.request().input('id', sql.Int, req.session.user.id).input('pais', sql.NVarChar(20), pais).query(`
                SELECT c.Codigo AS Code, c.Nombre AS Name FROM UsuarioCentro uc
                JOIN CentroDistribucion c ON c.ID_Centro = uc.ID_Centro
                WHERE uc.ID_Usuario = @id AND c.Tipo = 'Tienda' AND ISNULL(c.Pais, 'GT') = @pais ORDER BY c.Codigo`);
            return res.json(r.recordset);
        }

        const result = await pool.request().query(`
            SELECT WhsCode AS Code, WhsName AS Name
            FROM [server-sql].[${sapDb}].dbo.OWHS WITH (NOLOCK)
            WHERE Inactive = 'N'
            ORDER BY WhsCode
        `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/pase-salida/almacenes error:', err);
        res.status(500).json({ error: 'Error al obtener almacenes' });
    }
});

module.exports = router;
