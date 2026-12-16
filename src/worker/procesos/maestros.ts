import { conflicto, DomainError, regla } from '@poseidon/core';
import { RndcRechazoError, RndcValidacionError } from '@poseidon/rndc-client';
import type { ContextoProceso, Resultado } from '../proceso.js';
import { enviarTercero, leerTercero } from './tercero.js';

/** Un rechazo del maestro del que depende el documento se informa diciendo cuál fue. */
export async function nombrando<T>(rol: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const rechazo = [RndcRechazoError, RndcValidacionError, DomainError].some((tipo) => error instanceof tipo);
    throw rechazo ? regla(`${rol}: ${(error as Error).message}`) : error;
  }
}

/** Registra los terceros que falten, uno a uno. */
export async function asegurarTerceros(ctx: ContextoProceso, terceros: [rol: string, id: string][]): Promise<Resultado> {
  let enviados = false;
  for (const [rol, id] of terceros) {
    const resultado = await nombrando(rol, async (): Promise<Resultado> => {
      const actual = await ctx.enTenant((r) => leerTercero(r, id));
      if (!actual.tercero.activo) throw conflicto('el tercero está inactivo');
      if (!actual.hayPendientes) return 'listo';
      if (enviados && !ctx.hayTiempo()) return 'pendiente';
      enviados = true;
      const cierre = await enviarTercero(ctx, id);
      const enviado = await ctx.enTenant(cierre);
      await ctx.liberar(id);
      return enviado;
    });
    if (resultado !== 'listo') return resultado;
  }
  return !enviados || ctx.hayTiempo() ? 'listo' : 'pendiente';
}

