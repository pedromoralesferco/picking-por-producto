-- ============================================================
-- Rutas Locales → SAP por la misma cola y la misma función del Sync de cuadros
--
-- Al finalizar una ruta, el app deja una orden CREATE en CuadroEdicionCola (RouteNumber = -1000000000 - ID_Ruta).
-- SyncEdicionesCuadro la crea como cualquier complemento: lee vw_ComplementoLineas y cierra con SP_RemapComplemento.
--   vw_ComplementoLineas   se le suman las rutas locales y sus columnas de transporte (NULL en el HUB)
--   SP_RemapComplemento    para una ruta local, guarda el DocNum en RutaLocal.CuadroDocNum (Estado = 'Cuadro')
-- Partes del HUB: iguales a lo que había en producción el 2026-12-15.
--
-- Orden: 1) este script  2) SyncEdicionesCuadro nuevo  3) app (empieza a encolar)  4) RutasLocales_05_EncolarFinalizadas.sql
-- Idempotente. No escribe en SAP ni en Lisa.
-- ============================================================
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO
CREATE OR ALTER VIEW dbo.vw_ComplementoLineas AS
SELECT
    orp.RouteNumber,                       -- negativo provisional
    orp.RouteName       AS NombreRuta,
    orp.AlmacenOrigen,
    opm.OV_Number,
    opm.DocType,
    ISNULL(opm.PesoTotal, 0) AS Peso,
    orp.FechaPlanDespacho AS FechaEntrega,
    -- U_Codigo_Cliente guarda el NOMBRE del cliente (como en los cuadros reales).
    CASE WHEN opm.DocType = 'OV' THEN (SELECT TOP 1 oc.CardName FROM [server-sql].sboferco.dbo.ORDR o WITH (NOLOCK) LEFT JOIN [server-sql].sboferco.dbo.OCRD oc WITH (NOLOCK) ON oc.CardCode = o.CardCode WHERE o.DocNum = TRY_CAST(opm.OV_Number AS INT))
         WHEN opm.DocType IN ('TR','RESURTIDO') THEN (SELECT TOP 1 oc.CardName FROM [server-sql].sboferco.dbo.OWTQ q WITH (NOLOCK) LEFT JOIN [server-sql].sboferco.dbo.OCRD oc WITH (NOLOCK) ON oc.CardCode = q.CardCode WHERE q.DocNum = TRY_CAST(opm.OV_Number AS INT))
    END AS CodigoCliente,
    CASE WHEN opm.DocType = 'OV' THEN (SELECT TOP 1 LEFT(o.Comments, 250) FROM [server-sql].sboferco.dbo.ORDR o WITH (NOLOCK) WHERE o.DocNum = TRY_CAST(opm.OV_Number AS INT))
         WHEN opm.DocType IN ('TR','RESURTIDO') THEN (SELECT TOP 1 LEFT(q.Comments, 250) FROM [server-sql].sboferco.dbo.OWTQ q WITH (NOLOCK) WHERE q.DocNum = TRY_CAST(opm.OV_Number AS INT))
    END AS Comentario,
    CASE WHEN opm.DocType = 'OV' THEN (SELECT TOP 1 LEFT(ISNULL(o.Address2, oc.Address), 200) FROM [server-sql].sboferco.dbo.ORDR o WITH (NOLOCK) LEFT JOIN [server-sql].sboferco.dbo.OCRD oc WITH (NOLOCK) ON oc.CardCode = o.CardCode WHERE o.DocNum = TRY_CAST(opm.OV_Number AS INT))
         WHEN opm.DocType IN ('TR','RESURTIDO') THEN (SELECT TOP 1 w.WhsName FROM [server-sql].sboferco.dbo.OWTQ q WITH (NOLOCK) LEFT JOIN [server-sql].sboferco.dbo.OWHS w WITH (NOLOCK) ON w.WhsCode = q.ToWhsCode WHERE q.DocNum = TRY_CAST(opm.OV_Number AS INT))
    END AS Direccion,
    CASE WHEN opm.DocType = 'OV' THEN (SELECT TOP 1 s.SlpName FROM [server-sql].sboferco.dbo.ORDR o WITH (NOLOCK) LEFT JOIN [server-sql].sboferco.dbo.OSLP s WITH (NOLOCK) ON s.SlpCode = o.SlpCode WHERE o.DocNum = TRY_CAST(opm.OV_Number AS INT))
         ELSE NULL END AS Asesor,
    COALESCE(
        CAST((SELECT TOP 1 d.U_Centro_Costo FROM [server-sql].sboferco.dbo.[@CUADRO_RUTA_D] d WITH (NOLOCK)
                WHERE d.U_No_OV COLLATE DATABASE_DEFAULT = opm.OV_Number COLLATE DATABASE_DEFAULT
                  AND d.U_Tipo_Documento = opm.DocType AND d.U_Centro_Costo IS NOT NULL) AS NVARCHAR(20)),
        CASE WHEN opm.DocType = 'OV' THEN CAST((SELECT TOP 1 sc.U_CCosto FROM [server-sql].sboferco.dbo.ORDR o WITH (NOLOCK)
                JOIN [server-sql].sboferco.dbo.[@SUCURSAL_CCOSTO] sc WITH (NOLOCK) ON sc.Name COLLATE DATABASE_DEFAULT = o.U_sucursal COLLATE DATABASE_DEFAULT
                WHERE o.DocNum = TRY_CAST(opm.OV_Number AS INT)) AS NVARCHAR(20)) END
    ) AS CentroCosto,
    -- Solo las rutas locales traen esto; en los cuadros del HUB va NULL y el Sync no lo toca.
    CAST(NULL AS NVARCHAR(15)) AS Correlativo, CAST(NULL AS NVARCHAR(10)) AS EstadoCuadro, CAST(NULL AS NVARCHAR(10)) AS Placa,
    CAST(NULL AS NVARCHAR(50)) AS Piloto, CAST(NULL AS NVARCHAR(10)) AS ProveedorCodigo, CAST(NULL AS NVARCHAR(100)) AS ProveedorNombre,
    CAST(NULL AS DECIMAL(18,2)) AS Capacidad, CAST(NULL AS INT) AS Orden
FROM dbo.OrderRoutePlan orp
INNER JOIN dbo.OrderPickingManagement opm ON opm.ID_RoutePlan = orp.ID_RoutePlan
WHERE orp.EsComplemento = 1 AND orp.CreacionPendienteSync = 1 AND opm.NoDespachada = 0

UNION ALL

-- Rutas locales finalizadas por las tiendas. RouteNumber = -1000000000 - ID_Ruta (no choca con los provisionales del HUB: -1, -2…).
SELECT
    -1000000000 - r.ID_Ruta,
    LEFT(r.Codigo + ISNULL(' - ' + NULLIF(LTRIM(RTRIM(r.Nombre)), ''), ''), 75),
    r.WhsCode,
    CAST(p.OV AS NVARCHAR(50)),
    N'OV',
    ISNULL(p.Kg, 0),
    COALESCE(r.FechaPlan, CAST(r.FechaFinalizacion AS DATE)),
    LEFT(ISNULL(o.CardName COLLATE DATABASE_DEFAULT, p.Cliente), 110),
    LEFT(CAST(o.Comments AS NVARCHAR(400)), 250) COLLATE DATABASE_DEFAULT,
    LEFT(CAST(o.Address2 AS NVARCHAR(400)), 200) COLLATE DATABASE_DEFAULT,
    s.SlpName COLLATE DATABASE_DEFAULT,
    CAST(cc.U_CCosto AS NVARCHAR(20)) COLLATE DATABASE_DEFAULT,
    r.Codigo,
    N'03',                                    -- Envío: la ruta se finaliza con placa y piloto
    -- La placa como está en @CAMIONES (SAP la exige, CR-1005). Si no está, va la escrita y SAP la rechaza con su mensaje.
    LEFT(ISNULL(cam.Placa COLLATE DATABASE_DEFAULT, UPPER(REPLACE(REPLACE(r.Placa, ' ', ''), '-', ''))), 10),
    r.Piloto, r.ProveedorCodigo, r.ProveedorNombre,
    cam.Capacidad,                            -- toneladas, de @CAMIONES: la usa el cálculo del flete
    p.Orden
FROM dbo.RutaLocal r
INNER JOIN dbo.RutaLocalPedido p ON p.ID_Ruta = r.ID_Ruta AND p.FechaQuitado IS NULL
LEFT JOIN [server-sql].sboferco.dbo.ORDR o WITH (NOLOCK) ON o.DocNum = p.OV AND o.CANCELED = 'N'
LEFT JOIN [server-sql].sboferco.dbo.OSLP s WITH (NOLOCK) ON s.SlpCode = o.SlpCode
OUTER APPLY (SELECT TOP 1 x.U_CCosto FROM [server-sql].sboferco.dbo.[@SUCURSAL_CCOSTO] x WITH (NOLOCK)
             WHERE x.Name COLLATE DATABASE_DEFAULT = o.U_sucursal COLLATE DATABASE_DEFAULT) cc
OUTER APPLY (SELECT TOP 1 c.U_Camion AS Placa, c.U_Capacidad AS Capacidad FROM [server-sql].sboferco.dbo.[@CAMIONES] c WITH (NOLOCK)
             WHERE UPPER(REPLACE(REPLACE(c.U_Camion, ' ', ''), '-', '')) COLLATE DATABASE_DEFAULT = UPPER(REPLACE(REPLACE(r.Placa, ' ', ''), '-', '')) COLLATE DATABASE_DEFAULT
             ORDER BY CASE WHEN c.U_CardCode COLLATE DATABASE_DEFAULT = r.ProveedorCodigo COLLATE DATABASE_DEFAULT THEN 0 ELSE 1 END, c.Code) cam
WHERE r.Estado = 'Finalizada' AND r.CuadroDocNum IS NULL;
GO
CREATE OR ALTER PROCEDURE [dbo].[SP_RemapComplemento]
    @Prov       INT,   -- RouteNumber provisional (negativo)
    @RealDocNum INT    -- DocNum real asignado por SAP
AS
BEGIN
    SET NOCOUNT ON;
    IF @Prov >= 0 OR @RealDocNum IS NULL OR @RealDocNum <= 0
    BEGIN RAISERROR('Parámetros inválidos (Prov debe ser negativo, RealDocNum positivo).', 16, 1); RETURN; END

    -- Ruta local de una tienda (-1000000000 - ID_Ruta): no está en OrderRoutePlan. Solo se guarda su número de cuadro y se cierra la orden.
    IF @Prov <= -1000000000
    BEGIN
        UPDATE dbo.RutaLocal SET Estado = 'Cuadro', CuadroDocNum = @RealDocNum WHERE ID_Ruta = -1000000000 - @Prov AND Estado = 'Finalizada';
        UPDATE dbo.CuadroEdicionCola SET Estado = 'cerrado', Error = NULL, FechaSync = GETDATE() WHERE RouteNumber = @Prov AND Accion = 'CREATE' AND Estado <> 'cerrado';
        RETURN;
    END

    BEGIN TRY
        BEGIN TRAN;

        -- Race con la ingesta: si ya creó un ORP para el DocNum real, lo quitamos
        -- para conservar NUESTRO cuadro provisional (que trae el avance movido).
        IF EXISTS (SELECT 1 FROM dbo.OrderRoutePlan WHERE RouteNumber = @RealDocNum AND ISNULL(EsComplemento,0) = 0)
        BEGIN
            DELETE t FROM dbo.OrderPickingTask t
              INNER JOIN dbo.OrderPickingManagement o ON o.ID_OrderPicking = t.ID_OrderPicking
              INNER JOIN dbo.OrderRoutePlan r ON r.ID_RoutePlan = o.ID_RoutePlan
              WHERE r.RouteNumber = @RealDocNum AND ISNULL(r.EsComplemento,0) = 0;
            DELETE o FROM dbo.OrderPickingManagement o
              INNER JOIN dbo.OrderRoutePlan r ON r.ID_RoutePlan = o.ID_RoutePlan
              WHERE r.RouteNumber = @RealDocNum AND ISNULL(r.EsComplemento,0) = 0;
            DELETE FROM dbo.OrderRoutePlan WHERE RouteNumber = @RealDocNum AND ISNULL(EsComplemento,0) = 0;
        END

        -- Renombrar el provisional → real
        UPDATE dbo.OrderPickingManagement SET RouteNumber = @RealDocNum, PendienteSync = 0 WHERE RouteNumber = @Prov;
        UPDATE dbo.OrderPickingTask       SET RouteNumber = @RealDocNum WHERE RouteNumber = @Prov;
        UPDATE dbo.OrderRoutePlan         SET RouteNumber = @RealDocNum, CreacionPendienteSync = 0 WHERE RouteNumber = @Prov AND EsComplemento = 1;
        -- Remapear referencias en el outbox y cerrar la orden CREATE
        UPDATE dbo.CuadroEdicionCola SET RouteNumber = @RealDocNum WHERE RouteNumber = @Prov;
        UPDATE dbo.CuadroEdicionCola SET Estado = 'cerrado', FechaSync = GETDATE()
            WHERE RouteNumber = @RealDocNum AND Accion = 'CREATE' AND Estado <> 'cerrado';

        COMMIT;
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK;
        DECLARE @em NVARCHAR(2000) = ERROR_MESSAGE();
        RAISERROR(@em, 16, 1);
    END CATCH
END;
GO
