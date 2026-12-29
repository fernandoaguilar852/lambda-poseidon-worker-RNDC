import type { Manifiesto, CumplidoManifiesto } from '../manifiestos/model.js';
import type { VariablesRndc } from './manifiesto.js';
import { fechaRndc } from './tercero.js';

/**
 * Solo se envía el cumplido normal (`C`): los 117 cumplidos de manifiesto de pruebas lo son y no hay ningún ejemplo de
 * suspensión, así que no se adivinan sus variables.
 */
export const TIPO_CUMPLIDO_MANIFIESTO = 'C';

const adicionales = (c: CumplidoManifiesto): number[] => [c.valorAdicionalFlete, c.valorAdicionalHorasCargue, c.valorAdicionalHorasDescargue];

/** Datos sin los que el cumplido no se puede enviar. Se avisa antes de llamar al RNDC. */
export function faltantesCumplidoManifiesto(c: CumplidoManifiesto): string[] {
  const faltan: string[] = [];
  if (c.tipo !== 'NORMAL') faltan.push('tipo NORMAL (la suspensión del manifiesto no está soportada)');
  if (!c.fechaEntregaDocumentos) faltan.push('fechaEntregaDocumentos');
  if (adicionales(c).some((v) => v > 0) && !c.motivoValorAdicional) faltan.push('motivoValorAdicional');
  if (c.valorDescuentoFlete > 0 && !c.motivoDescuento) faltan.push('motivoDescuento');
  return faltan;
}

/**
 * Variables del proceso 6. La retención en la fuente es la del manifiesto radicado (el RNDC la repite en el cumplido).
 * Los valores en 0 y los campos vacíos no se envían.
 */
export function variablesCumplidoManifiesto(nit: string, m: Manifiesto, c: CumplidoManifiesto): VariablesRndc {
  const hayAdicional = adicionales(c).some((v) => v > 0);
  const hayDescuento = c.valorDescuentoFlete > 0;
  const todas: VariablesRndc = {
    NUMNITEMPRESATRANSPORTE: nit,
    NUMMANIFIESTOCARGA: m.consecutivo,
    TIPOCUMPLIDOMANIFIESTO: TIPO_CUMPLIDO_MANIFIESTO,
    FECHAENTREGADOCUMENTOS: c.fechaEntregaDocumentos ? fechaRndc(c.fechaEntregaDocumentos) : undefined,
    VALORADICIONALHORASCARGUE: c.valorAdicionalHorasCargue,
    VALORADICIONALHORASDESCARGUE: c.valorAdicionalHorasDescargue,
    VALORADICIONALFLETE: c.valorAdicionalFlete,
    MOTIVOVALORADICIONAL: hayAdicional ? (c.motivoValorAdicional ?? undefined) : undefined,
    VALORDESCUENTOFLETE: c.valorDescuentoFlete,
    MOTIVOVALORDESCUENTOMANIFIESTO: hayDescuento ? (c.motivoDescuento ?? undefined) : undefined,
    VALORSOBREANTICIPO: c.valorSobreAnticipo,
    RETENCIONFUENTEMANIFIESTO: m.retencionFuente,
    OBSERVACIONES: c.observaciones ?? undefined,
  };
  return Object.fromEntries(
    Object.entries(todas).filter(([campo, v]) => v !== undefined && v !== '' && !(v === 0 && campo !== 'RETENCIONFUENTEMANIFIESTO')),
  );
}
