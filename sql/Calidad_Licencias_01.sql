-- ============================================================
-- Calidad — auditoría ciega por licencia (tarima). Fase inicial: solo estadística.
--
-- El auditor escanea o escribe una licencia de Lisa, cuenta lo que hay en la tarima
-- línea por línea (SKU o descripción, desde DW_VENTA.dbo.DIM_ARTICULOS) y guarda.
-- Al guardar, el app compara contra lo que Lisa dice que tiene la licencia y deja
-- una foto (esperado vs. contado) por línea. No bloquea nada ni escribe a Lisa/SAP.
--
-- Idempotente: se puede correr más de una vez. Va ANTES de desplegar el código
-- (el módulo responde "falta correr el SQL" mientras las tablas no existan).
-- ============================================================
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('dbo.CalidadAuditoriaLicencia', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.CalidadAuditoriaLicencia (
        ID_Auditoria        INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_CalidadAuditoriaLicencia PRIMARY KEY,
        Licencia            NVARCHAR(60)  NOT NULL,
        IDLocationLisa      INT           NULL,
        ID_Centro           INT           NULL,
        Pais                NVARCHAR(5)   NOT NULL,
        Documentos          NVARCHAR(400) NULL,   -- OV/TR que Lisa pickeó en la licencia (separadas por coma)
        RouteNumber         INT           NULL,   -- cuadro del app donde está el documento, si lo hay
        FuenteEsperado      NVARCHAR(20)  NOT NULL,  -- 'Inventario' (lo que hay hoy en Lisa) | 'Historial' (ya despachada: lo pickeado)
        LineasEsperadas     INT           NOT NULL,
        LineasContadas      INT           NOT NULL,
        LineasCorrectas     INT           NOT NULL,
        LineasFaltante      INT           NOT NULL,
        LineasSobrante      INT           NOT NULL,
        LineasNoEsperadas   INT           NOT NULL,  -- contadas que Lisa no tiene en la licencia (producto cruzado)
        UnidadesEsperadas   DECIMAL(19,6) NOT NULL,
        UnidadesContadas    DECIMAL(19,6) NOT NULL,
        Intento             INT           NOT NULL CONSTRAINT DF_CalidadAud_Intento DEFAULT (1),  -- 1 = primera auditoría de la licencia (la única ciega de verdad)
        Resultado           NVARCHAR(20)  NOT NULL CONSTRAINT CK_CalidadAud_Resultado CHECK (Resultado IN ('Correcto', 'Con diferencias')),
        ID_Usuario          INT           NULL,
        Auditor             NVARCHAR(120) NULL,
        FechaInicio         DATETIME      NULL,   -- cuando se escaneó la licencia (hora del servidor menos lo que tardó el conteo)
        Fecha               DATETIME      NOT NULL CONSTRAINT DF_CalidadAud_Fecha DEFAULT (GETDATE())
    );
    CREATE INDEX IX_CalidadAud_Centro_Fecha ON dbo.CalidadAuditoriaLicencia (ID_Centro, Fecha DESC);
    CREATE INDEX IX_CalidadAud_Licencia ON dbo.CalidadAuditoriaLicencia (Licencia, Pais);
END
GO

IF OBJECT_ID('dbo.CalidadAuditoriaLinea', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.CalidadAuditoriaLinea (
        ID_Linea      INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_CalidadAuditoriaLinea PRIMARY KEY,
        ID_Auditoria  INT           NOT NULL CONSTRAINT FK_CalidadLinea_Aud REFERENCES dbo.CalidadAuditoriaLicencia (ID_Auditoria),
        ItemCode      NVARCHAR(50)  NOT NULL,
        Descripcion   NVARCHAR(200) NULL,
        Esperado      DECIMAL(19,6) NOT NULL,
        Contado       DECIMAL(19,6) NOT NULL,
        Estado        NVARCHAR(20)  NOT NULL CONSTRAINT CK_CalidadLinea_Estado CHECK (Estado IN ('Correcto', 'Faltante', 'Sobrante', 'No esperado'))
    );
    CREATE INDEX IX_CalidadLinea_Aud ON dbo.CalidadAuditoriaLinea (ID_Auditoria);
END
GO

-- Verificación
SELECT 'CalidadAuditoriaLicencia' AS Tabla, COUNT(*) AS Filas FROM dbo.CalidadAuditoriaLicencia
UNION ALL SELECT 'CalidadAuditoriaLinea', COUNT(*) FROM dbo.CalidadAuditoriaLinea;
GO
