import { CLAVE_RETENCION_ICA, MAXIMO_ICA_POR_MIL } from '../manifiestos/liquidacion.js';
import type { Manifiesto } from '../manifiestos/model.js';
import type { Tercero } from '../terceros/model.js';
import type { Vehiculo } from '../vehiculos/model.js';
import { fechaRndc } from './tercero.js';

/** Variables del RNDC: valores sueltos o sub-estructuras (como `REMESASMAN`). */
export interface VariablesRndc {
  [nombre: string]: string | number | VariablesRndc | VariablesRndc[] | undefined;
}

/** Quién y qué interviene en el manifiesto, ya leídos. */
export interface PartesManifiesto {
  titular: Tercero;
  conductor: Tercero;
  conductor2: Tercero | null;
  vehiculo: Vehiculo;
  remolque: Vehiculo | null;
  /** Tenedor del vehículo: si es la propia empresa, no se reportan flete ni anticipo. */
  tenedor: Tercero;
  /** Consecutivos de las remesas amparadas, en su orden. */
  remesas: string[];
}

/** ¿El tercero es la propia empresa de transporte? El NIT puede traer o no el dígito de verificación. */
export const esLaEmpresa = (t: Tercero, nit: string): boolean => t.tipoId === 'N' && (t.numId === nit || (nit.length === 10 && t.numId === nit.slice(0, -1)));

/** Tarifa de ICA por mil con la que se liquidó el manifiesto. */
export const tarifaIca = (m: Manifiesto): number | undefined => {
  const t = m.parametrosAplicados[CLAVE_RETENCION_ICA];
  return typeof t === 'number' ? t : undefined;
};

/** Datos sin los que el RNDC rechaza el manifiesto (manual v3.0: obligatorios). Se avisa antes de llamarlo. */
export function faltantesManifiesto(m: Manifiesto): string[] {
  const faltan: string[] = [];
  if (!m.pagoSaldoMunicipio) faltan.push('pagoSaldo.municipio');
  if (!m.pagoSaldoFecha) faltan.push('pagoSaldo.fecha');
  if (!m.responsablePagoCargue) faltan.push('responsablePagoCargue');
  if (!m.responsablePagoDescargue) faltan.push('responsablePagoDescargue');
  const ica = tarifaIca(m);
  if (ica === undefined) faltan.push(`parametrosAplicados.${CLAVE_RETENCION_ICA}`);
  else if (ica < 0 || ica > MAXIMO_ICA_POR_MIL) faltan.push(`${CLAVE_RETENCION_ICA} entre 0 y ${MAXIMO_ICA_POR_MIL}`);
  return faltan;
}

/**
 * Variables del proceso 4. Los campos vacíos no se envían. La retención de ICA es la **tarifa por mil**,
 * no pesos. Según el manual v3.0 no se reportan el flete ni el anticipo si el tenedor del vehículo es la
 * propia empresa, ni el ICA si el titular lo es.
 */
export function variablesManifiesto(nit: string, m: Manifiesto, p: PartesManifiesto): VariablesRndc {
  const tenedorEmpresa = esLaEmpresa(p.tenedor, nit);
  const ica = tarifaIca(m);
  const todas: VariablesRndc = {
    NUMNITEMPRESATRANSPORTE: nit,
    NUMMANIFIESTOCARGA: m.consecutivo,
    CODOPERACIONTRANSPORTE: m.tipoOperacion,
    FECHAEXPEDICIONMANIFIESTO: fechaRndc(m.fechaExpedicion),
    CODMUNICIPIOORIGENMANIFIESTO: m.origenMunicipio,
    CODMUNICIPIODESTINOMANIFIESTO: m.destinoMunicipio,
    CODIDTITULARMANIFIESTO: p.titular.tipoId,
    NUMIDTITULARMANIFIESTO: p.titular.numId,
    NUMPLACA: p.vehiculo.placa,
    NUMPLACAREMOLQUE: p.remolque?.placa,
    CODIDCONDUCTOR: p.conductor.tipoId,
    NUMIDCONDUCTOR: p.conductor.numId,
    CODIDCONDUCTOR2: p.conductor2?.tipoId,
    NUMIDCONDUCTOR2: p.conductor2?.numId,
    VALORFLETEPACTADOVIAJE: tenedorEmpresa ? undefined : m.fletePactado,
    RETENCIONFUENTEMANIFIESTO: m.retencionFuente,
    RETENCIONICAMANIFIESTOCARGA: esLaEmpresa(p.titular, nit) || ica === undefined ? undefined : Number(ica.toFixed(2)),
    VALORANTICIPOMANIFIESTO: tenedorEmpresa || m.anticipo === 0 ? undefined : m.anticipo,
    CODMUNICIPIOPAGOSALDO: m.pagoSaldoMunicipio ?? undefined,
    FECHAPAGOSALDOMANIFIESTO: m.pagoSaldoFecha ? fechaRndc(m.pagoSaldoFecha) : undefined,
    CODRESPONSABLEPAGOCARGUE: m.responsablePagoCargue ?? undefined,
    CODRESPONSABLEPAGODESCARGUE: m.responsablePagoDescargue ?? undefined,
    NITMONITOREOFLOTA: m.nitMonitoreoFlota ?? undefined,
    ACEPTACIONELECTRONICA: m.aceptacionElectronica ? 'SI' : 'NO',
    OBSERVACIONES: m.observaciones ?? undefined,
    CODVIA: m.viaCodigo ?? undefined,
    REMESASMAN: { '@procesoid': '43', REMESA: p.remesas.map((c) => ({ CONSECUTIVOREMESA: c })) },
  };
  return Object.fromEntries(Object.entries(todas).filter(([, v]) => v !== undefined && v !== ''));
}
