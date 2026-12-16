import { z } from 'zod';
import { conflicto } from '../shared/errors.js';
import { paginationSchema, toPage } from '../shared/pagination.js';
import type { Cond, Repos } from '../shared/ports.js';
import { booleanoQuery, id as uuid, municipio, reactivar, texto } from '../shared/schemas.js';
import { definidos, huella, igualdades, obtener, obtenerActivo, validarMunicipios } from '../shared/util.js';
import type { Sede } from './model.js';

const campos = {
  nombre: texto,
  municipio: municipio.nullable().optional(),
  direccion: texto.nullable().optional(),
  latitud: z.number().min(-90).max(90).nullable().optional(),
  longitud: z.number().min(-180).max(180).nullable().optional(),
};
export const crearSedeSchema = z.strictObject({ terceroId: uuid, codSede: z.string().regex(/^[A-Za-z0-9]{1,10}$/), ...campos });
export const editarSedeSchema = z.strictObject({ ...campos, activo: reactivar.optional() }).partial();
export const filtrosSedeSchema = paginationSchema.extend({
  terceroId: uuid.optional(),
  q: z.string().min(1).optional(),
  activo: booleanoQuery.optional(),
});

const vista = ({ rndcPayloadHash: _, ...s }: Sede) => s;

/** Lo que viaja al RNDC por una sede, incluida la huella de su tercero (que va en el mismo registro). */
export const huellaSede = (huellaDelTercero: string, s: Sede): string =>
  huella({
    tercero: huellaDelTercero,
    codSede: s.codSede,
    nombre: s.nombre,
    municipio: s.municipio,
    direccion: s.direccion,
    latitud: s.latitud,
    longitud: s.longitud,
  });

export class SedeService {
  constructor(private readonly r: Repos) {}

  async listar(f: z.infer<typeof filtrosSedeSchema>) {
    const where: Cond<Sede>[] = igualdades<Sede>({ terceroId: f.terceroId, activo: f.activo ?? true });
    if (f.q) where.push({ campo: 'nombre', op: 'ilike', valor: f.q });
    const { items, total } = await this.r.sedes.list(where, f, [{ campo: 'nombre' }]);
    return toPage(items.map(vista), total, f);
  }

  async obtener(id: string) {
    return vista(await obtener(this.r.sedes, id, 'Sede'));
  }

  async crear(d: z.infer<typeof crearSedeSchema>) {
    await obtenerActivo(this.r.terceros, d.terceroId, 'Tercero');
    await validarMunicipios(this.r.catalogos, d.municipio);
    return vista(await this.r.sedes.insert(definidos(d)));
  }

  async editar(id: string, cambios: z.infer<typeof editarSedeSchema>) {
    await obtener(this.r.sedes, id, 'Sede', { bloquear: true });
    const datos = definidos(cambios);
    await validarMunicipios(this.r.catalogos, datos.municipio);
    const cambiaRndc = Object.keys(datos).some((k) => k !== 'activo');
    return vista((await this.r.sedes.update(id, { ...datos, ...(cambiaRndc && { rndcSincronizadoAt: null }) }))!);
  }

  async desactivar(id: string) {
    await obtener(this.r.sedes, id, 'Sede', { bloquear: true });
    const enUso = await this.r.remesas.find([
      { campo: 'estado', op: 'in', valor: ['BORRADOR', 'EN_COLA', 'RECHAZADO'] },
      {
        o: [
          { campo: 'remitenteSedeId', op: 'eq', valor: id },
          { campo: 'destinatarioSedeId', op: 'eq', valor: id },
          { campo: 'propietarioCargaSedeId', op: 'eq', valor: id },
        ],
      },
    ]);
    if (enUso.length) throw conflicto('La sede está en remesas abiertas');
    return vista((await this.r.sedes.update(id, { activo: false }))!);
  }
}
