import { z } from 'zod';
import { conTercero, idsDeTerceros } from '../shared/con-tercero.js';
import { conflicto, invalido } from '../shared/errors.js';
import { paginationSchema, toPage } from '../shared/pagination.js';
import type { Cond, Repos } from '../shared/ports.js';
import { booleanoQuery, fecha, id as uuid, reactivar, texto } from '../shared/schemas.js';
import { codificar, decodificar, definidos, igualdades, obtener, obtenerActivo, type MapaCatalogo } from '../shared/util.js';
import { ESTADOS_VIAJE_ABIERTO } from '../vehiculos/service.js';
import type { Conductor } from './model.js';

const CATALOGOS: MapaCatalogo = { categoriaLicencia: 'categoria_licencia' };
const campos = {
  numLicencia: texto.nullable().optional(),
  categoriaLicencia: texto.nullable().optional(),
  licenciaVence: fecha.nullable().optional(),
};
export const crearConductorSchema = z.strictObject({ terceroId: uuid, ...campos });
export const editarConductorSchema = z.strictObject({ ...campos, activo: reactivar.optional() }).partial();
export const filtrosConductorSchema = paginationSchema.extend({
  q: z.string().min(1).optional(),
  licenciaVenceAntes: fecha.optional(),
  activo: booleanoQuery.optional(),
});

export class ConductorService {
  constructor(private readonly r: Repos) {}

  async listar(f: z.infer<typeof filtrosConductorSchema>) {
    const where: Cond<Conductor>[] = igualdades<Conductor>({ activo: f.activo ?? true });
    if (f.licenciaVenceAntes) where.push({ campo: 'licenciaVence', op: 'lte', valor: f.licenciaVenceAntes });
    if (f.q) where.push({ campo: 'terceroId', op: 'in', valor: await idsDeTerceros(this.r, f.q) });
    const { items, total } = await this.r.conductores.list(where, f, [{ campo: 'createdAt' }]);
    return toPage(await this.vistas(items), total, f);
  }

  async obtener(id: string) {
    return this.vista(await obtener(this.r.conductores, id, 'Conductor'));
  }

  async crear(d: z.infer<typeof crearConductorSchema>) {
    const tercero = await obtenerActivo(this.r.terceros, d.terceroId, 'Tercero');
    if (tercero.tipoId === 'N') throw invalido('Un conductor debe ser persona natural');
    const datos = await codificar(this.r.catalogos, definidos(d), CATALOGOS);
    const conductor = await this.r.conductores.insert(datos);
    await this.pendienteDeSincronizar(d.terceroId);
    return this.vista(conductor);
  }

  async editar(id: string, cambios: z.infer<typeof editarConductorSchema>) {
    await obtener(this.r.conductores, id, 'Conductor', { bloquear: true });
    const datos = await codificar(this.r.catalogos, definidos(cambios), CATALOGOS);
    const conductor = (await this.r.conductores.update(id, datos))!;
    await this.pendienteDeSincronizar(conductor.terceroId);
    return this.vista(conductor);
  }

  async desactivar(id: string) {
    await obtener(this.r.conductores, id, 'Conductor', { bloquear: true });
    const viajes = await this.r.viajes.find([
      { campo: 'estado', op: 'in', valor: ESTADOS_VIAJE_ABIERTO },
      { campo: 'conductorId', op: 'eq', valor: id },
    ]);
    const manifiestos = await this.r.manifiestos.find([
      { campo: 'estado', op: 'in', valor: ['BORRADOR', 'EN_COLA', 'RECHAZADO'] },
      { o: [{ campo: 'conductorId', op: 'eq', valor: id }, { campo: 'conductor2Id', op: 'eq', valor: id }] },
    ]);
    if (viajes.length || manifiestos.length) throw conflicto('El conductor está en un viaje o manifiesto abierto');
    const conductor = (await this.r.conductores.update(id, { activo: false }))!;
    await this.pendienteDeSincronizar(conductor.terceroId);
    return this.vista(conductor);
  }

  /** La licencia viaja con el tercero en el proceso 11. */
  private async pendienteDeSincronizar(terceroId: string) {
    await this.r.terceros.update(terceroId, { rndcSincronizadoAt: null });
  }

  private async vistas(filas: Conductor[]) {
    return conTercero(this.r, await decodificar(this.r.catalogos, filas, CATALOGOS));
  }

  private async vista(fila: Conductor) {
    return (await this.vistas([fila]))[0]!;
  }
}
