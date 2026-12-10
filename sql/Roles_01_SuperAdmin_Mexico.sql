-- ============================================================
-- Roles por país + centros de México
--
-- 1) SuperAdmin: ve todos los países y todos los centros (TI).
--    Admin: todos los módulos, pero solo en los países de UsuarioPais.
--    Supervisor: como siempre (sus centros asignados).
-- 2) Centros de México (SAP SBOMCP / Lisa LISA_SBOMCP): las bodegas con entregas en SAP
--    en los últimos 30 días (al 2026-12-10). CEDIS: Perisur y Santa Clara; el resto, tiendas
--    (en pases de salida, un usuario solo con tiendas ve solo las suyas, como en Guatemala).
--    Fuera: 008 Entrega Directa, 035 CEDI Muestras, 052 Consignación Daltile, 099 Mermas.
--
-- ORDEN: desplegar PRIMERO el código (commit de este cambio) y luego correr este script.
-- Con el código viejo, los SuperAdmin perderían el acceso de Admin.
-- Idempotente. No toca SAP ni Lisa.
-- ============================================================
SET NOCOUNT ON;
SET XACT_ABORT ON;
GO

-- 1) Países de cada Admin
IF OBJECT_ID('dbo.UsuarioPais') IS NULL
    CREATE TABLE dbo.UsuarioPais (
        ID_Usuario INT          NOT NULL REFERENCES dbo.Usuario (ID_Usuario),
        Pais       NVARCHAR(20) NOT NULL,   -- GT | SV | HN | MX (config/paises.js)
        CONSTRAINT PK_UsuarioPais PRIMARY KEY (ID_Usuario, Pais)
    );
GO

BEGIN TRAN;
UPDATE dbo.Usuario SET Rol = 'SuperAdmin'
WHERE Rol = 'Admin' AND NombreUsuario IN ('admin', 'admin_dml', 'LuisGrajeda', 'Pruebas', 'RContreras', 'GabrielGonzalez');
PRINT 'SuperAdmin: ' + CAST(@@ROWCOUNT AS VARCHAR(10));

DECLARE @p TABLE (Usuario NVARCHAR(100), Pais NVARCHAR(20));
INSERT INTO @p VALUES ('MarcoAguilar', 'GT'), ('FEscobar', 'GT'), ('RRodriguez', 'SV');
INSERT INTO dbo.UsuarioPais (ID_Usuario, Pais)
SELECT u.ID_Usuario, p.Pais COLLATE DATABASE_DEFAULT FROM @p p JOIN dbo.Usuario u ON u.NombreUsuario = p.Usuario COLLATE DATABASE_DEFAULT
WHERE NOT EXISTS (SELECT 1 FROM dbo.UsuarioPais x WHERE x.ID_Usuario = u.ID_Usuario AND x.Pais = p.Pais COLLATE DATABASE_DEFAULT);
PRINT 'Países de Admin: ' + CAST(@@ROWCOUNT AS VARCHAR(10));
COMMIT;
GO

-- 2) Centros de México
DECLARE @c TABLE (Codigo VARCHAR(10), Nombre NVARCHAR(200), Tipo NVARCHAR(20));
INSERT INTO @c (Codigo, Nombre, Tipo) VALUES
    ('01', N'.001 CEDIS Perisur', 'CEDI'),
    ('62', N'.062 CEDIS Santa Clara', 'CEDI'),
    ('20', N'020 - Dragones', 'Tienda'),
    ('22', N'022 - 60 Norte', 'Tienda'),
    ('26', N'026 - Angolo', 'Tienda'),
    ('37', N'037 - Canek', 'Tienda'),
    ('39', N'039 - Cancun', 'Tienda'),
    ('41', N'041 - Tuxtla 5a Norte', 'Tienda'),
    ('43', N'043 - MCP Tizimin', 'Tienda'),
    ('49', N'049 - Taxqueña', 'Tienda'),
    ('50', N'050 - Campestre', 'Tienda'),
    ('51', N'051 - Taxqueña2', 'Tienda'),
    ('53', N'053 - La Carpa', 'Tienda'),
    ('55', N'055 - Xochimilco', 'Tienda'),
    ('57', N'057 - Riviera', 'Tienda'),
    ('58', N'058 - Eje 8', 'Tienda'),
    ('59', N'059 - Ermita', 'Tienda'),
    ('60', N'060 - Observatorio', 'Tienda'),
    ('63', N'063 - Central 1', 'Tienda'),
    ('64', N'064 - Central 4', 'Tienda'),
    ('65', N'065 - Neza 1', 'Tienda'),
    ('66', N'066 - Neza 2', 'Tienda'),
    ('67', N'067 - Tultitlán', 'Tienda'),
    ('68', N'068 - Satélite', 'Tienda'),
    ('69', N'069 - León', 'Tienda'),
    ('71', N'071 - Villa Insurgentes', 'Tienda'),
    ('72', N'072 - Niños Héroes', 'Tienda'),
    ('73', N'073 - Puebla', 'Tienda'),
    ('74', N'074 - Pisos de Chihuahua', 'Tienda'),
    ('75', N'075 - Belisario', 'Tienda'),
    ('79', N'079 - PYRE', 'Tienda'),
    ('80', N'080 - 23 Poniente', 'Tienda'),
    ('81', N'081 - Apizaco', 'Tienda'),
    ('82', N'082 - Allende', 'Tienda'),
    ('83', N'083 - Alemán', 'Tienda'),
    ('84', N'084 - Bolívar', 'Tienda'),
    ('85', N'085 - Aeropuerto', 'Tienda'),
    ('87', N'087 - Hidalgo', 'Tienda'),
    ('88', N'088 - Texcoco', 'Tienda'),
    ('89', N'089 - Tecamac', 'Tienda'),
    ('90', N'090 - DC', 'Tienda'),
    ('92', N'092 - Xotepingo', 'Tienda'),
    ('93', N'093 - San Antonio', 'Tienda'),
    ('95', N'095 - Torres Landa', 'Tienda'),
    ('101', N'101 - Texcoco 2', 'Tienda');
INSERT INTO dbo.CentroDistribucion (Nombre, Pais, Codigo, Modo, Tipo, Activo)
SELECT c.Nombre, 'MX', c.Codigo, 'order', c.Tipo, 1 FROM @c c
WHERE NOT EXISTS (SELECT 1 FROM dbo.CentroDistribucion x WHERE x.Pais = 'MX' AND x.Codigo = c.Codigo COLLATE DATABASE_DEFAULT);
PRINT 'Centros de México creados: ' + CAST(@@ROWCOUNT AS VARCHAR(10));
GO

SELECT NombreUsuario, Rol, ISNULL((SELECT STUFF((SELECT ',' + Pais FROM dbo.UsuarioPais p WHERE p.ID_Usuario = u.ID_Usuario FOR XML PATH('')), 1, 1, '')), '') AS Paises
FROM dbo.Usuario u WHERE Rol IN ('Admin', 'SuperAdmin') AND Activo = 1 ORDER BY Rol, NombreUsuario;
SELECT Tipo, COUNT(*) AS Centros FROM dbo.CentroDistribucion WHERE Pais = 'MX' GROUP BY Tipo;
