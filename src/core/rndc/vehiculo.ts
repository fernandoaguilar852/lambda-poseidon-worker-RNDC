import type { Tercero } from '../terceros/model.js';
import type { Vehiculo } from '../vehiculos/model.js';
import { fechaRndc } from './tercero.js';

/** Unidad de medida de la capacidad: 1 = kilogramos, la unidad en que se guarda el peso. */
const KILOGRAMOS = 1;

/**
 * El código de línea del RNDC solo es único dentro de su marca, por eso el catálogo lo guarda como `marca:linea`
 * (por ejemplo `23:8`). Al RNDC se le envía únicamente la línea. Un código sin `:` se envía tal cual.
 */
export const codigoLineaRndc = (linea: string | null | undefined): string | null | undefined =>
  typeof linea === 'string' && linea.includes(':') ? linea.slice(linea.lastIndexOf(':') + 1) : linea;

const CONFIGURACIONES_CON_CAPACIDAD = ['50', '55', '56', '64', '74', '85'];

/** Variables del proceso 12. Los campos vacíos no se envían, ni los de motor en un remolque. */
export function variablesVehiculo(nit: string, v: Vehiculo, propietario: Tercero, tenedor: Tercero): Record<string, string | number> {
  const motor = v.esRemolque ? undefined : v;
  const todas = {
    NUMNITEMPRESATRANSPORTE: nit,
    NUMPLACA: v.placa,
    CODCONFIGURACIONUNIDADCARGA: v.configuracion,
    CODMARCAVEHICULOCARGA: v.marca,
    CODLINEAVEHICULOCARGA: codigoLineaRndc(motor?.linea),
    ANOFABRICACIONVEHICULOCARGA: v.anioFabricacion,
    CODTIPOIDPROPIETARIO: propietario.tipoId,
    NUMIDPROPIETARIO: propietario.numId,
    CODTIPOIDTENEDOR: tenedor.tipoId,
    NUMIDTENEDOR: tenedor.numId,
    CODTIPOCOMBUSTIBLE: motor?.combustible,
    PESOVEHICULOVACIO: v.pesoVacioKg === null ? null : Math.round(v.pesoVacioKg),
    CODCOLORVEHICULOCARGA: motor?.color,
    CODTIPOCARROCERIA: v.carroceria,
    NUMNITASEGURADORASOAT: motor?.soatAseguradoraNit,
    FECHAVENCIMIENTOSOAT: motor?.soatVence && fechaRndc(motor.soatVence),
    NUMSEGUROSOAT: motor?.soatNumero,
    // Capacidad de carga en kg: el RNDC la exige (3 a 5 dígitos) en las configuraciones 50, 55, 56, 64, 74 y 85.
    CAPACIDADUNIDADCARGA: v.capacidadKg != null && CONFIGURACIONES_CON_CAPACIDAD.includes(String(v.configuracion)) ? Math.round(v.capacidadKg) : null,
    UNIDADMEDIDACAPACIDAD: KILOGRAMOS,
  };
  return Object.fromEntries(
    Object.entries(todas).filter((e): e is [string, string | number] => e[1] !== null && e[1] !== undefined && e[1] !== ''),
  );
}
