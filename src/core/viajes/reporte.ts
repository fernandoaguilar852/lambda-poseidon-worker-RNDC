import { z } from 'zod';
import { idsVehiculosPorPlaca } from '../manifiestos/service.js';
import type { Manifiesto } from '../manifiestos/model.js';
import { paginationSchema, toPage } from '../shared/pagination.js';
import type { Cond, Repos } from '../shared/ports.js';
import { fecha, id as uuid } from '../shared/schemas.js';
import { igualdades } from '../shared/util.js';
import type { Viaje } from './model.js';

export const filtrosReporteSchema = paginationSchema.extend({
  desde: fecha.optional(),
  hasta: fecha.optional(),
  clienteId: uuid.optional(),
  placa: z.string().toUpperCase().optional(),
  estado: z.string().optional(),
});

/**
 * Una fila por viaje, con lo que antes se llevaba en el Excel de operación. La fecha es la de expedición del
 * manifiesto, así que se pagina sobre manifiestos. Los anulados no entran.
 */
export class ReporteService {
  constructor(private readonly r: Repos) {}

  async viajes(f: z.infer<typeof filtrosReporteSchema>) {
    const where: Cond<Manifiesto>[] = [
      { campo: 'viajeId', op: 'notNull' },
      { campo: 'estado', op: 'ne', valor: 'ANULADO' },
    ];
    if (f.desde) where.push({ campo: 'fechaExpedicion', op: 'gte', valor: f.desde });
    if (f.hasta) where.push({ campo: 'fechaExpedicion', op: 'lte', valor: f.hasta });
    const delViaje: Cond<Viaje>[] = igualdades<Viaje>({ clienteId: f.clienteId, estado: f.estado });
    if (f.placa) delViaje.push({ campo: 'vehiculoId', op: 'in', valor: await idsVehiculosPorPlaca(this.r, f.placa) });
    if (delViaje.length) {
      where.push({ campo: 'viajeId', op: 'in', valor: (await this.r.viajes.find(delViaje)).map((v) => v.id) });
    }
    const { items, total } = await this.r.manifiestos.list(where, f, [
      { campo: 'fechaExpedicion', desc: true },
      { campo: 'consecutivo', desc: true },
    ]);
    return toPage(await this.filas(items), total, f);
  }

  private async filas(manifiestos: Manifiesto[]) {
    if (!manifiestos.length) return [];
    const por = <T extends { id: string }>(filas: T[]) => new Map(filas.map((x) => [x.id, x]));
    const en = (valor: string[]) => ({ campo: 'id' as const, op: 'in' as const, valor });
    const viajeIds = manifiestos.map((m) => m.viajeId!);
    const viajes = por(await this.r.viajes.find([en(viajeIds)]));
    const lista = [...viajes.values()];
    const vehiculos = por(await this.r.vehiculos.find([en(lista.map((v) => v.vehiculoId))]));
    const conductores = por(await this.r.conductores.find([en(lista.map((v) => v.conductorId))]));
    const clientes = por(await this.r.clientes.find([en(lista.map((v) => v.clienteId))]));
    const terceros = por(
      await this.r.terceros.find([
        en([...[...conductores.values(), ...clientes.values()].map((x) => x.terceroId), ...manifiestos.map((m) => m.titularId)]),
      ]),
    );
    const remesas = await this.r.remesas.find(
      [
        { campo: 'viajeId', op: 'in', valor: viajeIds },
        { campo: 'estado', op: 'ne', valor: 'ANULADO' },
      ],
      [{ campo: 'consecutivo' }],
    );
    const nombre = (id?: string) => {
      const t = id ? terceros.get(id) : undefined;
      return t ? [t.nombre, t.primerApellido, t.segundoApellido].filter(Boolean).join(' ') : null;
    };

    return manifiestos.map((m) => {
      const v = viajes.get(m.viajeId!)!;
      return {
        viajeId: v.id,
        estado: v.estado,
        fecha: m.fechaExpedicion,
        cliente: nombre(clientes.get(v.clienteId)?.terceroId),
        placa: vehiculos.get(v.vehiculoId)?.placa ?? null,
        conductor: nombre(conductores.get(v.conductorId)?.terceroId),
        titular: nombre(m.titularId),
        origen: v.origenMunicipio,
        destino: v.destinoMunicipio,
        remesas: remesas
          .filter((x) => x.viajeId === v.id)
          .map((x) => ({ consecutivo: x.consecutivo, radicado: x.radicado, cantidad: x.cantidad })),
        manifiesto: { consecutivo: m.consecutivo, radicado: m.radicado },
        pesoKg: v.pesoKg,
        valorCobrado: v.valorCobrado,
        valorPagadoTercero: v.valorPagadoTercero,
        fletePactado: m.fletePactado,
        retencionFuente: m.retencionFuente,
        retencionIca: m.retencionIca,
        valorNeto: m.valorNeto,
        anticipo: m.anticipo,
        saldo: m.saldo,
        pagoSaldoFecha: m.pagoSaldoFecha,
      };
    });
  }
}
