import type { CumplidoRemesa } from '../remesas/model.js';
import type { Remesa } from '../remesas/model.js';
import { fechaHoraColombia } from './remesa.js';

/**
 * `DIFERENCIA_CANTIDAD` se envía como cumplido normal: el RNDC la deduce de la cantidad entregada (decisión de
 * Luis, 2026-12-03; sin confirmar con un ejemplo real). `S` es la suspensión.
 */
export const TIPO_CUMPLIDO_REMESA: Record<CumplidoRemesa['tipo'], string> = { NORMAL: 'C', DIFERENCIA_CANTIDAD: 'C', SUSPENSION: 'S' };

/** Campo de la API → variables de fecha y hora del proceso 5 (los seis tiempos vienen siempre en los cumplidos de pruebas). */
const TIEMPOS = [
  ['llegadaCargue', 'FECHALLEGADACARGUE', 'HORALLEGADACARGUEREMESA'],
  ['entradaCargue', 'FECHAENTRADACARGUE', 'HORAENTRADACARGUEREMESA'],
  ['salidaCargue', 'FECHASALIDACARGUE', 'HORASALIDACARGUEREMESA'],
  ['llegadaDescargue', 'FECHALLEGADADESCARGUE', 'HORALLEGADADESCARGUECUMPLIDO'],
  ['entradaDescargue', 'FECHAENTRADADESCARGUE', 'HORAENTRADADESCARGUECUMPLIDO'],
  ['salidaDescargue', 'FECHASALIDADESCARGUE', 'HORASALIDADESCARGUECUMPLIDO'],
] as const;

/** Datos sin los que el RNDC rechaza el cumplido de remesa. Se avisa antes de llamarlo. */
export function faltantesCumplidoRemesa(c: CumplidoRemesa): string[] {
  const faltan: string[] = TIEMPOS.filter(([campo]) => !c[campo]).map(([campo]) => `tiempos.${campo}`);
  if (c.tipo === 'SUSPENSION' && !c.motivoSuspension) faltan.push('motivoSuspension');
  return faltan;
}

/**
 * Variables del proceso 5. `motivoCodigo` es el código del RNDC del motivo de suspensión (catálogo `motivo_suspension`).
 * La unidad es la de la remesa. Los campos vacíos no se envían (la cantidad entregada 0 de una suspensión sí).
 */
export function variablesCumplidoRemesa(nit: string, remesa: Remesa, c: CumplidoRemesa, motivoCodigo: string | null): Record<string, string | number> {
  const todas: Record<string, string | number | null> = {
    NUMNITEMPRESATRANSPORTE: nit,
    CONSECUTIVOREMESA: remesa.consecutivo,
    TIPOCUMPLIDOREMESA: TIPO_CUMPLIDO_REMESA[c.tipo],
    MOTIVOSUSPENSIONREMESA: c.tipo === 'SUSPENSION' ? motivoCodigo : null,
    CANTIDADCARGADA: c.cantidadCargada,
    CANTIDADENTREGADA: c.cantidadEntregada,
    UNIDADMEDIDACAPACIDAD: remesa.unidadMedida,
    OBSERVACIONES: c.observaciones,
  };
  for (const [campo, fecha, hora] of TIEMPOS) {
    const instante = c[campo];
    if (!instante) continue;
    const t = fechaHoraColombia(instante);
    todas[fecha] = t.fecha;
    todas[hora] = t.hora;
  }
  return Object.fromEntries(Object.entries(todas).filter((e): e is [string, string | number] => e[1] !== null && e[1] !== undefined && e[1] !== ''));
}
