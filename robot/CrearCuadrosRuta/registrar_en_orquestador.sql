-- Registra CrearCuadrosRuta en el orquestador (base Orquestador): SP para lanzarlo desde el app, proceso, parámetros, assets y dependencias.
-- Idempotente. Queda en SIMULAR, con PROBAR_CONEXION=SI y SIN disparador. Aquí no van llaves: el asset SUPABASE_DEVOPFERCO (SECRETO) se crea
-- en el portal; si aún no existe, el script avisa y se vuelve a correr después.
SET NOCOUNT ON; SET XACT_ABORT ON; SET QUOTED_IDENTIFIER ON;
GO
-- Encola una corrida de un proceso (lo mismo que "Ejecutar" en el portal). Si ya hay una en cola devuelve esa; si hay una
-- corriendo encola la siguiente, porque la actual pudo leer la cola antes de que llegaran las filas nuevas.
CREATE OR ALTER PROCEDURE dbo.SP_Orq_Lanzar @Codigo VARCHAR(60), @SolicitadoPor NVARCHAR(100) AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @p INT = (SELECT ProcesoId FROM dbo.Orq_Proceso WHERE Codigo = @Codigo AND Activo = 1);
    IF @p IS NULL BEGIN RAISERROR('El proceso %s no existe o está inactivo en el orquestador.', 16, 1, @Codigo); RETURN; END;
    INSERT dbo.Orq_Ejecucion (ProcesoId, Origen, Estado, SolicitadoPor)
    SELECT @p, 'MANUAL', 'EN_COLA', @SolicitadoPor
    WHERE NOT EXISTS (SELECT 1 FROM dbo.Orq_Ejecucion WITH (UPDLOCK, HOLDLOCK) WHERE ProcesoId = @p AND Estado = 'EN_COLA');
    SELECT TOP 1 EjecucionId, Estado, FechaCola FROM dbo.Orq_Ejecucion WHERE ProcesoId = @p ORDER BY EjecucionId DESC;
END;
GO
BEGIN TRAN;
IF NOT EXISTS (SELECT 1 FROM dbo.Orq_Proceso WHERE Codigo = 'CREAR_CUADROS_RUTA')
    INSERT dbo.Orq_Proceso (Codigo, Nombre, Descripcion, Tipo, Definicion, Area, Responsable, TimeoutMin, UsuarioMod)
    VALUES ('CREAR_CUADROS_RUTA', N'Crear cuadros de ruta → SAP (GT, SV, HN, MX)',
            N'Reemplaza al robot de UiPath Planificacion_SAP_Z5Locales. Lee la cola rutas_staging (Supabase DevopFERCO), que llenan Cargar Rutas, el conector MCP y Power Automate, y crea un cuadro por ruta por DI-API en la empresa del país de cada fila. MODO=SIMULAR no escribe nada.',
            'EXE', N'{"comando":"C:\\Servicios\\CrearCuadrosRuta\\CrearCuadrosRuta.exe","argumentos":[]}',
            N'Logística / Planificación', N'Pedro Morales', 30, N'instalacion');
DECLARE @p INT = (SELECT ProcesoId FROM dbo.Orq_Proceso WHERE Codigo = 'CREAR_CUADROS_RUTA');

MERGE dbo.Orq_Parametro AS t USING (VALUES
 ('MODO', N'SIMULAR', N'SIMULAR = solo dice qué haría (no escribe en SAP ni en la cola). APLICAR = crea los cuadros.'),
 ('ROBOT_UIPATH_PAUSADO', N'NO', N'Candado: APLICAR solo corre si aquí dice SI. Ponlo en SI después de pausar Planificacion_SAP_Z5Locales en UiPath.'),
 ('PROBAR_CONEXION', N'SI', N'SI = solo conecta y desconecta de la empresa de cada país. NO = trabajo normal.'),
 ('SIMULAR_FILAS', N'', N'Solo en SIMULAR: JSON con filas de prueba en vez de leer la cola. Vacío = lee la cola.'),
 ('SUPABASE_URL', N'https://bxlmxedecchderpzkqyg.supabase.co', N'Proyecto DevopFERCO (tabla rutas_staging).'),
 ('SAP_SERVER', N'server-sql.ferco.com.gt', N'Servidor SQL de SAP (PRD).'),
 ('SAP_SLD', N'https://server-sapbo.ferco.com.gt:40000', N'Servidor de licencias (SLD).'),
 ('SAP_DBTYPE', N'dst_MSSQL2014', N'Tipo de servidor para la DI-API.'),
 ('SAP_COMPANYDB_GT', N'SBOFERCO', N'Empresa de Guatemala. Vacío = país apagado (sus rutas quedan en error).'),
 ('SAP_COMPANYDB_SV', N'SBOINTERGRES', N'Empresa de El Salvador.'),
 ('SAP_COMPANYDB_HN', N'SBOPYM', N'Empresa de Honduras.'),
 ('SAP_COMPANYDB_MX', N'SBOMCP', N'Empresa de México.'),
 ('CUADRO_TIPO_GT', N'02', N'U_Tipo de los cuadros nuevos: 01 Media Milla, 02 Última Milla.'),
 ('CUADRO_ESTADO_GT', N'02', N'U_ESTADO de los cuadros nuevos: 01 En Revisión, 02 Planificado.'),
 ('CUADRO_TIPO_SV', N'02', N'U_Tipo de los cuadros nuevos: 01 Media Milla, 02 Última Milla.'),
 ('CUADRO_ESTADO_SV', N'02', N'U_ESTADO de los cuadros nuevos: 01 En Revisión, 02 Planificado.'),
 ('CUADRO_TIPO_HN', N'02', N'U_Tipo de los cuadros nuevos: 01 Media Milla, 02 Última Milla.'),
 ('CUADRO_ESTADO_HN', N'02', N'U_ESTADO de los cuadros nuevos: 01 En Revisión, 02 Planificado.'),
 ('CUADRO_TIPO_MX', N'02', N'U_Tipo de los cuadros nuevos: 01 Media Milla, 02 Última Milla.'),
 ('CUADRO_ESTADO_MX', N'02', N'U_ESTADO de los cuadros nuevos: 01 En Revisión, 02 Planificado.')
) AS s (Clave, Valor, Descripcion) ON t.ProcesoId = @p AND t.Clave = s.Clave
WHEN NOT MATCHED THEN INSERT (ProcesoId, Clave, Valor, Descripcion, UsuarioMod) VALUES (@p, s.Clave, s.Valor, s.Descripcion, N'instalacion');

INSERT dbo.Orq_ProcesoAsset (ProcesoId, AssetId, Variable)
SELECT @p, a.AssetId, v.Variable
FROM (VALUES ('SUPABASE_DEVOPFERCO','SUPABASE_KEY'), ('SAP_DB_LOGIN','SAPDB'), ('SAP_B1_INTEGRACION','SAPB1')) v (Nombre, Variable)
JOIN dbo.Orq_Asset a ON a.Nombre = v.Nombre
WHERE NOT EXISTS (SELECT 1 FROM dbo.Orq_ProcesoAsset x WHERE x.ProcesoId = @p AND x.Variable = v.Variable);

IF NOT EXISTS (SELECT 1 FROM dbo.Orq_Dependencia WHERE ProcesoId = @p)
    INSERT dbo.Orq_Dependencia (ProcesoId, Tipo, Nombre, Acceso, Critico, Detalle) VALUES
    (@p, 'API', N'Supabase DevopFERCO — public.rutas_staging', 'AMBOS', 1, N'Lee pendientes; marca completado (con el número de cuadro) o error'),
    (@p, 'SISTEMA', N'SAP Business One DI-API 9.3 (64 bits) — UDO Cuadro_ruta', 'AMBOS', 1, N'SBOFERCO, SBOINTERGRES, SBOPYM y SBOMCP; una licencia B1 a la vez y solo cuando hay rutas'),
    (@p, 'SISTEMA', N'Servidor de licencias SAP (SLD)', 'LEE', 1, NULL),
    (@p, 'PROCESO', N'Robot UiPath Planificacion_SAP_Z5Locales', NULL, 1, N'Hace lo mismo: no pueden estar activos los dos a la vez');
COMMIT;
IF NOT EXISTS (SELECT 1 FROM dbo.Orq_Asset WHERE Nombre = 'SUPABASE_DEVOPFERCO' AND Tipo = 'SECRETO')
    PRINT 'FALTA: crear en el portal el asset SUPABASE_DEVOPFERCO (SECRETO) y volver a correr este script para asociarlo.';
SELECT ProcesoId, Codigo, Activo FROM dbo.Orq_Proceso WHERE ProcesoId = @p;
SELECT Clave, Valor FROM dbo.Orq_Parametro WHERE ProcesoId = @p;
SELECT pa.Variable, a.Nombre FROM dbo.Orq_ProcesoAsset pa JOIN dbo.Orq_Asset a ON a.AssetId = pa.AssetId WHERE pa.ProcesoId = @p;
