// SyncEdicionesCuadro — versión sin UiPath del robot del mismo nombre (Picking Managment/robot/SyncEdicionesCuadro.xaml).
// Barre el outbox del app de Picking (dbo.CuadroEdicionCola) y aplica en SAP por DI-API: CREATE (complementos) → PLACA / REMOVE / ADD.
//
// Pensado para correr desde el orquestador, que entrega todo por variables de entorno:
//   Asset CONEXION_SQL  (variable OUTBOX)  → OUTBOX_SERVIDOR, OUTBOX_PUERTO, OUTBOX_BASE, OUTBOX_USUARIO, OUTBOX_CLAVE
//   Asset CREDENCIAL    (variable SAPDB)   → SAPDB_USUARIO, SAPDB_CLAVE     (usuario SQL de la base de SAP)
//   Asset CREDENCIAL    (variable SAPB1)   → SAPB1_USUARIO, SAPB1_CLAVE     (usuario de SAP Business One)
//   Parámetros: MODO (SIMULAR | APLICAR), SAP_SERVER, SAP_COMPANYDB, SAP_SLD (opcional), SAP_DBTYPE (opcional),
//               ROBOT_UIPATH_PAUSADO (SI para permitir APLICAR), PROBAR_DOCENTRY (diagnóstico de solo lectura)
//
// MODO=SIMULAR (por defecto) no escribe nada: ni en SAP ni en el outbox. Solo dice qué haría.
// Compila con el csc de .NET Framework (C# 5): ver compilar.ps1.
using System;
using System.Collections.Generic;
using System.Data;
using System.Data.SqlClient;
using System.Globalization;
using System.Runtime.InteropServices;
using SAPbobsCOM;

static class Program
{
    const string UDO = "Cuadro_ruta";
    const string HIJA = "CUADRO_RUTA_D";

    static bool simular = true;
    static SqlConnection sql;
    static Company sap;

    static int Main()
    {
        try { Console.OutputEncoding = new System.Text.UTF8Encoding(false); } catch { }
        try
        {
            return Correr();
        }
        catch (ConfigException ex) { Log("ERROR de configuración: " + ex.Message); return 2; }
        catch (ConexionException ex) { Log("ERROR de conexión: " + ex.Message); return 3; }
        catch (Exception ex) { Log("ERROR inesperado: " + ex); return 1; }
        finally { Cerrar(); }
    }

    static int Correr()
    {
        string modo = Param("MODO", "SIMULAR").Trim().ToUpperInvariant();
        if (modo != "SIMULAR" && modo != "APLICAR") throw new ConfigException("MODO debe ser SIMULAR o APLICAR (vino \"" + modo + "\")");
        simular = modo != "APLICAR";
        if (!simular && Param("ROBOT_UIPATH_PAUSADO", "").Trim().ToUpperInvariant() != "SI")
            throw new ConfigException("MODO=APLICAR exige el parámetro ROBOT_UIPATH_PAUSADO=SI. El outbox no admite dos escritores: " +
                                      "si el robot de UiPath sigue activo, los CREATE y ADD se duplican en SAP.");

        string sapServer = Param("SAP_SERVER", null), sapDb = Param("SAP_COMPANYDB", null);
        string sld = Param("SAP_SLD", ""), dbType = Param("SAP_DBTYPE", "dst_MSSQL2014");
        string oServ = Env("OUTBOX_SERVIDOR"), oBase = Env("OUTBOX_BASE"), oPuerto = Environment.GetEnvironmentVariable("OUTBOX_PUERTO");
        string oUsr = Env("OUTBOX_USUARIO"), oCla = Env("OUTBOX_CLAVE");
        string dbUsr = Env("SAPDB_USUARIO"), dbCla = Env("SAPDB_CLAVE"), b1Usr = Env("SAPB1_USUARIO"), b1Cla = Env("SAPB1_CLAVE");

        Log("SyncEdicionesCuadro INICIO | modo=" + modo + " | SAP=" + sapServer + "/" + sapDb + " | outbox=" + oServ + "/" + oBase);
        if (simular) Log("SIMULACIÓN: no se escribe en SAP ni en el outbox.");

        // 1) SQL (outbox del app)
        var cb = new SqlConnectionStringBuilder();
        cb.DataSource = (string.IsNullOrEmpty(oPuerto) || oPuerto == "1433") ? oServ : oServ + "," + oPuerto;
        cb.InitialCatalog = oBase; cb.UserID = oUsr; cb.Password = oCla; cb.Encrypt = false;
        cb.ApplicationName = "Orquestador:SyncEdicionesCuadro"; cb.ConnectTimeout = 30;
        sql = new SqlConnection(cb.ConnectionString);
        try { sql.Open(); } catch (Exception ex) { throw new ConexionException("SQL " + oServ + "/" + oBase + ": " + ex.Message); }

        // 2) SAP (DI-API)
        BoDataServerTypes tipo;
        try { tipo = (BoDataServerTypes)Enum.Parse(typeof(BoDataServerTypes), dbType, true); }
        catch { throw new ConfigException("SAP_DBTYPE no es válido: " + dbType); }
        sap = new Company();
        sap.DbServerType = tipo; sap.Server = sapServer; sap.CompanyDB = sapDb;
        sap.DbUserName = dbUsr; sap.DbPassword = dbCla; sap.UserName = b1Usr; sap.Password = b1Cla;
        if (!string.IsNullOrEmpty(sld)) sap.SLDServer = sld;
        if (sap.Connect() != 0 || !sap.Connected)
            throw new ConexionException("No conectó a SAP (" + sapServer + "/" + sapDb + "): " + sap.GetLastErrorCode() + " " + sap.GetLastErrorDescription());
        Log("SAP conectado OK (" + sap.CompanyName + ")");

        // Diagnóstico de solo lectura: abre un cuadro por DocEntry, lo muestra y termina sin tocar nada.
        string probar = Param("PROBAR_DOCENTRY", "").Trim();
        if (probar != "")
        {
            GeneralService gsP; GeneralDataParams prmP;
            GeneralData gdP = Abrir(int.Parse(probar, CultureInfo.InvariantCulture), out gsP, out prmP);
            if (gdP == null) { Log("PROBAR_DOCENTRY " + probar + ": cuadro no encontrado"); return 0; }
            GeneralDataCollection lp = gdP.Child(HIJA);
            Log("PROBAR_DOCENTRY " + probar + ": U_NombreR=" + gdP.GetProperty("U_NombreR") + " | U_ESTADO=" + gdP.GetProperty("U_ESTADO") + " | U_Placa=" + gdP.GetProperty("U_Placa") +
                " | U_Capacidad=" + gdP.GetProperty("U_Capacidad") + " | líneas=" + lp.Count);
            for (int i = 0; i < lp.Count && i < 15; i++)
            {
                GeneralData l = lp.Item(i);
                Log("  línea " + i + ": U_No_OV=" + l.GetProperty("U_No_OV") + " | U_Tipo_Documento=" + l.GetProperty("U_Tipo_Documento") +
                    " | U_Peso_1=" + l.GetProperty("U_Peso_1") + " | U_Validacion=" + l.GetProperty("U_Validacion"));
            }
            Log("Diagnóstico terminado: no se escribió nada.");
            return 0;
        }

        int ok = 0, err = 0, desc = 0;

        // 2b) CREATE: complementos primero (cuadro nuevo con sus líneas) y remapeo del número provisional
        DataTable dtCreate = Leer("SELECT ID_Edicion, RouteNumber FROM dbo.vw_CuadroEdicionPendiente WHERE Accion = 'CREATE' ORDER BY ID_Edicion");
        Log("Cuadros a crear (complementos y rutas locales): " + dtCreate.Rows.Count);
        foreach (DataRow cc in dtCreate.Rows)
        {
            long id = Convert.ToInt64(cc["ID_Edicion"]); int ruta = Convert.ToInt32(cc["RouteNumber"]);
            DataTable lineas = Leer("SELECT NombreRuta, AlmacenOrigen, FechaEntrega, OV_Number, DocType, Peso, CodigoCliente, Comentario, Direccion, Asesor, CentroCosto, " +
                                    "Correlativo, EstadoCuadro, Placa, Piloto, ProveedorCodigo, ProveedorNombre, Capacidad " +
                                    "FROM dbo.vw_ComplementoLineas WHERE RouteNumber=@r ORDER BY Orden", "@r", ruta);
            Resultado r; int docNum = 0;
            try { r = CrearComplemento(lineas, out docNum); } catch (Exception ex) { r = Resultado.Error("Catch: " + ex.Message); }
            Log("CREATE cuadro=" + ruta + " -> " + r);
            if (r.Codigo == "SUCCESS")
            {
                ok++;
                Escribir("EXEC dbo.SP_RemapComplemento @r, @d", "@r", ruta, "@d", docNum);
            }
            else if (r.Codigo == "SKIP")
            {
                desc++;
                Escribir("UPDATE dbo.OrderRoutePlan SET CreacionPendienteSync=0 WHERE RouteNumber=@r AND EsComplemento=1; " +
                         "UPDATE dbo.CuadroEdicionCola SET Estado='cerrado', FechaSync=GETDATE() WHERE ID_Edicion=@id", "@r", ruta, "@id", id);
            }
            else if (r.Codigo == "ERROR") { err++; MarcarError(id, r.Mensaje); }
        }

        // 3) PLACA / REMOVE / ADD
        DataTable dtPend = Leer("SELECT ID_Edicion, RouteNumber, CuadroDocEntry, Accion, OV_Number, DocType, Placa, Capacidad, IDCamion, Transportista, CardCode, " +
                                "LineaCodigoCliente, LineaDireccion, LineaPeso, LineaAsesor, LineaComentario, LineaCentroCosto " +
                                "FROM dbo.vw_CuadroEdicionPendiente WHERE Accion IN ('PLACA','REMOVE','ADD') AND CuadroDocEntry IS NOT NULL ORDER BY ID_Edicion");
        Log("Pendientes (PLACA/REMOVE/ADD): " + dtPend.Rows.Count);
        foreach (DataRow ch in dtPend.Rows)
        {
            long id = Convert.ToInt64(ch["ID_Edicion"]); string accion = S(ch, "Accion");
            int docEntry = Convert.ToInt32(ch["CuadroDocEntry"]);
            Resultado r;
            try
            {
                if (accion == "PLACA") r = AplicarPlaca(docEntry, S(ch, "Placa"), S(ch, "IDCamion"), S(ch, "Capacidad"), S(ch, "CardCode"));
                else if (accion == "REMOVE") r = AplicarRemove(docEntry, S(ch, "OV_Number"), S(ch, "DocType"));
                else if (accion == "ADD") r = AplicarAdd(docEntry, ch);
                else r = new Resultado("", "Acción desconocida");
            }
            catch (Exception ex) { r = Resultado.Error("Catch: " + ex.Message); }
            Log(accion + " cuadro=" + S(ch, "RouteNumber") + " -> " + r);

            if (r.Codigo == "SUCCESS")
            {
                ok++;
                Escribir("UPDATE dbo.CuadroEdicionCola SET Estado='confirmado', FechaSync=GETDATE() WHERE ID_Edicion=@id", "@id", id);
            }
            else if (r.Codigo == "ERROR")
            {
                if (r.Mensaje.ToUpperInvariant().Contains("LIQUIDADO") || r.Mensaje.Contains("CR-1011"))
                {
                    desc++;
                    Escribir("UPDATE dbo.CuadroEdicionCola SET Estado='confirmado', Error='Descartado: cuadro liquidado (04)', FechaSync=GETDATE() WHERE ID_Edicion=@id", "@id", id);
                }
                else { err++; MarcarError(id, r.Mensaje); }
            }
        }

        Log("SyncEdicionesCuadro FIN | " + (simular ? "simuladas" : "aplicadas") + " OK=" + ok + " · descartadas=" + desc + " · con error=" + err);
        return 0;   // los errores por fila quedan en el outbox, igual que en el robot; no hacen fallar la corrida
    }

    // ---------- Acciones sobre el UDO ----------

    static Resultado CrearComplemento(DataTable dt, out int realDocNum)
    {
        realDocNum = 0;
        if (dt == null || dt.Rows.Count == 0) return new Resultado("SKIP", "Sin lineas, no se crea");
        // Ruta local de una tienda: su código (CHI-009) va en U_Correlativo. Si un intento anterior alcanzó a crear el cuadro, se usa ese.
        string correlativo = S(dt.Rows[0], "Correlativo");
        if (correlativo != "")
        {
            realDocNum = DocNumDe("SELECT ISNULL(MAX(DocNum),0) AS DocNum FROM [@CUADRO_RUTA_E] WHERE Canceled='N' AND U_Correlativo='" + correlativo.Replace("'", "''") +
                                  "' AND U_Almacen_origen='" + S(dt.Rows[0], "AlmacenOrigen").Replace("'", "''") + "'");
            if (realDocNum > 0) return Resultado.Ok("ya existía: DocNum " + realDocNum);
        }
        if (simular) return Resultado.Ok("[simulado] crearía el cuadro \"" + Convert.ToString(dt.Rows[0]["NombreRuta"]) + "\" con " + dt.Rows.Count + " línea(s)");

        string nombre = Convert.ToString(dt.Rows[0]["NombreRuta"]), almacen = Convert.ToString(dt.Rows[0]["AlmacenOrigen"]);
        GeneralService gs = sap.GetCompanyService().GetGeneralService(UDO);
        GeneralData gd = (GeneralData)gs.GetDataInterface(GeneralServiceDataInterfaces.gsGeneralData);
        gd.SetProperty("U_NombreR", nombre);
        if (!string.IsNullOrEmpty(almacen)) gd.SetProperty("U_Almacen_origen", almacen);
        gd.SetProperty("U_ESTADO", "02");
        gd.SetProperty("U_Tipo", "02");
        if (dt.Rows[0]["FechaEntrega"] != DBNull.Value) gd.SetProperty("U_Fecha_Entrega", Convert.ToDateTime(dt.Rows[0]["FechaEntrega"]));
        if (correlativo != "")
        {
            DataRow t = dt.Rows[0];
            gd.SetProperty("U_Correlativo", correlativo);
            Poner(gd, "U_ESTADO", S(t, "EstadoCuadro"));
            Poner(gd, "U_Placa", S(t, "Placa"));
            Poner(gd, "U_Chofer", S(t, "Piloto"));
            Poner(gd, "U_CardCode", S(t, "ProveedorCodigo"));
            Poner(gd, "U_NameProv", S(t, "ProveedorNombre"));
            if (t["Capacidad"] != DBNull.Value) gd.SetProperty("U_Capacidad", Peso2(Convert.ToDecimal(t["Capacidad"])));
        }
        GeneralDataCollection lines = gd.Child(HIJA);
        int idx = 0;
        foreach (DataRow r in dt.Rows)
        {
            GeneralData ln = (lines.Count > idx) ? lines.Item(idx) : lines.Add();
            ln.SetProperty("U_No_OV", Convert.ToString(r["OV_Number"]));
            ln.SetProperty("U_Tipo_Documento", Convert.ToString(r["DocType"]));
            if (r["CodigoCliente"] != DBNull.Value) ln.SetProperty("U_Codigo_Cliente", Convert.ToString(r["CodigoCliente"]));
            if (r["Direccion"] != DBNull.Value) ln.SetProperty("U_Direccion", Convert.ToString(r["Direccion"]));
            if (r["Asesor"] != DBNull.Value) ln.SetProperty("U_Asesor", Convert.ToString(r["Asesor"]));
            if (r["Comentario"] != DBNull.Value) ln.SetProperty("U_Comentarios", Convert.ToString(r["Comentario"]));
            if (r["CentroCosto"] != DBNull.Value) ln.SetProperty("U_Centro_Costo", Convert.ToString(r["CentroCosto"]));
            if (r["Peso"] != DBNull.Value) ln.SetProperty("U_Peso_1", Peso2(Convert.ToDecimal(r["Peso"])));
            idx++;
        }
        GeneralDataParams res = gs.Add(gd);
        int docEntry = Convert.ToInt32(res.GetProperty("DocEntry"));
        realDocNum = DocNumDe("SELECT DocNum FROM [@CUADRO_RUTA_E] WHERE DocEntry=" + docEntry);
        return Resultado.Ok("DocNum " + realDocNum);
    }

    static int DocNumDe(string consulta)
    {
        Recordset rs = (Recordset)sap.GetBusinessObject(BoObjectTypes.BoRecordset);
        rs.DoQuery(consulta);
        return Convert.ToInt32(rs.Fields.Item("DocNum").Value);
    }

    static Resultado AplicarPlaca(int docEntry, string placa, string idCamion, string capacidad, string cardCode)
    {
        GeneralService gs; GeneralDataParams prm;
        GeneralData gd = Abrir(docEntry, out gs, out prm);
        if (gd == null) return Resultado.Error("Cuadro no encontrado DocEntry " + docEntry);
        // SAP gana: si ya hay placa en SAP, no se pisa (idempotente).
        string placaActual = Convert.ToString(gd.GetProperty("U_Placa"));
        if (!string.IsNullOrEmpty(placaActual) && placaActual.Trim() != "") return Resultado.Ok("SAP ya tenia placa " + placaActual);
        if (simular) return Resultado.Ok("[simulado] pondría placa " + placa + (string.IsNullOrEmpty(idCamion) ? "" : " · camión " + idCamion));
        gd.SetProperty("U_Placa", placa);
        if (!string.IsNullOrEmpty(idCamion)) gd.SetProperty("U_ID_Camion", idCamion);
        if (!string.IsNullOrEmpty(cardCode)) gd.SetProperty("U_CardCode", cardCode);
        if (!string.IsNullOrEmpty(capacidad)) gd.SetProperty("U_Capacidad", capacidad);
        NormalizarValidacion(gd);
        gs.Update(gd);
        return Resultado.Ok("");
    }

    static Resultado AplicarRemove(int docEntry, string ov, string tipo)
    {
        GeneralService gs; GeneralDataParams prm;
        GeneralData gd = Abrir(docEntry, out gs, out prm);
        if (gd == null) return Resultado.Error("Cuadro no encontrado DocEntry " + docEntry);
        GeneralDataCollection lines = gd.Child(HIJA);
        int idx = -1;
        for (int i = 0; i < lines.Count; i++)
        {
            GeneralData ln = lines.Item(i);
            string o = Convert.ToString(ln.GetProperty("U_No_OV")), tp = Convert.ToString(ln.GetProperty("U_Tipo_Documento"));
            bool okTipo = string.IsNullOrEmpty(tipo) || string.Equals((tp ?? "").Trim(), tipo.Trim(), StringComparison.OrdinalIgnoreCase);
            if (o != null && o.Trim() == ov.Trim() && okTipo) { idx = i; break; }
        }
        if (idx < 0) return Resultado.Ok("La linea ya no estaba");
        if (lines.Count <= 1)
        {
            if (simular) return Resultado.Ok("[simulado] borraría el cuadro (era su última línea)");
            gs.Delete(prm);
            return Resultado.Ok("Cuadro quitado (sin lineas)");
        }
        if (simular) return Resultado.Ok("[simulado] quitaría la línea " + tipo + " " + ov + " (quedarían " + (lines.Count - 1) + ")");
        lines.Remove(idx);
        NormalizarValidacion(gd);
        gs.Update(gd);
        return Resultado.Ok("");
    }

    static Resultado AplicarAdd(int docEntry, DataRow ch)
    {
        string ov = S(ch, "OV_Number"), tipo = S(ch, "DocType");
        GeneralService gs; GeneralDataParams prm;
        GeneralData gd = Abrir(docEntry, out gs, out prm);
        if (gd == null) return Resultado.Error("Cuadro no encontrado DocEntry " + docEntry);
        GeneralDataCollection lines = gd.Child(HIJA);
        for (int i = 0; i < lines.Count; i++)
        {
            GeneralData ln = lines.Item(i);
            string o = Convert.ToString(ln.GetProperty("U_No_OV")), tp = Convert.ToString(ln.GetProperty("U_Tipo_Documento"));
            if (o != null && o.Trim() == ov.Trim() && string.Equals((tp ?? "").Trim(), tipo.Trim(), StringComparison.OrdinalIgnoreCase))
                return Resultado.Ok("La linea ya estaba");
        }
        if (simular) return Resultado.Ok("[simulado] agregaría la línea " + tipo + " " + ov + " (hoy tiene " + lines.Count + ")");
        GeneralData nl = lines.Add();
        nl.SetProperty("U_No_OV", ov);
        nl.SetProperty("U_Tipo_Documento", tipo);
        Poner(nl, "U_Codigo_Cliente", S(ch, "LineaCodigoCliente"));
        Poner(nl, "U_Direccion", S(ch, "LineaDireccion"));
        Poner(nl, "U_Asesor", S(ch, "LineaAsesor"));
        Poner(nl, "U_Comentarios", S(ch, "LineaComentario"));
        Poner(nl, "U_Centro_Costo", S(ch, "LineaCentroCosto"));
        // El peso viaja como número desde SQL: se lee del valor, no de su texto, para no depender de la configuración regional.
        object peso = ch["LineaPeso"];
        decimal pesoNum;
        if (peso != DBNull.Value && peso != null &&
            (peso is IConvertible && !(peso is string) ? TryDecimal(peso, out pesoNum)
             : decimal.TryParse(Convert.ToString(peso), NumberStyles.Any, CultureInfo.InvariantCulture, out pesoNum)))
            nl.SetProperty("U_Peso_1", Peso2(pesoNum));
        NormalizarValidacion(gd);
        gs.Update(gd);
        return Resultado.Ok("");
    }

    static GeneralData Abrir(int docEntry, out GeneralService gs, out GeneralDataParams prm)
    {
        gs = sap.GetCompanyService().GetGeneralService(UDO);
        prm = (GeneralDataParams)gs.GetDataInterface(GeneralServiceDataInterfaces.gsGeneralDataParams);
        prm.SetProperty("DocEntry", docEntry);
        return gs.GetByParams(prm);
    }

    // SAP rechaza el Update si alguna línea trae U_Validacion en minúsculas ("si"/"no"): se normaliza como hace el robot.
    static void NormalizarValidacion(GeneralData gd)
    {
        GeneralDataCollection ln = gd.Child(HIJA);
        for (int i = 0; i < ln.Count; i++)
        {
            GeneralData l = ln.Item(i);
            string v = Convert.ToString(l.GetProperty("U_Validacion"));
            if (string.IsNullOrEmpty(v)) continue;
            string u = v.Trim().ToUpper();
            if ((u == "SI" || u == "NO") && v != u) l.SetProperty("U_Validacion", u);
        }
    }

    static void Poner(GeneralData g, string campo, string valor) { if (!string.IsNullOrEmpty(valor)) g.SetProperty(campo, valor); }
    static string Peso2(decimal p) { return Math.Round(p, 2).ToString("F2", CultureInfo.InvariantCulture); }
    static bool TryDecimal(object o, out decimal d) { try { d = Convert.ToDecimal(o, CultureInfo.InvariantCulture); return true; } catch { d = 0; return false; } }

    // ---------- SQL ----------

    static DataTable Leer(string consulta, params object[] p)
    {
        using (SqlCommand c = Comando(consulta, p))
        using (SqlDataAdapter a = new SqlDataAdapter(c)) { DataTable t = new DataTable(); a.Fill(t); return t; }
    }

    // Toda escritura al outbox pasa por aquí: en simulación no se ejecuta.
    static void Escribir(string consulta, params object[] p)
    {
        if (simular) return;
        using (SqlCommand c = Comando(consulta, p)) c.ExecuteNonQuery();
    }

    static void MarcarError(long id, string msg)
    {
        Escribir("UPDATE dbo.CuadroEdicionCola SET Estado='error', Error=@m, Intentos=Intentos+1 WHERE ID_Edicion=@id", "@m", msg ?? "", "@id", id);
    }

    static SqlCommand Comando(string consulta, object[] p)
    {
        SqlCommand c = new SqlCommand(consulta, sql); c.CommandTimeout = 120;
        for (int i = 0; i + 1 < p.Length; i += 2) c.Parameters.AddWithValue((string)p[i], p[i + 1] ?? DBNull.Value);
        return c;
    }

    // ---------- Utilidades ----------

    static string S(DataRow r, string col) { object v = r[col]; return (v == null || v == DBNull.Value) ? "" : Convert.ToString(v, CultureInfo.InvariantCulture); }

    static string Env(string nombre)
    {
        string v = Environment.GetEnvironmentVariable(nombre);
        if (string.IsNullOrEmpty(v)) throw new ConfigException("Falta la variable " + nombre + " (¿está asociado el asset al proceso con la variable correcta?)");
        return v;
    }

    static string Param(string clave, string porDefecto)
    {
        string v = Environment.GetEnvironmentVariable("ORQ_PARAM_" + clave);
        if (!string.IsNullOrEmpty(v)) return v;
        if (porDefecto == null) throw new ConfigException("Falta el parámetro " + clave);
        return porDefecto;
    }

    static void Log(string m) { Console.WriteLine(m); }

    static void Cerrar()
    {
        try { if (sap != null) { if (sap.Connected) sap.Disconnect(); Marshal.ReleaseComObject(sap); } } catch { }
        try { if (sql != null) sql.Dispose(); } catch { }
    }
}

class Resultado
{
    public readonly string Codigo, Mensaje;
    public Resultado(string codigo, string mensaje) { Codigo = codigo; Mensaje = mensaje ?? ""; }
    public static Resultado Ok(string m) { return new Resultado("SUCCESS", m); }
    public static Resultado Error(string m) { return new Resultado("ERROR", m); }
    public override string ToString() { return (Codigo + " " + Mensaje).Trim(); }
}

class ConfigException : Exception { public ConfigException(string m) : base(m) { } }
class ConexionException : Exception { public ConexionException(string m) : base(m) { } }
