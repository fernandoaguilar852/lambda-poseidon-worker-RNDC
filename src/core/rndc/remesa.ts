import type { Remesa } from '../remesas/model.js';
import type { Sede } from '../sedes/model.js';
import type { Tercero } from '../terceros/model.js';
import { fechaRndc } from './tercero.js';

const COLOMBIA_MS = 5 * 3600 * 1000;

/** Instante → fecha `dd/mm/aaaa` y hora `HH:MM` en Colombia (UTC-5 todo el año). */
export function fechaHoraColombia(instante: string): { fecha: string; hora: string } {
  const local = new Date(Date.parse(instante) - COLOMBIA_MS).toISOString();
  return { fecha: fechaRndc(local.slice(0, 10)), hora: local.slice(11, 16) };
}

/** Quién y en qué sede interviene en la remesa. */
export interface ParteRemesa {
  tercero: Tercero;
  sede: Sede;
}
export interface PartesRemesa {
  remitente: ParteRemesa;
  destinatario: ParteRemesa;
  /** El propietario de la carga; si la remesa no indica otro, es el remitente. */
  propietario: ParteRemesa;
}

/** Tomadores de la póliza (manual v3.0): empresa, generador, remitente, destinatario o ninguno. */
export const TOMADORES_POLIZA = ['E', 'G', 'R', 'D', 'N'] as const;
/** Operaciones con contenedor (cargado o vacío): solo en ellas se informa el peso del contenedor. */
const CON_CONTENEDOR = ['C', 'V'];
/** En contenedor vacío no se reporta la cantidad ni su unidad. */
const SIN_CARGA = 'V';

/** Datos sin los que el RNDC rechaza la remesa (manual v3.0: obligatorios). Se avisa antes de llamarlo. */
export function faltantesRemesa(r: Remesa): string[] {
  const faltan: string[] = [];
  if (!r.productoCodigo) faltan.push('producto.codigo');
  if (!r.citaCargue) faltan.push('citaCargue');
  if (!r.citaDescargue) faltan.push('citaDescargue');
  if (r.polizaDueno && !(TOMADORES_POLIZA as readonly string[]).includes(r.polizaDueno)) faltan.push('poliza.dueno (E, G, R, D o N)');
  if (r.polizaDueno && r.polizaDueno !== 'N') {
    if (!r.polizaNumero) faltan.push('poliza.numero');
    if (!r.polizaCompaniaNit) faltan.push('poliza.companiaNit');
    if (!r.polizaVence) faltan.push('poliza.vence');
  }
  return faltan;
}

/**
 * Variables del proceso 3. Los campos vacíos no se envían. Sin póliza se informa `N` como en las remesas
 * ya registradas de la empresa; los minutos de pacto van siempre (el manual los pide). No se mapean la
 * información de carga previa, el permiso de carga extra (obligatorio para carga extradimensionada o
 * extrapesada: fuera del MVP), el GPS ni los datos de comercio exterior.
 */
export function variablesRemesa(nit: string, r: Remesa, p: PartesRemesa): Record<string, string | number> {
  const cargue = r.citaCargue ? fechaHoraColombia(r.citaCargue) : undefined;
  const descargue = r.citaDescargue ? fechaHoraColombia(r.citaDescargue) : undefined;
  const dueno = r.polizaDueno ?? 'N';
  const conPoliza = dueno !== 'N';
  const todas = {
    NUMNITEMPRESATRANSPORTE: nit,
    CONSECUTIVOREMESA: r.consecutivo,
    CODOPERACIONTRANSPORTE: r.tipoOperacion,
    CODNATURALEZACARGA: r.naturalezaCarga,
    CANTIDADCARGADA: r.tipoOperacion === SIN_CARGA ? null : r.cantidad,
    UNIDADMEDIDACAPACIDAD: r.tipoOperacion === SIN_CARGA ? null : r.unidadMedida,
    CODTIPOEMPAQUE: r.empaque,
    PESOCONTENEDORVACIO: CON_CONTENEDOR.includes(r.tipoOperacion) ? r.pesoContenedorVacio : null,
    MERCANCIAREMESA: r.productoCodigo,
    DESCRIPCIONCORTAPRODUCTO: r.productoDescripcion,
    CODTIPOIDREMITENTE: p.remitente.tercero.tipoId,
    NUMIDREMITENTE: p.remitente.tercero.numId,
    CODSEDEREMITENTE: p.remitente.sede.codSede,
    CODTIPOIDDESTINATARIO: p.destinatario.tercero.tipoId,
    NUMIDDESTINATARIO: p.destinatario.tercero.numId,
    CODSEDEDESTINATARIO: p.destinatario.sede.codSede,
    DUENOPOLIZA: dueno,
    NUMPOLIZATRANSPORTE: conPoliza ? r.polizaNumero : null,
    COMPANIASEGURO: conPoliza ? r.polizaCompaniaNit : null,
    FECHAVENCIMIENTOPOLIZACARGA: conPoliza && r.polizaVence ? fechaRndc(r.polizaVence) : null,
    HORASPACTOCARGA: r.pactoCargueHoras,
    MINUTOSPACTOCARGA: r.pactoCargueMinutos,
    HORASPACTODESCARGUE: r.pactoDescargueHoras,
    MINUTOSPACTODESCARGUE: r.pactoDescargueMinutos,
    CODTIPOIDPROPIETARIO: p.propietario.tercero.tipoId,
    NUMIDPROPIETARIO: p.propietario.tercero.numId,
    CODSEDEPROPIETARIO: p.propietario.sede.codSede,
    ORDENSERVICIOGENERADOR: r.ordenServicioGenerador,
    FECHACITAPACTADACARGUE: cargue?.fecha,
    HORACITAPACTADACARGUE: cargue?.hora,
    FECHACITAPACTADADESCARGUE: descargue?.fecha,
    HORACITAPACTADADESCARGUEREMESA: descargue?.hora,
  };
  return Object.fromEntries(
    Object.entries(todas).filter((e): e is [string, string | number] => e[1] !== null && e[1] !== undefined && e[1] !== ''),
  );
}
