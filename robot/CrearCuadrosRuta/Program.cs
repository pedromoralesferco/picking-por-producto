// CrearCuadrosRuta — crea en SAP (DI-API, UDO Cuadro_ruta) los cuadros que se encolan en Supabase, proyecto
// DevopFERCO, tabla public.rutas_staging (pantalla Cargar Rutas, conector MCP y Power Automate).
// Reemplaza al robot de UiPath Planificacion_SAP_Z5Locales. Se conecta y desconecta una vez por país (columna pais).
//
// Corre desde el orquestador, que entrega todo por variables de entorno:
//   Asset SECRETO    (variable SUPABASE_KEY) → llave secreta de DevopFERCO
//   Asset CREDENCIAL (variable SAPDB)        → SAPDB_USUARIO, SAPDB_CLAVE
//   Asset CREDENCIAL (variable SAPB1)        → SAPB1_USUARIO, SAPB1_CLAVE
//   Asset CREDENCIAL (variable SMTP)         → SMTP_USUARIO, SMTP_CLAVE   (opcional: reporte por correo)
//   Parámetros: MODO (SIMULAR | APLICAR), ROBOT_UIPATH_PAUSADO, SUPABASE_URL, SAP_SERVER, SAP_SLD, SAP_DBTYPE,
//               SAP_COMPANYDB_GT / _SV / _HN / _MX, CUADRO_TIPO_xx y CUADRO_ESTADO_xx (02 si faltan), PROBAR_CONEXION (SI = solo conecta a cada país y sale),
//               PROBAR_LOTE (solo ese lote_id), SIMULAR_FILAS (JSON con filas de prueba, solo en SIMULAR), SMTP_SERVIDOR, SMTP_PUERTO, CORREO_PARA
//
// MODO=SIMULAR (por defecto) no escribe nada: ni en SAP ni en Supabase. Reglas: ver LEEME.md. C# 5: ver compilar.ps1.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Mail;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using SAPbobsCOM;

static class Program
{
    const string TABLA = "rutas_staging", UDO = "Cuadro_ruta", HIJA = "CUADRO_RUTA_D";
    static readonly string[] PAISES = { "GT", "SV", "HN", "MX" };
    static readonly CultureInfo INV = CultureInfo.InvariantCulture;

    static bool simular = true;
    static string supaUrl, supaKey;
    static Company sap;

    static int Main()
    {
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        try { return Correr(); }
        catch (ConfigException ex) { Log("ERROR de configuración: " + ex.Message); return 2; }
        catch (ConexionException ex) { Log("ERROR de conexión: " + ex.Message); return 3; }
        catch (Exception ex) { Log("ERROR inesperado: " + ex); return 1; }
        finally { Desconectar(); }
    }

    static int Correr()
    {
        string modo = Param("MODO", "SIMULAR").Trim().ToUpperInvariant();
        if (modo != "SIMULAR" && modo != "APLICAR") throw new ConfigException("MODO debe ser SIMULAR o APLICAR (vino \"" + modo + "\")");
        simular = modo != "APLICAR";
        if (Si("PROBAR_CONEXION")) return ProbarConexion();
        // La cola no admite dos escritores: con el robot activo se crearían cuadros repetidos.
        if (!simular && !Si("ROBOT_UIPATH_PAUSADO")) throw new ConfigException("APLICAR exige ROBOT_UIPATH_PAUSADO=SI (pausa antes el robot Planificacion_SAP_Z5Locales en UiPath)");

        supaUrl = Param("SUPABASE_URL", null).Trim().TrimEnd('/');
        supaKey = Env("SUPABASE_KEY").Trim();
        // Con una llave pública Supabase puede responder "sin filas" en vez de error: parecería que nunca hay pendientes.
        if (!EsLlaveSecreta(supaKey)) throw new ConfigException("SUPABASE_KEY no es la llave secreta (service_role) de DevopFERCO");
        ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
        ServicePointManager.Expect100Continue = false;

        string lote = Param("PROBAR_LOTE", "").Trim();
        Guid g;
        if (lote != "" && !Guid.TryParse(lote, out g)) throw new ConfigException("PROBAR_LOTE debe ser un lote_id");
        Log("CrearCuadrosRuta INICIO | modo=" + modo + (lote == "" ? "" : " | solo el lote " + lote));
        if (simular) Log("SIMULACIÓN: no se escribe en SAP ni en la cola.");

        List<Dictionary<string, object>> filas;
        string prueba = Param("SIMULAR_FILAS", "").Trim();
        if (prueba != "" && !simular) throw new ConfigException("SIMULAR_FILAS solo se usa con MODO=SIMULAR: bórralo para APLICAR");
        if (prueba != "") Log("Filas de prueba del parámetro SIMULAR_FILAS: no se lee la cola");
        try { filas = prueba != "" ? new JavaScriptSerializer().Deserialize<List<Dictionary<string, object>>>(prueba) : LeerCola(lote); }
        catch (Exception ex) { throw new ConexionException("Supabase: " + ex.Message); }
        List<Cuadro> cuadros = Agrupar(filas);
        Log("Pendientes: " + filas.Count + " documento(s) en " + cuadros.Count + " ruta(s)");
        if (cuadros.Count == 0) { Log("CrearCuadrosRuta FIN | nada pendiente"); return 0; }   // sin gastar licencia de SAP

        int creados = 0, existian = 0, conError = 0, docsFuera = 0;
        bool falloConexion = false;
        StringBuilder reporte = new StringBuilder();
        List<string> orden = new List<string>(PAISES);
        foreach (Cuadro c in cuadros) if (!orden.Contains(c.Pais)) orden.Add(c.Pais);

        foreach (string pais in orden)
        {
            List<Cuadro> delPais = cuadros.FindAll(delegate(Cuadro x) { return x.Pais == pais; });
            if (delPais.Count == 0) continue;
            string db = Array.IndexOf(PAISES, pais) < 0 ? "" : Param("SAP_COMPANYDB_" + pais, "").Trim();
            if (db == "")
            {
                foreach (Cuadro c in delPais) { conError++; Anotar(reporte, c, "ERROR", "El país \"" + pais + "\" no está habilitado en el proceso"); Marcar(c.Filas, "error", null, "El país \"" + pais + "\" no está habilitado en el proceso"); }
                continue;
            }
            // Si un país no conecta, sus rutas quedan pendientes (no en error) y se sigue con los demás.
            try { ConectarConReintento(pais, db); }
            catch (ConexionException ex) { falloConexion = true; Log("ERROR de conexión: " + ex.Message + " | " + delPais.Count + " ruta(s) quedan pendientes"); reporte.AppendLine(pais + ": sin conexión a SAP, " + delPais.Count + " ruta(s) quedan pendientes"); continue; }
            try
            {
                foreach (Cuadro c in delPais)
                {
                    Resultado r;
                    try { r = Crear(c); }
                    catch (ReglaException ex) { r = new Resultado("ERROR", 0, ex.Message); }
                    catch (Exception ex)
                    {
                        if (SinConexion(ex)) throw new ConexionException("Se perdió la conexión con " + db + " (" + ex.Message + ")");
                        r = new Resultado("ERROR", 0, ex.Message);
                    }
                    Anotar(reporte, c, r.Codigo, r.Mensaje);
                    if (r.Codigo == "ERROR") { conError++; Marcar(c.Filas, "error", null, r.Mensaje); continue; }
                    if (r.Codigo == "EXISTIA") existian++; else creados++;
                    docsFuera += c.Fuera.Count;
                    Marcar(c.Dentro, "completado", r.DocNum, null);
                    foreach (Fuera f in c.Fuera) Marcar(f.Filas, "error", null, f.Motivo + (r.DocNum > 0 ? " (no entró al cuadro " + r.DocNum + ")" : ""));
                }
            }
            catch (ConexionException ex) { falloConexion = true; Log("ERROR de conexión: " + ex.Message + " | lo que falta de " + pais + " queda pendiente"); reporte.AppendLine(pais + ": " + ex.Message + "; lo que falta queda pendiente"); }
            finally { Desconectar(); }
        }

        string resumen = (simular ? "se crearían=" : "creados=") + creados + " · ya existían=" + existian + " · con error=" + conError + " · documentos fuera=" + docsFuera;
        if (!simular) Correo(resumen, reporte.ToString());
        Log("CrearCuadrosRuta FIN | " + resumen);
        return falloConexion ? 3 : 0;   // los errores por ruta quedan en la cola; no hacen fallar la corrida
    }

    static int ProbarConexion()
    {
        Log("CrearCuadrosRuta | PROBAR_CONEXION: conecta y desconecta; no lee la cola ni escribe");
        bool fallo = false;
        foreach (string p in PAISES)
        {
            string db = Param("SAP_COMPANYDB_" + p, "").Trim();
            if (db == "") { Log(p + ": sin base configurada"); continue; }
            try { Conectar(p, db); sap.GetCompanyService().GetGeneralService(UDO); Log(p + ": el objeto " + UDO + " está disponible"); }
            catch (Exception ex) { fallo = true; Log("ERROR " + p + ": " + ex.Message); }
            finally { Desconectar(); }
        }
        return fallo ? 3 : 0;
    }

    // ---------- Reglas ----------

    // Un cuadro por país + almacén + nombre de ruta (como el robot: una ruta subida dos veces se junta, no se repite).
    static List<Cuadro> Agrupar(List<Dictionary<string, object>> filas)
    {
        List<Cuadro> l = new List<Cuadro>();
        Dictionary<string, Cuadro> idx = new Dictionary<string, Cuadro>();
        foreach (Dictionary<string, object> f in filas)
        {
            string pais = T(f, "pais").ToUpperInvariant(), alm = T(f, "almacen_origen"), ruta = T(f, "ruta");
            string k = pais + "|" + alm + "|" + ruta.ToUpperInvariant();
            Cuadro c;
            if (!idx.TryGetValue(k, out c)) { c = new Cuadro(); c.Pais = pais; c.Almacen = alm; c.Ruta = ruta; c.Creado = DateTime.MaxValue; idx[k] = c; l.Add(c); }
            c.Filas.Add(f);
            if (c.FechaCarga == "") c.FechaCarga = T(f, "fecha_carga");
            DateTime cr = DateTimeOffset.Parse(T(f, "created_at"), INV, DateTimeStyles.AssumeUniversal).UtcDateTime.AddHours(-6).Date;
            if (cr < c.Creado) c.Creado = cr;
        }
        return l;
    }

    static Resultado Crear(Cuadro c)
    {
        if (c.Ruta == "") throw new ReglaException("La ruta no tiene nombre");
        if (c.Ruta.Length > 75) throw new ReglaException("El nombre de la ruta pasa de 75 caracteres");
        if (c.Almacen == "") throw new ReglaException("La ruta no trae almacén de origen");

        List<Linea> lineas = Lineas(c);
        if (lineas.Count == 0) throw new ReglaException("Ningún documento sirve: " + c.Fuera[0].Documento + " " + c.Fuera[0].Motivo + (c.Fuera.Count > 1 ? " (y " + (c.Fuera.Count - 1) + " más)" : ""));
        string fuera = "";
        foreach (Fuera f in c.Fuera) fuera += (fuera == "" ? " | fuera: " : ", ") + f.Documento + " (" + f.Motivo + ")";

        // Si una corrida anterior creó el cuadro y no alcanzó a marcar la cola, se usa ese.
        int ya = YaExiste(c, lineas);
        if (ya > 0) return new Resultado("EXISTIA", ya, "DocNum " + ya + fuera);
        if (simular) return new Resultado("OK", 0, "[simulado] crearía el cuadro con " + lineas.Count + " documento(s)" + fuera);

        GeneralService gs = sap.GetCompanyService().GetGeneralService(UDO);
        GeneralData gd = (GeneralData)gs.GetDataInterface(GeneralServiceDataInterfaces.gsGeneralData);
        gd.SetProperty("U_NombreR", c.Ruta);
        gd.SetProperty("U_Fecha_Entrega", DateTime.Today.AddDays(15));   // igual que el robot
        gd.SetProperty("U_Almacen_origen", c.Almacen);
        gd.SetProperty("U_Tipo", Param("CUADRO_TIPO_" + c.Pais, "02").Trim());
        gd.SetProperty("U_ESTADO", Param("CUADRO_ESTADO_" + c.Pais, "02").Trim());
        gd.SetProperty("U_Fecha_Carga", c.FechaCarga == "" ? DateTime.Today.AddDays(1) : DateTime.ParseExact(c.FechaCarga.Substring(0, 10), "yyyy-MM-dd", INV));
        GeneralDataCollection hijas = gd.Child(HIJA);
        foreach (Linea x in lineas)
        {
            GeneralData ln = hijas.Add();
            ln.SetProperty("U_Tipo_Documento", x.Tipo);
            ln.SetProperty("U_No_OV", x.Documento);
            ln.SetProperty("U_Codigo_Cliente", Corta(x.Cliente, c.Pais == "MX" ? 100 : 110));
            ln.SetProperty("U_Direccion", Corta(x.Direccion, 200));
            ln.SetProperty("U_Comentarios", Corta(x.Comentario, 243));
            ln.SetProperty("U_Asesor", Corta(x.Asesor, 250));
            if (x.CentroCosto != "") ln.SetProperty("U_Centro_Costo", x.CentroCosto);
            ln.SetProperty("U_Peso_1", Math.Round(x.Peso, 2).ToString("F2", INV));
        }
        GeneralDataParams res = gs.Add(gd);
        int docEntry = Convert.ToInt32(res.GetProperty("DocEntry"), INV), docNum = docEntry;
        // El cuadro ya existe: si falla la lectura del número no se marca error (se crearía otra vez).
        try { docNum = Convert.ToInt32(Consultar("SELECT DocNum FROM [@CUADRO_RUTA_E] WHERE DocEntry=" + docEntry).Fields.Item("DocNum").Value, INV); }
        catch (Exception ex) { Log("AVISO: cuadro creado con DocEntry " + docEntry + "; no se pudo leer su DocNum (" + ex.Message + ")"); }
        return new Resultado("OK", docNum, "DocNum " + docNum + " con " + lineas.Count + " documento(s)" + fuera);
    }

    // Busca cada documento en su tabla (OV en ORDR; TR y RESURTIDO en OWTQ): el mismo número puede existir en las dos.
    static List<Linea> Lineas(Cuadro c)
    {
        c.Fuera.Clear(); c.Dentro.Clear();
        List<string> claves = new List<string>();
        Dictionary<string, List<Dictionary<string, object>>> porDoc = new Dictionary<string, List<Dictionary<string, object>>>();
        List<string> nums = new List<string>();
        foreach (Dictionary<string, object> f in c.Filas)
        {
            string doc = T(f, "documento"), tipo = T(f, "tipo").ToUpperInvariant();
            if (tipo == "RESURTIDO") tipo = "TR";
            if (!SoloDigitos(doc)) { c.Sacar(doc == "" ? "(vacío)" : doc, f, "no es un número de documento"); continue; }
            if (tipo != "OV" && tipo != "TR" && tipo != "") { c.Sacar(doc, f, "tipo \"" + tipo + "\" no válido: solo OV o TR"); continue; }
            doc = doc.TrimStart('0'); if (doc == "") { c.Sacar("0", f, "no es un número de documento"); continue; }
            string k = tipo + "|" + doc;
            if (!porDoc.ContainsKey(k)) { porDoc[k] = new List<Dictionary<string, object>>(); claves.Add(k); }
            porDoc[k].Add(f);
            if (!nums.Contains(doc)) nums.Add(doc);
        }
        Dictionary<string, Linea> enSap = new Dictionary<string, Linea>();
        for (int i = 0; i < nums.Count; i += 200)
        {
            string lista = string.Join(",", nums.GetRange(i, Math.Min(200, nums.Count - i)).ToArray());
            Cargar(enSap, "OV", "ORDR", "RDR1", lista);
            Cargar(enSap, "TR", "OWTQ", "WTQ1", lista);
        }
        List<Linea> l = new List<Linea>();
        List<string> puestos = new List<string>();
        foreach (string k in claves)
        {
            string tipo = k.Split('|')[0], doc = k.Split('|')[1];
            List<Dictionary<string, object>> fs = porDoc[k];
            if (tipo == "")
            {
                bool ov = enSap.ContainsKey("OV|" + doc), tr = enSap.ContainsKey("TR|" + doc);
                if (ov && tr) { foreach (Dictionary<string, object> f in fs) c.Sacar(doc, f, "existe como OV y como TR: indica el tipo"); continue; }
                tipo = tr ? "TR" : "OV";
            }
            Linea x;
            if (!enSap.TryGetValue(tipo + "|" + doc, out x)) { foreach (Dictionary<string, object> f in fs) c.Sacar(doc, f, "no existe como " + tipo + " en SAP " + c.Pais); continue; }
            if (x.Cancelado) { foreach (Dictionary<string, object> f in fs) c.Sacar(doc, f, "está cancelado en SAP"); continue; }
            c.Dentro.AddRange(fs);
            if (!puestos.Contains(tipo + "|" + doc)) { puestos.Add(tipo + "|" + doc); l.Add(x); }
        }
        return l;
    }

    static void Cargar(Dictionary<string, Linea> d, string tipo, string cab, string det, string lista)
    {
        Recordset rs = Consultar(
            "SELECT T0.DocNum, T0.CANCELED AS Canc, T0.CardName AS Cli, T0.Address2 AS Dir, T0.Comments AS Com, T8.SlpName AS Ase, T7.U_CCosto AS CC, " +
            "ISNULL((SELECT SUM(T1.Quantity * ISNULL(T2.SWeight1,0)) FROM " + det + " T1 JOIN OITM T2 ON T2.ItemCode = T1.ItemCode WHERE T1.DocEntry = T0.DocEntry),0) AS Peso " +
            "FROM " + cab + " T0 LEFT JOIN [@SUCURSAL_CCOSTO] T7 ON T7.Name = T0.U_SUCURSAL LEFT JOIN OSLP T8 ON T8.SlpCode = T0.SlpCode WHERE T0.DocNum IN (" + lista + ") ORDER BY T0.DocEntry");
        while (!rs.EoF)
        {
            Linea x = new Linea();
            x.Tipo = tipo; x.Documento = C(rs, "DocNum"); x.Cancelado = C(rs, "Canc") != "N";
            x.Cliente = C(rs, "Cli"); x.Direccion = C(rs, "Dir"); x.Comentario = C(rs, "Com"); x.Asesor = C(rs, "Ase"); x.CentroCosto = C(rs, "CC");
            x.Peso = Convert.ToDecimal(rs.Fields.Item("Peso").Value, INV);
            d[tipo + "|" + x.Documento] = x;
            rs.MoveNext();
        }
    }

    // Mismo nombre y almacén, creado desde el día en que se encoló, con exactamente los mismos documentos y todavía vivo
    // (En Revisión o Planificado): uno cancelado, cerrado, "No cubica", enviado o liquidado no impide crear el nuevo.
    static int YaExiste(Cuadro c, List<Linea> lineas)
    {
        List<string> docs = new List<string>();
        foreach (Linea x in lineas) docs.Add("(D.U_No_OV='" + x.Documento + "' AND D.U_Tipo_Documento='" + x.Tipo + "')");
        Recordset rs = Consultar("SELECT ISNULL(MAX(E.DocNum),0) AS DocNum FROM [@CUADRO_RUTA_E] E WHERE ISNULL(E.Canceled,'N') <> 'Y' AND ISNULL(E.Status,'O') = 'O' AND E.U_ESTADO IN ('01','02') AND E.U_NombreR = N'" + c.Ruta.Replace("'", "''") +
            "' AND E.U_Almacen_origen = N'" + c.Almacen.Replace("'", "''") + "' AND E.CreateDate >= '" + c.Creado.ToString("yyyyMMdd", INV) + "'" +
            " AND (SELECT COUNT(*) FROM [@CUADRO_RUTA_D] D WHERE D.DocEntry = E.DocEntry AND ISNULL(D.U_No_OV,'') <> '') = " + lineas.Count +
            " AND (SELECT COUNT(*) FROM [@CUADRO_RUTA_D] D WHERE D.DocEntry = E.DocEntry AND (" + string.Join(" OR ", docs.ToArray()) + ")) = " + lineas.Count);
        return Convert.ToInt32(rs.Fields.Item("DocNum").Value, INV);
    }

    // ---------- SAP ----------

    // Corre a pedido (lo encolan el app y el MCP), sin horario: una falla momentánea se reintenta aquí mismo.
    static void ConectarConReintento(string pais, string db)
    {
        for (int n = 1; ; n++)
        {
            try { Conectar(pais, db); return; }
            catch (ConexionException ex)
            {
                if (n >= 3) throw;
                Log("AVISO: " + ex.Message + " | intento " + n + " de 3, se reintenta en 20 s");
                System.Threading.Thread.Sleep(20000);
            }
        }
    }

    static void Conectar(string pais, string db)
    {
        string server = Param("SAP_SERVER", null), sld = Param("SAP_SLD", ""), tipo = Param("SAP_DBTYPE", "dst_MSSQL2014");
        BoDataServerTypes t;
        try { t = (BoDataServerTypes)Enum.Parse(typeof(BoDataServerTypes), tipo, true); }
        catch { throw new ConfigException("SAP_DBTYPE no es válido: " + tipo); }
        sap = new Company();
        sap.DbServerType = t; sap.Server = server; sap.CompanyDB = db;
        sap.DbUserName = Env("SAPDB_USUARIO"); sap.DbPassword = Env("SAPDB_CLAVE"); sap.UserName = Env("SAPB1_USUARIO"); sap.Password = Env("SAPB1_CLAVE");
        if (sld != "") sap.SLDServer = sld;
        if (sap.Connect() != 0 || !sap.Connected)
        {
            string m = "No conectó a " + pais + " (" + server + "/" + db + "): " + sap.GetLastErrorCode() + " " + sap.GetLastErrorDescription();
            Desconectar();
            throw new ConexionException(m);
        }
        Log(pais + ": conectado a " + db + " (" + sap.CompanyName + ")");
    }

    static void Desconectar()
    {
        if (sap == null) return;
        try { if (sap.Connected) { sap.Disconnect(); Log("SAP desconectado"); } } catch { }
        try { Marshal.ReleaseComObject(sap); } catch { }
        sap = null;
    }

    static bool SinConexion(Exception ex)
    {
        try { if (sap == null || !sap.Connected) return true; } catch { return true; }
        return ex.Message.IndexOf("not connected", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    static Recordset Consultar(string q)
    {
        Recordset rs = (Recordset)sap.GetBusinessObject(BoObjectTypes.BoRecordset);
        rs.DoQuery(q);
        return rs;
    }
    static string C(Recordset rs, string campo) { return (Convert.ToString(rs.Fields.Item(campo).Value, INV) ?? "").Trim(); }

    // ---------- Cola en Supabase (REST) ----------

    static List<Dictionary<string, object>> LeerCola(string lote)
    {
        List<Dictionary<string, object>> todas = new List<Dictionary<string, object>>();
        for (int desde = 0; ; desde += 1000)   // Supabase entrega máximo 1000 filas por consulta
        {
            List<Dictionary<string, object>> p = Rest("GET", "select=id,lote_id,pais,almacen_origen,ruta,documento,tipo,fecha_carga,created_at&estado=eq.pendiente&order=id.asc&limit=1000&offset=" + desde +
                                                             (lote == "" ? "" : "&lote_id=eq." + lote), null);
            todas.AddRange(p);
            if (p.Count < 1000) return todas;
        }
    }

    static void Marcar(List<Dictionary<string, object>> filas, string estado, int? docNum, string error)
    {
        if (simular) return;
        Dictionary<string, object> c = new Dictionary<string, object>();
        c["estado"] = estado; c["error_msg"] = error == null ? null : Corta(error, 250);
        if (docNum != null) c["cuadro_docnum"] = docNum.Value.ToString(INV);
        c["completed_at"] = estado == "completado" ? DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ", INV) : null;
        for (int i = 0; i < filas.Count; i += 100)
        {
            List<string> ids = new List<string>();
            foreach (Dictionary<string, object> f in filas.GetRange(i, Math.Min(100, filas.Count - i))) ids.Add(Convert.ToString(f["id"], INV));
            for (int n = 1; ; n++)
            {
                try { Rest("PATCH", "estado=eq.pendiente&id=in.(" + string.Join(",", ids.ToArray()) + ")", c); break; }
                catch (Exception ex)
                {
                    // Sin marcar, la próxima corrida encuentra el cuadro en SAP y solo lo marca (YaExiste).
                    if (n >= 3) throw new Exception("No se pudo marcar la cola (" + estado + (docNum != null ? ", cuadro " + docNum : "") + "): " + ex.Message);
                    System.Threading.Thread.Sleep(2000 * n);
                }
            }
        }
    }

    static List<Dictionary<string, object>> Rest(string metodo, string query, Dictionary<string, object> cuerpo)
    {
        if (simular && metodo != "GET") throw new InvalidOperationException("SIMULAR no escribe en la cola");
        JavaScriptSerializer js = new JavaScriptSerializer(); js.MaxJsonLength = int.MaxValue;
        HttpWebRequest rq = (HttpWebRequest)WebRequest.Create(supaUrl + "/rest/v1/" + TABLA + "?" + query);
        rq.Method = metodo; rq.Timeout = 60000; rq.Accept = "application/json";
        rq.Headers["apikey"] = supaKey;
        if (supaKey.StartsWith("eyJ")) rq.Headers["Authorization"] = "Bearer " + supaKey;   // llave antigua (JWT); las sb_secret_ van solo en apikey
        if (cuerpo != null)
        {
            rq.Headers["Prefer"] = "return=representation"; rq.ContentType = "application/json; charset=utf-8";
            byte[] b = new UTF8Encoding(false).GetBytes(js.Serialize(cuerpo));
            using (Stream s = rq.GetRequestStream()) s.Write(b, 0, b.Length);
        }
        try
        {
            using (WebResponse rp = rq.GetResponse())
            using (StreamReader sr = new StreamReader(rp.GetResponseStream(), Encoding.UTF8))
                return js.Deserialize<List<Dictionary<string, object>>>(sr.ReadToEnd());
        }
        catch (WebException ex)
        {
            if (ex.Response == null) throw;
            using (StreamReader sr = new StreamReader(ex.Response.GetResponseStream(), Encoding.UTF8))
                throw new Exception(metodo + " " + (int)((HttpWebResponse)ex.Response).StatusCode + ": " + sr.ReadToEnd());
        }
    }

    // ---------- Correo al final (opcional): un fallo aquí solo se avisa, los cuadros ya están creados ----------

    static void Correo(string resumen, string detalle)
    {
        string para = Param("CORREO_PARA", "").Trim(), servidor = Param("SMTP_SERVIDOR", "").Trim();
        if (para == "" || servidor == "") return;
        try
        {
            string usr = Env("SMTP_USUARIO");
            using (MailMessage m = new MailMessage())
            using (SmtpClient s = new SmtpClient(servidor, int.Parse(Param("SMTP_PUERTO", "587"), INV)))
            {
                m.From = new MailAddress(usr);
                foreach (string d in para.Split(new[] { ';', ',' }, StringSplitOptions.RemoveEmptyEntries)) m.To.Add(d.Trim());
                m.Subject = "Planificación SAP: " + resumen; m.Body = resumen + "\r\n\r\n" + detalle;
                m.SubjectEncoding = m.BodyEncoding = Encoding.UTF8;
                s.EnableSsl = true; s.Timeout = 30000; s.Credentials = new NetworkCredential(usr, Env("SMTP_CLAVE"));
                s.Send(m);
            }
            Log("Reporte enviado por correo");
        }
        catch (Exception ex) { Log("AVISO correo: " + ex.Message); }
    }

    // ---------- Utilidades ----------

    static void Anotar(StringBuilder sb, Cuadro c, string codigo, string mensaje)
    {
        string l = c.Pais + " " + c.Almacen + " | " + c.Ruta + " -> " + codigo + (mensaje == "" ? "" : ": " + mensaje);
        Log(l); sb.AppendLine(l);
    }

    static string T(Dictionary<string, object> f, string col)
    {
        object v;
        if (!f.TryGetValue(col, out v)) throw new Exception("La cola ya no trae la columna " + col);
        return v == null ? "" : Convert.ToString(v, INV).Trim();
    }
    static string Corta(string s, int n) { s = s ?? ""; return s.Length <= n ? s : s.Substring(0, n); }

    static bool EsLlaveSecreta(string k)
    {
        if (k.StartsWith("sb_secret_")) return true;
        string[] p = k.Split('.');
        if (p.Length != 3) return false;
        try
        {
            string b = p[1].Replace('-', '+').Replace('_', '/');
            b = b.PadRight(b.Length + (4 - b.Length % 4) % 4, '=');
            return Encoding.UTF8.GetString(Convert.FromBase64String(b)).Contains("\"service_role\"");
        }
        catch (FormatException) { return false; }
    }

    static bool SoloDigitos(string s)
    {
        if (s.Length == 0 || s.Length > 9) return false;
        foreach (char c in s) if (c < '0' || c > '9') return false;
        return true;
    }

    static string Env(string n)
    {
        string v = Environment.GetEnvironmentVariable(n);
        if (string.IsNullOrEmpty(v)) throw new ConfigException("Falta la variable " + n + " (¿está asociado el asset al proceso con la variable correcta?)");
        return v;
    }
    static string Param(string clave, string porDefecto)
    {
        string v = Environment.GetEnvironmentVariable("ORQ_PARAM_" + clave);
        if (!string.IsNullOrEmpty(v)) return v;
        if (porDefecto == null) throw new ConfigException("Falta el parámetro " + clave);
        return porDefecto;
    }
    static bool Si(string clave) { return Param(clave, "NO").Trim().ToUpperInvariant() == "SI"; }
    static void Log(string m) { Console.WriteLine(m); }
}

class Cuadro
{
    public string Pais, Almacen, Ruta, FechaCarga = "";
    public DateTime Creado;   // día (hora de Guatemala) en que se encoló la primera fila
    public readonly List<Dictionary<string, object>> Filas = new List<Dictionary<string, object>>(), Dentro = new List<Dictionary<string, object>>();
    public readonly List<Fuera> Fuera = new List<Fuera>();
    public void Sacar(string doc, Dictionary<string, object> fila, string motivo)
    {
        Fuera f = new Fuera(); f.Documento = doc; f.Motivo = motivo; f.Filas.Add(fila); Fuera.Add(f);
    }
}
class Fuera { public string Documento, Motivo; public readonly List<Dictionary<string, object>> Filas = new List<Dictionary<string, object>>(); }
class Linea { public string Tipo, Documento, Cliente, Direccion, Comentario, Asesor, CentroCosto; public decimal Peso; public bool Cancelado; }
class Resultado
{
    public readonly string Codigo, Mensaje; public readonly int DocNum;
    public Resultado(string codigo, int docNum, string mensaje) { Codigo = codigo; DocNum = docNum; Mensaje = mensaje ?? ""; }
}
class ReglaException : Exception { public ReglaException(string m) : base(m) { } }
class ConfigException : Exception { public ConfigException(string m) : base(m) { } }
class ConexionException : Exception { public ConexionException(string m) : base(m) { } }
