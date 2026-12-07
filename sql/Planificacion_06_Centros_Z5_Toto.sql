-- Conector "Ferco Planificación": habilita CEDI Zona 5 (01) y CEDI Toto (67) con alcance "backlog".
-- Idempotente y aditivo. Correr en SERVER-APPS-TAB, base Picking_Management.
--
-- Alcance "backlog" (lo decide middleware/bearer.js):
--   centro con ConfigCamion y SIN ConfigPlanDiario → backlog sin cuadro, detalle de documento,
--   validar plan y crear cuadros (staging + robot). Cola, capacidad, orden del día, prioridades y
--   edición de cuadros siguen solo en el HUB (ConfigPlanDiario), porque Zona 5 pickea en modo por
--   producto (RoutePlan) y Toto no tiene cuadros en el app.
-- El snapshot del backlog (server.js, cada 15 min) corre para todo centro con ConfigCamion o ConfigPlanDiario:
--   ~2 s por centro con el SP de Planificacion_02 actualizado (correrlo antes que este script).
--
-- CEDI Toto no existía en CentroDistribucion. Se crea como GT / '67' / Modo 'order':
--   * El '67' también es Nejapa (SV). Todo lo que busca centros lo hace por ID o por Pais+Codigo
--     (SP_DetectaNuevasOrdenRutas filtra Pais='GT' AND Codigo='138'; DW_VENTA.v_Picking cruza
--     Codigo con Modo='product'), así que no se cruzan.
--   * Modo 'order' para que, si alguien entra al app con este centro, vea su cola vacía (OrderRoutePlan
--     filtra por ID_Centro) y no los cuadros de Zona 5 (RoutePlan no filtra por centro).
--   * Ningún proceso ingesta cuadros de Toto al app: SP_DetectaNuevasOrdenRutas no lo incluye.
--   * Los Admin verán "CEDI Toto" en su selector de centro.
SET NOCOUNT ON;

IF NOT EXISTS (SELECT 1 FROM dbo.CentroDistribucion WHERE Pais = 'GT' AND Codigo = '67')
    INSERT INTO dbo.CentroDistribucion (Nombre, Pais, Codigo, Modo) VALUES ('.067 CEDI Toto', 'GT', '67', 'order');
GO

DECLARE @z5 INT = (SELECT ID_Centro FROM dbo.CentroDistribucion WHERE Pais = 'GT' AND Codigo = '01');
DECLARE @toto INT = (SELECT ID_Centro FROM dbo.CentroDistribucion WHERE Pais = 'GT' AND Codigo = '67');
IF @z5 IS NULL OR @toto IS NULL BEGIN RAISERROR('No encontré Zona 5 (GT/01) o Toto (GT/67) en CentroDistribucion', 16, 1); RETURN; END

-- Camiones: los tamaños que cada almacén usó en SAP en los últimos 60 días. Carga útil con el
-- 95 % exacto de la nominal (mismo criterio que el HUB). Máximo de paradas = percentil 90 de paradas
-- (clientes distintos / tiendas destino) por cuadro de ese tamaño en ese almacén, mínimo 5.
-- Ningún camión limitado a un solo cliente. VALORES INICIALES: confirmarlos con cada CEDI.
--                                                                   p90 paradas Z5 | Toto
DECLARE @cam TABLE (Centro INT, Tipo VARCHAR(10), Kg INT, Paradas INT);
INSERT INTO @cam VALUES
    (@z5,   '1.5T',  1425,  6),   --  6 (352 cuadros)
    (@z5,   '3.5T',  3325,  7),   --  7 (316)
    (@z5,   '5T',    4750,  6),   --  6 (108)
    (@z5,   '6T',    5700,  5),   --  2 (3)
    (@z5,   '8T',    7600,  9),   --  9 (26)
    (@z5,   '10T',   9500, 16),   -- 16 (47)
    (@z5,   '12T',  11400,  5),   --  4 (12)
    (@z5,   '22T',  20900, 19),   -- 19 (7)
    (@toto, '1.5T',  1425, 14),   -- 14 (29)
    (@toto, '3.5T',  3325, 10),   -- 10 (89)
    (@toto, '5T',    4750,  9),   --  9 (158)
    (@toto, '8T',    7600, 10),   -- 10 (113)
    (@toto, '10T',   9500,  8),   --  8 (61)
    (@toto, '12T',  11400,  6),   --  6 (69)
    (@toto, '15T',  14250,  8),   --  8 (20)
    (@toto, '22T',  20900,  5);   --  3 (2)
INSERT INTO dbo.ConfigCamion (ID_Centro, Tipo, CapacidadKg, MaxParadas, SoloClienteUnico)
SELECT c.Centro, c.Tipo, c.Kg, c.Paradas, 0 FROM @cam c
WHERE NOT EXISTS (SELECT 1 FROM dbo.ConfigCamion k WHERE k.ID_Centro = c.Centro AND k.Tipo = c.Tipo);

-- NO se crea ConfigPlanDiario para estos centros: esa fila es la que habilita el alcance completo.
SELECT c.ID_Centro, c.Nombre, c.Pais, c.Codigo, c.Modo,
       CASE WHEN EXISTS (SELECT 1 FROM dbo.ConfigPlanDiario d WHERE d.ID_Centro = c.ID_Centro) THEN 'completo'
            WHEN EXISTS (SELECT 1 FROM dbo.ConfigCamion k WHERE k.ID_Centro = c.ID_Centro) THEN 'backlog' ELSE 'ninguno' END AS AlcanceConector,
       (SELECT COUNT(*) FROM dbo.ConfigCamion k WHERE k.ID_Centro = c.ID_Centro) AS Camiones
FROM dbo.CentroDistribucion c ORDER BY c.ID_Centro;
GO
PRINT 'Planificacion_06 OK: Zona 5 y CEDI Toto con alcance backlog';

-- Reversa (si hiciera falta):
--   DELETE FROM dbo.ConfigCamion WHERE ID_Centro IN (SELECT ID_Centro FROM dbo.CentroDistribucion WHERE Pais='GT' AND Codigo IN ('01','67'));
--   DELETE FROM dbo.PlanBacklogSnapshot WHERE ID_Centro IN (SELECT ID_Centro FROM dbo.CentroDistribucion WHERE Pais='GT' AND Codigo IN ('01','67'));
--   (el centro Toto puede quedarse: sin ConfigCamion el conector lo trata como "ninguno")
