import type { Conductor } from '../conductores/model.js';
import type { Sede } from '../sedes/model.js';
import type { Tercero } from '../terceros/model.js';

/** `AAAA-MM-DD` → `dd/mm/aaaa`, el formato de fechas del RNDC. */
export const fechaRndc = (iso: string): string => iso.split('-').reverse().join('/');

/**
 * Variables del proceso 11. Los campos vacíos no se envían. Obligatoriedad y formatos se confirman
 * contra el RNDC de pruebas (el diccionario de wstest solo da los nombres).
 */
export function variablesTercero(nit: string, t: Tercero, sede?: Sede, conductor?: Conductor): Record<string, string | number> {
  const licencia = conductor?.activo ? conductor : undefined;
  const todas = {
    NUMNITEMPRESATRANSPORTE: nit,
    CODTIPOIDTERCERO: t.tipoId,
    NUMIDTERCERO: t.numId,
    NOMIDTERCERO: t.nombre,
    PRIMERAPELLIDOIDTERCERO: t.primerApellido,
    SEGUNDOAPELLIDOIDTERCERO: t.segundoApellido,
    NUMTELEFONOCONTACTO: t.telefono,
    NOMENCLATURADIRECCION: sede?.direccion ?? t.direccion,
    CODMUNICIPIORNDC: sede?.municipio ?? t.municipio,
    CODSEDETERCERO: sede?.codSede,
    NOMSEDETERCERO: sede?.nombre,
    NUMLICENCIACONDUCCION: licencia?.numLicencia,
    CODCATEGORIALICENCIACONDUCCION: licencia?.categoriaLicencia,
    FECHAVENCIMIENTOLICENCIA: licencia?.licenciaVence && fechaRndc(licencia.licenciaVence),
    LATITUD: sede?.latitud,
    LONGITUD: sede?.longitud,
    REGIMENSIMPLE: t.regimenSimple ? 'S' : null,
  };
  return Object.fromEntries(
    Object.entries(todas).filter((e): e is [string, string | number] => e[1] !== null && e[1] !== undefined && e[1] !== ''),
  );
}
