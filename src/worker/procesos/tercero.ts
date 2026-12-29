import { huellaSede, noEncontrado, pendientesRndc, variablesTercero, type Repos, type Sede } from '@poseidon/core';
import { RndcRechazoError } from '@poseidon/rndc-client';
import type { Cierre, ContextoProceso, Proceso } from '../proceso.js';

export async function leerTercero(r: Repos, terceroId: string, opts: { bloquear?: boolean } = {}) {
  const tercero = await r.terceros.get(terceroId, opts);
  if (!tercero) throw noEncontrado('Tercero no encontrado');
  const sedes = await r.sedes.find(
    [{ campo: 'terceroId', op: 'eq', valor: terceroId }, { campo: 'activo', op: 'eq', valor: true }],
    [{ campo: 'codSede' }],
  );
  const [conductor] = await r.conductores.find([{ campo: 'terceroId', op: 'eq', valor: terceroId }]);
  return { tercero, sedes, conductor, ...pendientesRndc(tercero, sedes, conductor) };
}

/**
 * Proceso 11: un registro por sede pendiente (o uno sin sede si el tercero no tiene). El avance se
 * guarda sede por sede, así un reintento continúa donde quedó. También lo usan los procesos cuyo
 * documento depende de un tercero.
 */
export async function enviarTercero(ctx: ContextoProceso, terceroId: string): Promise<Cierre> {
  const { enTenant, llamar, hayTiempo } = ctx;
  if (!(await ctx.reservar(terceroId))) return async () => 'ocupado';
  const { tercero, sedes, conductor, huella, sedesPendientes, nit } = await enTenant(async (r) => ({
    ...(await leerTercero(r, terceroId)),
    nit: (await r.tenant()).nit,
  }));
  const sinSedes = !sedes.length && huella !== tercero.rndcPayloadHash;
  const aEnviar: (Sede | undefined)[] = sinSedes ? [undefined] : sedesPendientes;

  let completo = true;
  for (const [i, sede] of aEnviar.entries()) {
    if (i > 0 && !hayTiempo()) {
      completo = false;
      break;
    }
    // Antes de enviar se borra la huella: si la respuesta se pierde, no se sabe qué quedó en el RNDC y
    // revertir el cambio no debe darlo por sincronizado.
    const marca = await enTenant(async (r) => {
      const pendiente = { rndcPayloadHash: null, rndcSincronizadoAt: null };
      if (!sede) {
        await r.terceros.update(tercero.id, pendiente);
        return null;
      }
      const actual = await r.sedes.get(sede.id, { bloquear: true });
      const marcada = await r.sedes.update(sede.id, pendiente);
      return actual?.updatedAt === sede.updatedAt ? marcada!.updatedAt : null;
    });
    try {
      // Un tercero (o sede) que el RNDC ya tiene nunca se reenvía, ni en el primer envío ni al editarlo: reenviarlo crea otro
      // registro y, en personas con licencia, lo deja sin los datos del RUNT (pasó en pruebas con conductores reales). Se adopta
      // tal como está; los cambios posteriores se hacen en el portal del RNDC.
      if (!(await existeEnRndc(ctx, nit, tercero, sede))) {
        await llamar(
          (rndc) => rndc.registrar({ procesoid: 11, variables: variablesTercero(nit, tercero, sede, conductor) }),
          `${tercero.tipoId}${tercero.numId}`,
        );
      }
    } catch (error) {
      if (!(error instanceof RndcRechazoError)) throw error;
      // Si se corrigió mientras se enviaba, el rechazo es de datos que ya no existen: se envía lo nuevo.
      const corregido = await enTenant(async (r) => {
        const actual = await leerTercero(r, tercero.id);
        if (actual.huella !== huella) return true;
        return sede ? actual.sedes.find((s) => s.id === sede.id)?.updatedAt !== marca : actual.sedes.length > 0;
      });
      if (!corregido) throw error;
      return async () => 'pendiente';
    }
    if (!sede) continue;
    // Se marca solo si la sede no cambió mientras se enviaba.
    await enTenant(async (r) => {
      const actual = await r.sedes.get(sede.id, { bloquear: true });
      if (actual && actual.updatedAt === marca) {
        await r.sedes.update(sede.id, { rndcPayloadHash: huellaSede(huella, sede), rndcSincronizadoAt: new Date().toISOString() });
      }
    });
  }

  return async (r) => {
    // Mismo orden de bloqueo que la API: el tercero antes que el job.
    const actual = await leerTercero(r, tercero.id, { bloquear: true });
    const alDia = actual.huella === huella && actual.sedesPendientes.length === 0;
    // Se guarda la huella de lo enviado; si no está todo al día, el tercero sigue pendiente.
    if (completo) {
      await r.terceros.update(tercero.id, {
        rndcPayloadHash: huella,
        rndcSincronizadoAt: alDia ? new Date().toISOString() : null,
      });
    }
    return completo && alDia ? 'listo' : 'pendiente';
  };
}

/** Consulta de solo lectura: ¿el RNDC ya tiene este tercero con esta sede (0 si no tiene)? */
async function existeEnRndc({ llamar }: ContextoProceso, nit: string, tercero: { tipoId: string; numId: string }, sede: Sede | undefined): Promise<boolean> {
  const docs = await llamar((rndc) =>
    rndc.consultar({
      procesoid: 11,
      campos: ['CODTIPOIDTERCERO', 'NUMIDTERCERO', 'CODSEDETERCERO'],
      documento: { NUMNITEMPRESATRANSPORTE: nit, NUMIDTERCERO: `'${tercero.numId}'` },
    }),
  );
  // Comparación tolerante: un falso negativo reenviaría el tercero y lo duplicaría. La sede se compara como número ('01' = '1').
  const limpio = (v: string | undefined) => (v ?? '').trim().toUpperCase();
  const num = (v: string | undefined) => (/^\d+$/.test(limpio(v)) ? String(Number(limpio(v))) : limpio(v));
  const codSede = num(sede?.codSede ?? '0');
  return docs.some(
    (d) => limpio(d.codtipoidtercero) === limpio(tercero.tipoId) && limpio(d.numidtercero) === limpio(tercero.numId) && num(d.codsedetercero) === codSede,
  );
}

export const sincronizarTercero: Proceso = (ctx) => enviarTercero(ctx, ctx.job.documentoId);
