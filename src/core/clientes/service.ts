import { z } from 'zod';
import { conTercero, idsDeTerceros } from '../shared/con-tercero.js';
import { conflicto } from '../shared/errors.js';
import { paginationSchema, toPage } from '../shared/pagination.js';
import type { Cond, Repos } from '../shared/ports.js';
import { booleanoQuery, id as uuid, reactivar } from '../shared/schemas.js';
import { definidos, igualdades, obtener, obtenerActivo } from '../shared/util.js';
import { ESTADOS_VIAJE_ABIERTO } from '../vehiculos/service.js';
import type { Cliente } from './model.js';

const condiciones = z.record(z.string(), z.json());
export const crearClienteSchema = z.strictObject({ terceroId: uuid, condiciones: condiciones.optional() });
export const editarClienteSchema = z.strictObject({ condiciones, activo: reactivar }).partial();
export const filtrosClienteSchema = paginationSchema.extend({
  q: z.string().min(1).optional(),
  activo: booleanoQuery.optional(),
});

export class ClienteService {
  constructor(private readonly r: Repos) {}

  async listar(f: z.infer<typeof filtrosClienteSchema>) {
    const where: Cond<Cliente>[] = igualdades<Cliente>({ activo: f.activo ?? true });
    if (f.q) where.push({ campo: 'terceroId', op: 'in', valor: await idsDeTerceros(this.r, f.q) });
    const { items, total } = await this.r.clientes.list(where, f, [{ campo: 'createdAt' }]);
    return toPage(await conTercero(this.r, items), total, f);
  }

  async obtener(id: string) {
    return this.vista(await obtener(this.r.clientes, id, 'Cliente'));
  }

  async crear(d: z.infer<typeof crearClienteSchema>) {
    await obtenerActivo(this.r.terceros, d.terceroId, 'Tercero');
    return this.vista(await this.r.clientes.insert(definidos(d)));
  }

  async editar(id: string, cambios: z.infer<typeof editarClienteSchema>) {
    await obtener(this.r.clientes, id, 'Cliente', { bloquear: true });
    return this.vista((await this.r.clientes.update(id, definidos(cambios)))!);
  }

  async desactivar(id: string) {
    await obtener(this.r.clientes, id, 'Cliente', { bloquear: true });
    const abiertos = await this.r.viajes.find([
      { campo: 'estado', op: 'in', valor: ESTADOS_VIAJE_ABIERTO },
      { campo: 'clienteId', op: 'eq', valor: id },
    ]);
    if (abiertos.length) throw conflicto('El cliente tiene viajes abiertos');
    return this.vista((await this.r.clientes.update(id, { activo: false }))!);
  }

  private async vista(fila: Cliente) {
    return (await conTercero(this.r, [fila]))[0]!;
  }
}
