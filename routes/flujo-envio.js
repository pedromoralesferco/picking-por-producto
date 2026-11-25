// ============================================================
// Flujo de entrega de OV y TR (lectura de SAP).
//
// Responde, por documento, cómo llega la mercadería al cliente:
//  - Forma de envío de la OV (ORDR.TrnspCode → OSHP): 1 cliente retira, 22 ruta, 71 paquetería…
//  - Si la OV se surte con un traslado: la solicitud de traslado (OWTQ) está ligada al
//    anticipo de la OV, no a la OV:
//        ORDR ←(DPI1.BaseType=17, BaseEntry)— ODPI (solicitud de anticipo) ←(OWTQ.U_Anticipo = ODPI.DocEntry)— OWTQ
//    Caso típico: TR 138 (HUB Escuintla) → 01 (CEDI Zona 5) de una OV que el cliente
//    retira en Zona 5 (forma de envío 1) o que sale en ruta desde Zona 5 (22).
// El TR hereda la forma de envío de su OV; un TR sin anticipo (resurtido a tienda) no tiene.
// ============================================================
const { sql } = require('../db');
const { getSapDb } = require('../config/paises');

const MAX_DOCS = 300;
// Nombre corto de los almacenes que aparecen en las etiquetas.
const ALIAS_ALMACEN = { '138': 'HUB', '01': 'Z5' };
const alias = (w) => ALIAS_ALMACEN[String(w || '').trim()] || String(w || '').trim();

// Código propio (no existe en OSHP): el TR está ligado a una OV CANCELADA (ORDR.CANCELED='Y').
// Pasa cuando se cancela la OV y se rehace otra sin anticipo: el TR sigue vivo pero ya no surte
// a esa OV. Mismo valor en sql/Planificacion_02_Backlog.sql (OVFormaEnvioCodigo).
const OV_CANCELADA = -9;

function envioTexto(codigo, nombre, destino) {
    if (codigo === OV_CANCELADA) return 'OV cancelada';
    if (codigo === 1) return destino ? `Cliente retira en ${alias(destino)}` : 'Cliente retira';
    if (codigo === 22) return destino ? `Ruta desde ${alias(destino)}` : 'Ruta';
    if (codigo === 71) return 'Paquetería';
    return nombre ? String(nombre).trim() : null;
}

// Etiqueta corta: "HUB→Z5 · Cliente retira en Z5", "Ruta", "Cliente retira"…
function etiquetaFlujo(codigo, nombre, traslado) {
    const destino = traslado ? traslado.destino : null;
    const envio = envioTexto(codigo, nombre, destino);
    if (!traslado) return envio;
    const tramo = `${alias(traslado.origen)}→${alias(traslado.destino)}`;
    return envio ? `${tramo} · ${envio}` : tramo;
}

const enteros = (arr) => [...new Set((arr || []).map(v => parseInt(String(v).trim())).filter(v => !isNaN(v) && v > 0))];
// En lotes de MAX_DOCS (límite de parámetros de SQL Server y tamaño de cada consulta al linked server).
const lotes = (arr) => { const out = []; for (let i = 0; i < arr.length; i += MAX_DOCS) out.push(arr.slice(i, i + MAX_DOCS)); return out; };

/**
 * @param pool  pool del app (consulta SAP por el linked server [server-sql])
 * @param pais  'GT' | 'SV' | 'HN'
 * @param docs  { ovs: [DocNum...], trs: [DocNum...] }
 * @returns { ov: { [DocNum]: info }, tr: { [DocNum]: info } }
 *   info OV: { FormaEnvioCodigo, FormaEnvio, Traslados: [{ TR, Origen, Destino, Estado }], Flujo }
 *   info TR: { Origen, Destino, OVVinculada, FormaEnvioCodigo, FormaEnvio, Flujo }  (Flujo null si no tiene OV)
 */
async function getFlujoEnvio(pool, pais, { ovs = [], trs = [] } = {}) {
    const out = { ov: {}, tr: {} };
    const db = getSapDb(pais);
    const ovList = enteros(ovs), trList = enteros(trs);

    for (const lote of lotes(ovList)) {
        const r = pool.request();
        const inP = lote.map((v, i) => { r.input('o' + i, sql.Int, v); return '@o' + i; }).join(',');
        try {
            const q = await r.query(`
                SELECT r.DocNum AS OV, r.TrnspCode, h.TrnspName, q.DocNum AS TR, q.Filler, q.ToWhsCode, q.DocStatus
                FROM [server-sql].[${db}].dbo.ORDR r WITH (NOLOCK)
                LEFT JOIN [server-sql].[${db}].dbo.OSHP h WITH (NOLOCK) ON h.TrnspCode = r.TrnspCode
                LEFT JOIN [server-sql].[${db}].dbo.DPI1 l WITH (NOLOCK) ON l.BaseType = 17 AND l.BaseEntry = r.DocEntry
                LEFT JOIN [server-sql].[${db}].dbo.OWTQ q WITH (NOLOCK) ON q.U_Anticipo = l.DocEntry AND q.CANCELED = 'N'
                WHERE r.DocNum IN (${inP})
                GROUP BY r.DocNum, r.TrnspCode, h.TrnspName, q.DocNum, q.Filler, q.ToWhsCode, q.DocStatus`);
            for (const x of q.recordset) {
                const k = String(x.OV);
                const o = out.ov[k] || (out.ov[k] = { FormaEnvioCodigo: x.TrnspCode, FormaEnvio: x.TrnspName || null, Traslados: [] });
                if (x.TR) o.Traslados.push({ TR: x.TR, Origen: x.Filler, Destino: x.ToWhsCode, Estado: x.DocStatus === 'C' ? 'Cerrado' : 'Abierto' });
            }
        } catch (e) { console.error('getFlujoEnvio (OV) error:', e.message); }
    }
    for (const o of Object.values(out.ov)) {
        o.Traslados.sort((a, b) => (a.Estado === b.Estado ? b.TR - a.TR : (a.Estado === 'Abierto' ? -1 : 1)));
        const t = o.Traslados[0];
        o.Flujo = etiquetaFlujo(o.FormaEnvioCodigo, o.FormaEnvio, t ? { origen: t.Origen, destino: t.Destino } : null);
    }

    for (const lote of lotes(trList)) {
        const r = pool.request();
        const inP = lote.map((v, i) => { r.input('t' + i, sql.Int, v); return '@t' + i; }).join(',');
        try {
            const q = await r.query(`
                SELECT q.DocNum AS TR, q.Filler, q.ToWhsCode, r.DocNum AS OV, r.TrnspCode, h.TrnspName, r.CANCELED AS OVCancelada
                FROM [server-sql].[${db}].dbo.OWTQ q WITH (NOLOCK)
                LEFT JOIN [server-sql].[${db}].dbo.DPI1 l WITH (NOLOCK) ON l.DocEntry = q.U_Anticipo AND l.BaseType = 17
                LEFT JOIN [server-sql].[${db}].dbo.ORDR r WITH (NOLOCK) ON r.DocEntry = l.BaseEntry
                LEFT JOIN [server-sql].[${db}].dbo.OSHP h WITH (NOLOCK) ON h.TrnspCode = r.TrnspCode
                WHERE q.DocNum IN (${inP})
                GROUP BY q.DocNum, q.Filler, q.ToWhsCode, r.DocNum, r.TrnspCode, h.TrnspName, r.CANCELED`);
            for (const x of q.recordset) {
                const k = String(x.TR);
                const cancelada = x.OV && x.OVCancelada === 'Y';
                const prev = out.tr[k];
                // Una OV por TR: la vigente gana sobre la cancelada.
                if (prev && prev.OVVinculada && (cancelada || prev.FormaEnvioCodigo !== OV_CANCELADA)) continue;
                const codigo = !x.OV ? null : (cancelada ? OV_CANCELADA : x.TrnspCode);
                out.tr[k] = {
                    Origen: x.Filler, Destino: x.ToWhsCode, OVVinculada: x.OV || null, OVCancelada: !!cancelada,
                    FormaEnvioCodigo: codigo, FormaEnvio: !x.OV ? null : (cancelada ? 'OV CANCELADA' : (x.TrnspName || null)),
                    Flujo: x.OV ? etiquetaFlujo(codigo, x.TrnspName, { origen: x.Filler, destino: x.ToWhsCode }) : null
                };
            }
        } catch (e) { console.error('getFlujoEnvio (TR) error:', e.message); }
    }
    return out;
}

module.exports = { getFlujoEnvio, etiquetaFlujo, MAX_DOCS, OV_CANCELADA };
