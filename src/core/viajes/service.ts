import { z } from 'zod';
import { idsConductoresPorDocumento, idsVehiculosPorPlaca, manifiestoDeViajeSchema, cumplidoManifiestoSchema, ManifiestoService } from '../manifiestos/service.js';
import { cumplidoRemesaDeViajeSchema, remesaDeViajeSchema, RemesaService } from '../remesas/service.js';
import { conflicto, invalido } from '../shared/errors.js';
import { paginationSchema, toPage } from '../shared/pagination.js';
import type { Cond, Repos } from '../shared/ports.js';
import { cantidad, dinero, fecha, id as uuid, municipio, textoLargo } from '../shared/schemas.js';
import { igualdades, obtener, obtenerActivo, rangoFechaHora } from '../shared/util.js';
import type { Viaje } from './model.js';

export const crearViajeSchema = z.strictObject({
  clienteId: uuid,
  origenMunicipio: municipio,
  destinoMunicipio: municipio,
  vehiculoId: uuid,
  remolqueId: uuid.nullable().optional(),
  conductorId: uuid,
  valorCobrado: dinero.optional(),
  valorPagadoTercero: dinero.optional(),
  pesoKg: cantidad.nullable().optional(),
  observaciones: textoLargo.nullable().optional(),
  remesas: z.array(remesaDeViajeSchema).min(1).max(100),
  manifiesto: manifiestoDeViajeSchema,
});
export const cumplirViajeSchema = z.strictObject({
  remesas: z.array(cumplidoRemesaDeViajeSchema).min(1).max(100),
  manifiesto: cumplidoManifiestoSchema,
});
export const filtrosViajeSchema = paginationSchema.extend({
  estado: z.string().optional(),
  clienteId: uuid.optional(),
  placa: z.string().toUpperCase().optional(),
  conductorNumId: z.string().optional(),
  desde: fecha.optional(),
  hasta: fecha.optional(),
  consecutivo: z.string().optional(),
  radicado: z.coerce.number().int().positive().optional(),
});

export class ViajeService {
  private readonly remesas: RemesaService;
  private readonly manifiestos: ManifiestoService;

  constructor(
    private readonly r: Repos,
    private readonly usuarioId: string | null = null,
  ) {
    this.remesas = new RemesaService(r, usuarioId);
    this.manifiestos = new ManifiestoService(r, usuarioId);
  }

  /** Crea viaje, remesas y manifiesto en una sola transacción: todo o nada. */
  async crear(d: z.infer<typeof crearViajeSchema>) {
    const { remesas, manifiesto, ...v } = d;
    await obtenerActivo(this.r.clientes, v.clienteId, 'Cliente');
    await obtenerActivo(this.r.conductores, v.conductorId, 'Conductor');
    await obtenerActivo(this.r.vehiculos, v.vehiculoId, 'Vehículo');
    const ruta = {
      origenMunicipio: v.origenMunicipio,
      destinoMunicipio: v.destinoMunicipio,
      vehiculoId: v.vehiculoId,
      remolqueId: v.remolqueId ?? null,
      conductorId: v.conductorId,
    };
    // El manifiesto valida ruta, remolque y municipios; se validan antes los municipios del viaje por la llave foránea.
    for (const m of [v.origenMunicipio, v.destinoMunicipio]) {
      if (!(await this.r.catalogos.existeMunicipio(m))) throw invalido(`Municipio ${m} no existe en el catálogo`);
    }
    const viaje = await this.r.viajes.insert({
      ...ruta,
      clienteId: v.clienteId,
      valorCobrado: v.valorCobrado ?? 0,
      valorPagadoTercero: v.valorPagadoTercero ?? manifiesto.valores.fletePactado,
      pesoKg: v.pesoKg ?? null,
      observaciones: v.observaciones ?? null,
      createdBy: this.usuarioId,
    });
    const creadas: string[] = [];
    for (const remesa of remesas) {
      creadas.push((await this.remesas.crear({ ...remesa, viajeId: viaje.id, clienteId: v.clienteId })).id);
    }
    await this.manifiestos.crear({ ...manifiesto, ...ruta, viajeId: viaje.id, remesaIds: creadas });
    return this.detalle(viaje);
  }

  async obtener(id: string) {
    return this.detalle(await obtener(this.r.viajes, id, 'Viaje'));
  }

  /** Encola las remesas; el worker encola el manifiesto cuando todas queden radicadas. */
  async radicar(id: string) {
    const viaje = await obtener(this.r.viajes, id, 'Viaje', { bloquear: true });
    const reintento = viaje.estado === 'ERROR_RNDC';
    // REMESA_RADICADA: se anuló el manifiesto y se expidió otro.
    if (!['BORRADOR', 'REMESA_RADICADA'].includes(viaje.estado) && !reintento) throw conflicto(`El viaje está en estado ${viaje.estado}`);
    if (viaje.anulacionEstado === 'PENDIENTE') throw conflicto('El viaje tiene una anulación en trámite');
    const remesas = await this.bloquearRemesas(id);
    const manifiesto = await this.manifiestoDe(id);
    if (!manifiesto) throw conflicto('El viaje no tiene manifiesto');
    const m = (await this.r.manifiestos.get(manifiesto.id, { bloquear: true }))!;
    await this.manifiestos.exigirRemesasDelViaje(m.id, id);
    const jobs = [];
    for (const remesa of remesas.filter((x) => ['BORRADOR', 'RECHAZADO'].includes(x.estado))) {
      await this.r.remesas.update(remesa.id, { estado: 'EN_COLA', rndcError: null });
      const job = await this.r.jobs.encolar({
        proceso: 3,
        documentoTipo: 'remesa',
        documentoId: remesa.id,
        clave: remesa.consecutivo,
      });
      jobs.push({ ...job, documento: 'remesa', documentoId: remesa.id, proceso: 3 });
    }
    let estado: Viaje['estado'] = 'REMESA_PENDIENTE';
    if (!jobs.length) {
      // Reintento con las remesas ya radicadas: falta el manifiesto.
      if (!['BORRADOR', 'RECHAZADO'].includes(m.estado) || remesas.some((x) => x.estado !== 'RADICADO')) {
        throw conflicto('No hay documentos pendientes por radicar');
      }
      await this.r.manifiestos.update(m.id, { estado: 'BORRADOR', rndcError: null });
      const job = await this.manifiestos.radicar(m.id);
      jobs.push({ ...job, documento: 'manifiesto', documentoId: m.id, proceso: 4 });
      estado = 'MANIFIESTO_PENDIENTE';
    }
    await this.r.viajes.update(id, { estado, estadoAntesError: null });
    return { jobs };
  }

  /**
   * Encola los cumplidos de remesa; el del manifiesto queda guardado hasta que el worker lo encole.
   * Tras un rechazo reintenta solo lo pendiente: lo ya radicado o en cola se omite.
   */
  async cumplir(id: string, d: z.infer<typeof cumplirViajeSchema>) {
    const viaje = await obtener(this.r.viajes, id, 'Viaje', { bloquear: true });
    if (viaje.anulacionEstado === 'PENDIENTE') throw conflicto('El viaje tiene una anulación en trámite');
    const paso = viaje.estado === 'ERROR_RNDC' ? viaje.estadoAntesError : viaje.estado;
    const reintento = viaje.estado === 'ERROR_RNDC';
    if (paso !== 'MANIFIESTO_RADICADO' && !(reintento && paso === 'REMESA_CUMPLIDA')) {
      throw conflicto(`El viaje está en estado ${viaje.estado}`);
    }
    const remesas = await this.bloquearRemesas(id);
    const previos = await this.r.cumplidosRemesa.find([{ campo: 'remesaId', op: 'in', valor: remesas.map((x) => x.id) }]);
    const hechas = new Set(
      reintento ? previos.filter((c) => ['EN_COLA', 'RADICADO'].includes(c.estado)).map((c) => c.remesaId) : [],
    );
    const recibidas = new Set(d.remesas.map((x) => x.remesaId));
    const propias = new Set(remesas.map((x) => x.id));
    const faltan = remesas.some((x) => !hechas.has(x.id) && !recibidas.has(x.id));
    if (recibidas.size !== d.remesas.length || faltan || [...recibidas].some((x) => !propias.has(x))) {
      throw invalido('Debe enviar exactamente un cumplido por cada remesa del viaje');
    }
    const manifiesto = await this.manifiestoDe(id);
    if (!manifiesto) throw conflicto('El viaje no tiene manifiesto');
    const jobs = [];
    for (const { remesaId, ...cumplido } of d.remesas.filter((x) => !hechas.has(x.remesaId))) {
      const job = await this.remesas.cumplir(remesaId, cumplido);
      jobs.push({ ...job, documento: 'cumplido_remesa', documentoId: remesaId, proceso: 5 });
    }
    if (!jobs.length && previos.every((c) => c.estado === 'RADICADO')) {
      // Solo falta el cumplido del manifiesto.
      const job = await this.manifiestos.cumplir(manifiesto.id, d.manifiesto);
      jobs.push({ ...job, documento: 'cumplido_manifiesto', documentoId: manifiesto.id, proceso: 6 });
    } else {
      if (!jobs.length) throw conflicto('Hay cumplidos de remesa en cola; espere su resultado');
      await this.manifiestos.guardarCumplido(manifiesto.id, d.manifiesto, 'BORRADOR');
    }
    if (reintento) await this.r.viajes.update(id, { estado: paso, estadoAntesError: null });
    return { jobs };
  }

  /** Resumen para la tabla de control (reemplaza el Excel CONTROL GENERAL). */
  async listar(f: z.infer<typeof filtrosViajeSchema>) {
    const where: Cond<Viaje>[] = [
      ...igualdades<Viaje>({ estado: f.estado, clienteId: f.clienteId }),
      ...rangoFechaHora<Viaje>('createdAt', f.desde, f.hasta),
    ];
    if (f.placa) where.push({ campo: 'vehiculoId', op: 'in', valor: await idsVehiculosPorPlaca(this.r, f.placa) });
    if (f.conductorNumId) {
      where.push({ campo: 'conductorId', op: 'in', valor: await idsConductoresPorDocumento(this.r, f.conductorNumId) });
    }
    if (f.consecutivo !== undefined || f.radicado !== undefined) {
      const cond = igualdades<{ consecutivo: string; radicado: number }>({ consecutivo: f.consecutivo, radicado: f.radicado });
      const docs = [
        ...(await this.r.remesas.find(cond as never)),
        ...(await this.r.manifiestos.find(cond as never)),
      ];
      where.push({ campo: 'id', op: 'in', valor: docs.flatMap((x) => (x.viajeId ? [x.viajeId] : [])) });
    }
    const { items, total } = await this.r.viajes.list(where, f, [{ campo: 'createdAt', desc: true }]);
    return toPage(await this.resumenes(items), total, f);
  }

  private async resumenes(viajes: Viaje[]) {
    if (!viajes.length) return [];
    const en = (valor: string[]) => ({ campo: 'id' as const, op: 'in' as const, valor });
    const ids = viajes.map((v) => v.id);
    const vehiculos = await this.r.vehiculos.find([en(viajes.map((v) => v.vehiculoId))]);
    const conductores = await this.r.conductores.find([en(viajes.map((v) => v.conductorId))]);
    const clientes = await this.r.clientes.find([en(viajes.map((v) => v.clienteId))]);
    const terceros = await this.r.terceros.find([en([...conductores, ...clientes].map((x) => x.terceroId))]);
    const remesas = await this.r.remesas.find([{ campo: 'viajeId', op: 'in', valor: ids }], [{ campo: 'consecutivo' }]);
    const manifiestos = await this.r.manifiestos.find([{ campo: 'viajeId', op: 'in', valor: ids }]);
    const cumplidosR = await this.r.cumplidosRemesa.find([{ campo: 'remesaId', op: 'in', valor: remesas.map((x) => x.id) }]);
    const cumplidosM = await this.r.cumplidosManifiesto.find([
      { campo: 'manifiestoId', op: 'in', valor: manifiestos.map((x) => x.id) },
    ]);
    const nombre = (terceroId?: string) => {
      const t = terceros.find((x) => x.id === terceroId);
      return t ? [t.nombre, t.primerApellido, t.segundoApellido].filter(Boolean).join(' ') : null;
    };
    const doc = (x: { consecutivo: string; radicado: number | null; estado: string }) => ({
      consecutivo: x.consecutivo,
      radicado: x.radicado,
      estado: x.estado,
    });
    return viajes.map((v) => {
      const propias = remesas.filter((x) => x.viajeId === v.id);
      const suyos = manifiestos.filter((x) => x.viajeId === v.id);
      const m = suyos.find((x) => x.estado !== 'ANULADO') ?? suyos[0];
      return {
        id: v.id,
        estado: v.estado,
        placa: vehiculos.find((x) => x.id === v.vehiculoId)?.placa ?? null,
        conductor: nombre(conductores.find((x) => x.id === v.conductorId)?.terceroId),
        cliente: nombre(clientes.find((x) => x.id === v.clienteId)?.terceroId),
        origen: v.origenMunicipio,
        destino: v.destinoMunicipio,
        valorCobrado: v.valorCobrado,
        valorPagadoTercero: v.valorPagadoTercero,
        pesoKg: v.pesoKg,
        remesas: propias.map(doc),
        manifiesto: m ? doc(m) : null,
        cumplidoRemesa: cumplidosR
          .filter((c) => propias.some((x) => x.id === c.remesaId))
          .map((c) => ({ remesaId: c.remesaId, estado: c.estado, radicado: c.radicado })),
        cumplidoManifiesto: cumplidosM
          .filter((c) => c.manifiestoId === m?.id)
          .map((c) => ({ estado: c.estado, radicado: c.radicado }))[0] ?? null,
        createdAt: v.createdAt,
      };
    });
  }

  /** Bloquea las remesas del viaje para que no cambien mientras se encolan. */
  private async bloquearRemesas(viajeId: string) {
    const filas = await this.remesasDe(viajeId);
    for (const id of filas.map((x) => x.id).sort()) await this.r.remesas.get(id, { bloquear: true });
    return (await this.remesasDe(viajeId)).filter((x) => x.estado !== 'ANULADO');
  }

  /** El manifiesto vigente; si el viaje está anulado, el último que tuvo. */
  private async manifiestoDe(viajeId: string) {
    const filas = await this.r.manifiestos.find([{ campo: 'viajeId', op: 'eq', valor: viajeId }], [{ campo: 'consecutivo' }]);
    return filas.find((x) => x.estado !== 'ANULADO') ?? filas.at(-1);
  }

  private remesasDe(viajeId: string) {
    return this.r.remesas.find([{ campo: 'viajeId', op: 'eq', valor: viajeId }], [{ campo: 'consecutivo' }]);
  }

  private async detalle(viaje: Viaje) {
    const remesas = await this.remesas.vistas(await this.remesasDe(viaje.id));
    const m = await this.manifiestoDe(viaje.id);
    const [manifiesto] = m ? await this.manifiestos.vistas([m]) : [];
    const cumplidosRemesa = await this.r.cumplidosRemesa.find([{ campo: 'remesaId', op: 'in', valor: remesas.map((x) => x.id) }]);
    return {
      ...viaje,
      remesas,
      manifiesto: manifiesto ?? null,
      cumplidos: { remesas: cumplidosRemesa, manifiesto: manifiesto?.cumplido ?? null },
    };
  }
}
