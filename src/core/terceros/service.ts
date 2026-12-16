import { z } from 'zod';
import { conflicto, invalido } from '../shared/errors.js';
import { paginationSchema, toPage } from '../shared/pagination.js';
import type { Cond, Repos } from '../shared/ports.js';
import { booleanoQuery, municipio, reactivar, texto, tipoId } from '../shared/schemas.js';
import { definidos, huella, igualdades, obtener, validarMunicipios } from '../shared/util.js';
import { ESTADOS_VIAJE_ABIERTO } from '../vehiculos/service.js';
import type { Conductor } from '../conductores/model.js';
import type { Sede } from '../sedes/model.js';
import { huellaSede } from '../sedes/service.js';
import type { Tercero } from './model.js';

const campos = {
  nombre: texto,
  primerApellido: texto.nullable().optional(),
  segundoApellido: texto.nullable().optional(),
  telefono: texto.nullable().optional(),
  direccion: texto.nullable().optional(),
  municipio: municipio.nullable().optional(),
  regimenSimple: z.boolean().optional(),
};
export const crearTerceroSchema = z.strictObject({ tipoId, numId: z.string().regex(/^[A-Za-z0-9]{3,20}$/), ...campos });
export const editarTerceroSchema = z.strictObject({ ...campos, activo: reactivar.optional() }).partial();
export const filtrosTerceroSchema = paginationSchema.extend({
  q: z.string().min(1).optional(),
  tipoId: tipoId.optional(),
  numId: z.string().optional(),
  activo: booleanoQuery.optional(),
  sincronizado: booleanoQuery.optional(),
});

const vista = ({ rndcPayloadHash: _, ...t }: Tercero) => t;

export class TerceroService {
  constructor(private readonly r: Repos) {}

  async listar(f: z.infer<typeof filtrosTerceroSchema>) {
    const where: Cond<Tercero>[] = igualdades<Tercero>({ tipoId: f.tipoId, numId: f.numId, activo: f.activo ?? true });
    if (f.q) where.push({ o: [{ campo: 'nombre', op: 'ilike', valor: f.q }, { campo: 'numId', op: 'ilike', valor: f.q }] });
    if (f.sincronizado !== undefined) {
      where.push({ campo: 'rndcSincronizadoAt', op: f.sincronizado ? 'notNull' : 'isNull' });
    }
    const { items, total } = await this.r.terceros.list(where, f, [{ campo: 'nombre' }]);
    return toPage(items.map(vista), total, f);
  }

  async obtener(id: string) {
    return vista(await obtener(this.r.terceros, id, 'Tercero'));
  }

  async crear(d: z.infer<typeof crearTerceroSchema>) {
    this.validarPersona(d.tipoId, d.primerApellido);
    await validarMunicipios(this.r.catalogos, d.municipio);
    return vista(await this.r.terceros.insert(definidos(d)));
  }

  async editar(id: string, cambios: z.infer<typeof editarTerceroSchema>) {
    const actual = await obtener(this.r.terceros, id, 'Tercero', { bloquear: true });
    const datos = definidos(cambios);
    this.validarPersona(actual.tipoId, 'primerApellido' in datos ? datos.primerApellido : actual.primerApellido);
    await validarMunicipios(this.r.catalogos, datos.municipio);
    const cambiaRndc = Object.keys(datos).some((k) => k !== 'activo');
    const nuevo = await this.r.terceros.update(id, { ...datos, ...(cambiaRndc && { rndcSincronizadoAt: null }) });
    return vista(nuevo!);
  }

  async desactivar(id: string) {
    await obtener(this.r.terceros, id, 'Tercero', { bloquear: true });
    const abiertos = ['BORRADOR', 'EN_COLA', 'RECHAZADO'];
    const enManifiesto = await this.r.manifiestos.find([
      { campo: 'estado', op: 'in', valor: abiertos },
      { campo: 'titularId', op: 'eq', valor: id },
    ]);
    const enRemesa = await this.r.remesas.find([
      { campo: 'estado', op: 'in', valor: abiertos },
      {
        o: [
          { campo: 'remitenteId', op: 'eq', valor: id },
          { campo: 'destinatarioId', op: 'eq', valor: id },
          { campo: 'propietarioCargaId', op: 'eq', valor: id },
        ],
      },
    ]);
    if (enManifiesto.length || enRemesa.length || (await this.enUsoIndirecto(id, abiertos))) {
      throw conflicto('El tercero está en documentos abiertos');
    }
    return vista((await this.r.terceros.update(id, { activo: false }))!);
  }

  /** Documentos abiertos que lo usan como conductor, cliente, propietario o tenedor. */
  private async enUsoIndirecto(id: string, abiertos: string[]): Promise<boolean> {
    const delTercero = [{ campo: 'terceroId' as const, op: 'eq' as const, valor: id }];
    const conductores = (await this.r.conductores.find(delTercero)).map((x) => x.id);
    const clientes = (await this.r.clientes.find(delTercero)).map((x) => x.id);
    const vehiculos = (
      await this.r.vehiculos.find([
        { o: [{ campo: 'propietarioId', op: 'eq', valor: id }, { campo: 'tenedorId', op: 'eq', valor: id }] },
      ])
    ).map((x) => x.id);
    const viajes = await this.r.viajes.find([
      { campo: 'estado', op: 'in', valor: ESTADOS_VIAJE_ABIERTO },
      {
        o: [
          { campo: 'conductorId', op: 'in', valor: conductores },
          { campo: 'clienteId', op: 'in', valor: clientes },
          { campo: 'vehiculoId', op: 'in', valor: vehiculos },
          { campo: 'remolqueId', op: 'in', valor: vehiculos },
        ],
      },
    ]);
    const manifiestos = await this.r.manifiestos.find([
      { campo: 'estado', op: 'in', valor: abiertos },
      {
        o: [
          { campo: 'conductorId', op: 'in', valor: conductores },
          { campo: 'conductor2Id', op: 'in', valor: conductores },
          { campo: 'vehiculoId', op: 'in', valor: vehiculos },
          { campo: 'remolqueId', op: 'in', valor: vehiculos },
        ],
      },
    ]);
    const remesas = await this.r.remesas.find([
      { campo: 'estado', op: 'in', valor: abiertos },
      { campo: 'clienteId', op: 'in', valor: clientes },
    ]);
    return viajes.length + manifiestos.length + remesas.length > 0 || this.enViajeAbierto(id);
  }

  /** Parte de una remesa o titular de un manifiesto de un viaje abierto, aunque el documento ya esté radicado. */
  private async enViajeAbierto(id: string): Promise<boolean> {
    const remesas = await this.r.remesas.find([
      {
        o: [
          { campo: 'remitenteId', op: 'eq', valor: id },
          { campo: 'destinatarioId', op: 'eq', valor: id },
          { campo: 'propietarioCargaId', op: 'eq', valor: id },
        ],
      },
    ]);
    const manifiestos = await this.r.manifiestos.find([{ campo: 'titularId', op: 'eq', valor: id }]);
    const viajeIds = [...remesas, ...manifiestos].flatMap((x) => (x.viajeId ? [x.viajeId] : []));
    const abiertos = await this.r.viajes.find([
      { campo: 'id', op: 'in', valor: viajeIds },
      { campo: 'estado', op: 'in', valor: ESTADOS_VIAJE_ABIERTO },
    ]);
    return abiertos.length > 0;
  }

  /** Registra en el RNDC (proceso 11) solo si el tercero o sus sedes cambiaron. */
  async sincronizar(id: string) {
    const t = await obtener(this.r.terceros, id, 'Tercero', { bloquear: true });
    if (!t.activo) throw conflicto('El tercero está inactivo');
    const sedes = await this.r.sedes.find([{ campo: 'terceroId', op: 'eq', valor: id }, { campo: 'activo', op: 'eq', valor: true }]);
    const [conductor] = await this.r.conductores.find([{ campo: 'terceroId', op: 'eq', valor: id }]);
    if (!pendientesRndc(t, sedes, conductor).hayPendientes) {
      // Una edición sin cambios reales pudo dejarlo marcado como pendiente.
      if (t.rndcSincronizadoAt === null) await this.r.terceros.update(id, { rndcSincronizadoAt: new Date().toISOString() });
      return { estado: 'YA_SINCRONIZADO' as const };
    }
    return this.r.jobs.encolar({ proceso: 11, documentoTipo: 'tercero', documentoId: id, clave: `${t.tipoId}${t.numId}` });
  }

  private validarPersona(tipo: Tercero['tipoId'], apellido: string | null | undefined) {
    if (tipo !== 'N' && !apellido) throw invalido('primerApellido es obligatorio para personas naturales');
  }
}

/**
 * Qué le falta enviar al RNDC a un tercero con sus sedes activas. Es el único criterio: lo usan la API
 * (si hay que encolar) y el worker (qué enviar).
 */
export function pendientesRndc(t: Tercero, sedes: Sede[], conductor?: Conductor) {
  const huella = huellaTercero(t, conductor);
  const sedesPendientes = sedes.filter((s) => s.rndcSincronizadoAt === null || s.rndcPayloadHash !== huellaSede(huella, s));
  return { huella, sedesPendientes, hayPendientes: huella !== t.rndcPayloadHash || sedesPendientes.length > 0 };
}

/** Todo lo del tercero que viaja en el proceso 11; la licencia solo si es conductor activo. */
export const huellaTercero = (t: Tercero, conductor?: Conductor): string =>
  huella({
    tipoId: t.tipoId,
    numId: t.numId,
    nombre: t.nombre,
    primerApellido: t.primerApellido,
    segundoApellido: t.segundoApellido,
    telefono: t.telefono,
    direccion: t.direccion,
    municipio: t.municipio,
    regimenSimple: t.regimenSimple,
    ...(conductor?.activo && {
      numLicencia: conductor.numLicencia,
      categoriaLicencia: conductor.categoriaLicencia,
      licenciaVence: conductor.licenciaVence,
    }),
  });
