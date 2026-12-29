import type { VariablesRndc } from './manifiesto.js';

/** Proceso 9. `A` anula; `L` (liberar para transbordo) no se usa. */
export const variablesAnulacionRemesa = (nit: string, consecutivo: string, motivoCodigo: string, observaciones: string): VariablesRndc => ({
  NUMNITEMPRESATRANSPORTE: nit,
  CONSECUTIVOREMESA: consecutivo,
  MOTIVOREVERSAREMESA: 'A',
  MOTIVOANULACIONREMESA: motivoCodigo,
  OBSERVACIONES: observaciones,
});

/** Proceso 32. */
export const variablesAnulacionManifiesto = (nit: string, consecutivo: string, motivoCodigo: string, observaciones: string): VariablesRndc => ({
  NUMNITEMPRESATRANSPORTE: nit,
  NUMMANIFIESTOCARGA: consecutivo,
  MOTIVOANULACIONMANIFIESTO: motivoCodigo,
  OBSERVACIONES: observaciones,
});
