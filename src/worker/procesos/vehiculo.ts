import {
  conflicto,
  faltantesVehiculo,
  huellaVehiculo,
  invalido,
  noEncontrado,
  variablesVehiculo,
  type Repos,
  type Vehiculo,
} from '@poseidon/core';
import { RndcRechazoError } from '@poseidon/rndc-client';
import type { Cierre, ContextoProceso, Proceso, Resultado } from '../proceso.js';
import { asegurarTerceros, nombrando } from './maestros.js';
import { leerTercero } from './tercero.js';

async function leerVehiculo(r: Repos, id: string, opts: { bloquear?: boolean } = {}) {
  const vehiculo = await r.vehiculos.get(id, opts);
  if (!vehiculo) throw noEncontrado('Vehículo no encontrado');
  return vehiculo;
}

function exigirEnviable(v: Vehiculo): void {
  if (!v.activo) throw conflicto('El vehículo está inactivo');
  const faltan = faltantesVehiculo(v);
  if (faltan.length) throw invalido(`Faltan datos para registrar en el RNDC: ${faltan.join(', ')}`);
}

/** Cierra el job comparando lo que hay ahora con lo que quedó registrado en el RNDC. */
const registrado =
  (id: string, huella: string): Cierre =>
  async (r) => {
    const alDia = huellaVehiculo(await leerVehiculo(r, id, { bloquear: true })) === huella;
    // Se guarda la huella de lo enviado; si cambió mientras tanto, el vehículo sigue pendiente.
    await r.vehiculos.update(id, { rndcPayloadHash: huella, rndcSincronizadoAt: alDia ? new Date().toISOString() : null });
    return alDia ? 'listo' : 'pendiente';
  };

/**
 * Registra un vehículo, enviando antes su propietario y su tenedor si hace falta. También lo usan los
 * procesos cuyo documento depende de un vehículo. Un solo job a la vez envía cada vehículo.
 */
export async function enviarVehiculo(ctx: ContextoProceso, vehiculoId: string): Promise<Cierre> {
  const { enTenant, llamar } = ctx;
  const inicial = await enTenant((r) => leerVehiculo(r, vehiculoId));
  const { id } = inicial;
  if (inicial.rndcPayloadHash === huellaVehiculo(inicial)) return registrado(id, inicial.rndcPayloadHash);

  exigirEnviable(inicial);
  if (!(await ctx.reservar(id))) return async () => 'ocupado';
  const maestros = await asegurarTerceros(ctx, [
    ['Propietario', inicial.propietarioId!],
    ['Tenedor', inicial.tenedorId!],
  ]);
  if (maestros !== 'listo') return async () => maestros;

  // Enviar los terceros puede tardar: lo que se manda es el vehículo como está ahora.
  const envio = await enTenant(async (r) => {
    const vehiculo = await leerVehiculo(r, id, { bloquear: true });
    exigirEnviable(vehiculo);
    if (vehiculo.propietarioId !== inicial.propietarioId || vehiculo.tenedorId !== inicial.tenedorId) return null;
    const { nit } = await r.tenant();
    const { tercero: propietario } = await leerTercero(r, vehiculo.propietarioId!);
    const { tercero: tenedor } = await leerTercero(r, vehiculo.tenedorId!);
    // Antes de enviar se borra la huella: si la respuesta se pierde, no se sabe qué quedó en el RNDC.
    await r.vehiculos.update(id, { rndcPayloadHash: null, rndcSincronizadoAt: null });
    return { huella: huellaVehiculo(vehiculo), variables: variablesVehiculo(nit, vehiculo, propietario, tenedor) };
  });
  // Cambió de propietario o tenedor: hay que enviar primero a los nuevos.
  if (!envio) return async () => 'pendiente';

  try {
    await llamar((rndc) => rndc.registrar({ procesoid: 12, variables: envio.variables }), inicial.placa);
  } catch (error) {
    if (!(error instanceof RndcRechazoError)) throw error;
    // Si se corrigió mientras se enviaba, el rechazo es de datos que ya no existen: se envía lo nuevo.
    const actual = await enTenant((r) => leerVehiculo(r, id));
    if (huellaVehiculo(actual) === envio.huella) throw error;
    return async () => 'pendiente';
  }
  return registrado(id, envio.huella);
}

/** Proceso 12: registra el vehículo del job. */
export const sincronizarVehiculo: Proceso = (ctx) => enviarVehiculo(ctx, ctx.job.documentoId);

/** Registra los vehículos que falten, uno a uno, y aplica el resultado de cada uno. */
export async function asegurarVehiculos(ctx: ContextoProceso, vehiculos: [rol: string, id: string][]): Promise<Resultado> {
  let enviados = false;
  for (const [rol, id] of vehiculos) {
    const resultado = await nombrando(rol, async (): Promise<Resultado> => {
      const actual = await ctx.enTenant((r) => leerVehiculo(r, id));
      if (!actual.activo) throw conflicto('el vehículo está inactivo');
      if (actual.rndcPayloadHash === huellaVehiculo(actual)) return 'listo';
      if (enviados && !ctx.hayTiempo()) return 'pendiente';
      enviados = true;
      const cierre = await enviarVehiculo(ctx, id);
      const enviado = await ctx.enTenant(cierre);
      await ctx.liberar(id);
      return enviado;
    });
    if (resultado !== 'listo') return resultado;
  }
  return !enviados || ctx.hayTiempo() ? 'listo' : 'pendiente';
}
