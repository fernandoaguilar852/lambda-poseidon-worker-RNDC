import { z } from 'zod';
import { conTercero } from '../shared/con-tercero.js';
import { conflicto, invalido, regla } from '../shared/errors.js';
import { hoyColombia } from '../parametros/service.js';
import { paginationSchema, toPage } from '../shared/pagination.js';
import type { Cond, Repos } from '../shared/ports.js';
import { dinero, fecha, id as uuid, municipio, texto, textoLargo } from '../shared/schemas.js';
import { codificar, decodificar, definidos, igualdades, obtener, obtenerActivo, validarMunicipios, type MapaCatalogo } from '../shared/util.js';
import { liquidar } from './liquidacion.js';
import type { CumplidoManifiesto, Manifiesto } from './model.js';

const CATALOGOS: MapaCatalogo = { responsablePagoCargue: 'responsable_pago', responsablePagoDescargue: 'responsable_pago' };
const valores = z.strictObject({ fletePactado: dinero, anticipo: dinero });
const pagoSaldo = z.strictObject({ municipio, fecha });

/** Datos propios del manifiesto; en `POST /viajes` la ruta y el vehículo los pone el viaje. */
const propios = {
  tipoOperacion: texto.optional(),
  fechaExpedicion: fecha,
  viaCodigo: texto.nullable().optional(),
  titularId: uuid,
  conductor2Id: uuid.nullable().optional(),
  valores,
  pagoSaldo: pagoSaldo.nullable().optional(),
  responsablePagoCargue: texto.nullable().optional(),
  responsablePagoDescargue: texto.nullable().optional(),
  nitMonitoreoFlota: texto.nullable().optional(),
  aceptacionElectronica: z.boolean().optional(),
  observaciones: textoLargo.nullable().optional(),
};
const ruta = {
  origenMunicipio: municipio,
  destinoMunicipio: municipio,
  vehiculoId: uuid,
  remolqueId: uuid.nullable().optional(),
  conductorId: uuid,
};
const remesaIds = z.array(uuid).min(1).max(100).refine((v) => new Set(v).size === v.length, 'remesas repetidas');

export const manifiestoDeViajeSchema = z.strictObject(propios);
export const crearManifiestoSchema = z.strictObject({ viajeId: uuid.nullable().optional(), ...ruta, ...propios, remesaIds });
export const editarManifiestoSchema = z.strictObject({ ...ruta, ...propios, remesaIds }).partial();
export const filtrosManifiestoSchema = paginationSchema.extend({
  estado: z.string().optional(),
  placa: z.string().toUpperCase().optional(),
  conductorNumId: z.string().optional(),
  clienteId: uuid.optional(),
  destinoMunicipio: municipio.optional(),
  desde: fecha.optional(),
  hasta: fecha.optional(),
  consecutivo: z.string().optional(),
  radicado: z.coerce.number().int().positive().optional(),
});
export const cumplidoManifiestoSchema = z.strictObject({
  tipo: z.enum(['NORMAL', 'SUSPENSION']),
  fechaEntregaDocumentos: fecha.nullable().optional(),
  valorAdicionalFlete: dinero.optional(),
  valorAdicionalHorasCargue: dinero.optional(),
  valorAdicionalHorasDescargue: dinero.optional(),
  motivoValorAdicional: texto.nullable().optional(),
  valorDescuentoFlete: dinero.optional(),
  motivoDescuento: texto.nullable().optional(),
  valorSobreAnticipo: dinero.optional(),
  motivoSuspension: texto.nullable().optional(),
  consecuenciaSuspension: texto.nullable().optional(),
  observaciones: textoLargo.nullable().optional(),
});

export async function idsVehiculosPorPlaca(r: Repos, placa: string): Promise<string[]> {
  return (await r.vehiculos.find([{ campo: 'placa', op: 'eq', valor: placa }])).map((v) => v.id);
}

export async function idsConductoresPorDocumento(r: Repos, numId: string): Promise<string[]> {
  const terceros = await r.terceros.find([{ campo: 'numId', op: 'eq', valor: numId }]);
  if (!terceros.length) return [];
  return (await r.conductores.find([{ campo: 'terceroId', op: 'in', valor: terceros.map((t) => t.id) }])).map((c) => c.id);
}

export class ManifiestoService {
  constructor(
    private readonly r: Repos,
    private readonly usuarioId: string | null = null,
  ) {}

  async listar(f: z.infer<typeof filtrosManifiestoSchema>) {
    const where: Cond<Manifiesto>[] = igualdades<Manifiesto>({
      estado: f.estado,
      destinoMunicipio: f.destinoMunicipio,
      consecutivo: f.consecutivo,
      radicado: f.radicado,
    });
    if (f.desde) where.push({ campo: 'fechaExpedicion', op: 'gte', valor: f.desde });
    if (f.hasta) where.push({ campo: 'fechaExpedicion', op: 'lte', valor: f.hasta });
    if (f.placa) where.push({ campo: 'vehiculoId', op: 'in', valor: await idsVehiculosPorPlaca(this.r, f.placa) });
    if (f.conductorNumId) {
      where.push({ campo: 'conductorId', op: 'in', valor: await idsConductoresPorDocumento(this.r, f.conductorNumId) });
    }
    if (f.clienteId) {
      const remesas = await this.r.remesas.find([{ campo: 'clienteId', op: 'eq', valor: f.clienteId }]);
      const vinculos = await this.r.manifiestoRemesas.find([{ campo: 'remesaId', op: 'in', valor: remesas.map((x) => x.id) }]);
      where.push({ campo: 'id', op: 'in', valor: vinculos.map((v) => v.manifiestoId) });
    }
    const { items, total } = await this.r.manifiestos.list(where, f, [
      { campo: 'fechaExpedicion', desc: true },
      { campo: 'createdAt', desc: true },
    ]);
    return toPage(await this.resumenes(items), total, f);
  }

  /** Ítems de la tabla de control: agregan placa, conductor, origen y destino. */
  private async resumenes(filas: Manifiesto[]) {
    const vistas = await this.vistas(filas);
    const vehiculos = await this.r.vehiculos.find([{ campo: 'id', op: 'in', valor: filas.map((m) => m.vehiculoId) }]);
    const conductores = await conTercero(
      this.r,
      await this.r.conductores.find([{ campo: 'id', op: 'in', valor: filas.map((m) => m.conductorId) }]),
    );
    return vistas.map((m) => {
      const t = conductores.find((c) => c.id === m.conductorId)?.tercero;
      return {
        ...m,
        placa: vehiculos.find((v) => v.id === m.vehiculoId)?.placa ?? null,
        conductor: t ? [t.nombre, t.primerApellido].filter(Boolean).join(' ') : null,
        origen: m.origenMunicipio,
        destino: m.destinoMunicipio,
      };
    });
  }

  async obtener(id: string) {
    return this.vista(await obtener(this.r.manifiestos, id, 'Manifiesto'));
  }

  async crear(d: z.infer<typeof crearManifiestoSchema>) {
    if (d.viajeId) {
      const viaje = await obtener(this.r.viajes, d.viajeId, 'Viaje', { bloquear: true });
      if (!['BORRADOR', 'REMESA_RADICADA'].includes(viaje.estado) || viaje.anulacionEstado === 'PENDIENTE') {
        throw conflicto('El viaje ya no admite manifiestos');
      }
      const previos = await this.r.manifiestos.find([
        { campo: 'viajeId', op: 'eq', valor: d.viajeId },
        { campo: 'estado', op: 'ne', valor: 'ANULADO' },
      ]);
      if (previos.length) throw conflicto('El viaje ya tiene un manifiesto');
      const difiere = (['origenMunicipio', 'destinoMunicipio', 'vehiculoId', 'remolqueId', 'conductorId'] as const).filter(
        (c) => (d[c] ?? null) !== viaje[c],
      );
      // Al reemplazar un manifiesto anulado pueden cambiar vehículo, conductor o destino: el viaje lo sigue.
      if (difiere.length && viaje.estado === 'BORRADOR') throw invalido(`Debe coincidir con el viaje: ${difiere.join(', ')}`);
      if (viaje.estado === 'REMESA_RADICADA') {
        const [anterior] = await this.r.manifiestos.find([{ campo: 'viajeId', op: 'eq', valor: d.viajeId }], [{ campo: 'consecutivo', desc: true }]);
        await this.r.viajes.update(viaje.id, {
          origenMunicipio: d.origenMunicipio,
          destinoMunicipio: d.destinoMunicipio,
          vehiculoId: d.vehiculoId,
          remolqueId: d.remolqueId ?? null,
          conductorId: d.conductorId,
          // El valor pagado al tercero sigue al flete solo si nadie digitó uno distinto.
          ...(anterior && viaje.valorPagadoTercero === anterior.fletePactado && { valorPagadoTercero: d.valores.fletePactado }),
        });
      }
    }
    const { remesaIds: ids, valores: v, pagoSaldo: p, ...resto } = d;
    await this.validarReferencias(d);
    await this.validarRemesas(ids, d.viajeId ?? null);
    const datos = await codificar(this.r.catalogos, definidos(resto) as Partial<Manifiesto>, CATALOGOS);
    const manifiesto = await this.r.manifiestos.insert({
      ...datos,
      // Sin NIT de monitoreo en la petición se usa el parámetro del tenant; con null se indica que no lleva.
      nitMonitoreoFlota: d.nitMonitoreoFlota === undefined ? await this.nitMonitoreoPorDefecto() : d.nitMonitoreoFlota,
      ...(await liquidar(this.r, { ...v, fecha: d.fechaExpedicion })),
      pagoSaldoMunicipio: p?.municipio ?? null,
      pagoSaldoFecha: p?.fecha ?? null,
      consecutivo: await this.r.siguienteConsecutivo('manifiesto'),
      createdBy: this.usuarioId,
    });
    await this.vincular(manifiesto.id, ids);
    return this.vista(manifiesto);
  }

  async editar(id: string, cambios: z.infer<typeof editarManifiestoSchema>) {
    // Orden de bloqueo: primero el viaje, igual que al radicarlo.
    const { viajeId } = await obtener(this.r.manifiestos, id, 'Manifiesto');
    const viaje = viajeId ? await obtener(this.r.viajes, viajeId, 'Viaje', { bloquear: true }) : null;
    const actual = await obtener(this.r.manifiestos, id, 'Manifiesto', { bloquear: true });
    if (!['BORRADOR', 'RECHAZADO'].includes(actual.estado)) {
      throw conflicto(`No se puede editar un manifiesto en estado ${actual.estado}`);
    }
    const { remesaIds: ids, valores: v, pagoSaldo: p, ...resto } = cambios;
    await this.validarReferencias({ ...actual, ...definidos(cambios) } as z.infer<typeof crearManifiestoSchema>, cambios);
    if (ids) {
      const vinculadas = (await this.vinculos(id)).map((x) => x.remesaId);
      const nuevas = ids.filter((x) => !vinculadas.includes(x));
      await this.validarRemesas(nuevas, actual.viajeId, ids.length);
      for (const remesaId of vinculadas) await this.r.manifiestoRemesas.delete(remesaId);
      await this.vincular(id, ids);
      if (viajeId) await this.exigirRemesasDelViaje(id, viajeId);
    }
    const datos = await codificar(this.r.catalogos, definidos(resto) as Partial<Manifiesto>, CATALOGOS);
    const recalcular = v !== undefined || cambios.fechaExpedicion !== undefined;
    const nuevo = await this.r.manifiestos.update(id, {
      ...datos,
      ...(recalcular &&
        (await liquidar(this.r, {
          fletePactado: v?.fletePactado ?? actual.fletePactado,
          anticipo: v?.anticipo ?? actual.anticipo,
          fecha: cambios.fechaExpedicion ?? actual.fechaExpedicion,
        }))),
      ...(p !== undefined && { pagoSaldoMunicipio: p?.municipio ?? null, pagoSaldoFecha: p?.fecha ?? null }),
      estado: 'BORRADOR',
      rndcError: null,
    });
    // La ruta, el vehículo y el conductor del viaje siguen a su manifiesto.
    if (viaje) {
      const { origenMunicipio, destinoMunicipio, vehiculoId, remolqueId, conductorId } = nuevo!;
      // El valor pagado al tercero sigue al flete solo si nadie digitó uno distinto.
      const sigueAlFlete = viaje.valorPagadoTercero === actual.fletePactado;
      await this.r.viajes.update(viaje.id, {
        origenMunicipio,
        destinoMunicipio,
        vehiculoId,
        remolqueId,
        conductorId,
        ...(sigueAlFlete && { valorPagadoTercero: nuevo!.fletePactado }),
      });
    }
    return this.vista(nuevo!);
  }

  async radicar(id: string) {
    const m = await obtener(this.r.manifiestos, id, 'Manifiesto', { bloquear: true });
    if (m.estado !== 'BORRADOR') throw conflicto(`El manifiesto está en estado ${m.estado}`);
    if (m.viajeId) await this.exigirRemesasDelViaje(id, m.viajeId);
    const pendientes = (await this.remesasDe(id)).filter((x) => x.estado !== 'RADICADO');
    if (pendientes.length) {
      throw conflicto(`Faltan remesas por radicar: ${pendientes.map((x) => x.consecutivo).join(', ')}`);
    }
    await this.r.manifiestos.update(id, { estado: 'EN_COLA', rndcError: null });
    return this.r.jobs.encolar({ proceso: 4, documentoTipo: 'manifiesto', documentoId: id, clave: m.consecutivo });
  }

  /** El manifiesto de un viaje ampara exactamente las remesas de ese viaje. */
  async exigirRemesasDelViaje(manifiestoId: string, viajeId: string): Promise<void> {
    const amparadas = new Set((await this.vinculos(manifiestoId)).map((v) => v.remesaId));
    const delViaje = await this.r.remesas.find([
      { campo: 'viajeId', op: 'eq', valor: viajeId },
      { campo: 'estado', op: 'ne', valor: 'ANULADO' },
    ]);
    if (delViaje.length !== amparadas.size || delViaje.some((x) => !amparadas.has(x.id))) {
      throw conflicto('Las remesas del manifiesto no coinciden con las del viaje: actualice remesaIds');
    }
  }

  async cumplir(id: string, d: z.infer<typeof cumplidoManifiestoSchema>) {
    const m = await obtener(this.r.manifiestos, id, 'Manifiesto', { bloquear: true });
    if (m.estado !== 'RADICADO') throw conflicto('El manifiesto no está radicado');
    if (m.anulacionEstado === 'PENDIENTE') throw conflicto('El manifiesto tiene una anulación en trámite');
    const remesas = await this.remesasDe(id);
    const cumplidos = await this.r.cumplidosRemesa.find([{ campo: 'remesaId', op: 'in', valor: remesas.map((x) => x.id) }]);
    if (remesas.some((x) => !cumplidos.some((c) => c.remesaId === x.id && c.estado === 'RADICADO'))) {
      throw conflicto('Todas las remesas deben tener su cumplido radicado');
    }
    const cumplido = await this.guardarCumplido(id, d, 'EN_COLA');
    return this.r.jobs.encolar({
      proceso: 6,
      documentoTipo: 'cumplido_manifiesto',
      documentoId: cumplido.id,
      clave: m.consecutivo,
    });
  }

  async guardarCumplido(id: string, d: z.infer<typeof cumplidoManifiestoSchema>, estado: 'BORRADOR' | 'EN_COLA') {
    if (d.tipo === 'SUSPENSION' && !d.motivoSuspension) throw invalido('SUSPENSION exige motivoSuspension');
    // El RNDC de pruebas no tiene ninguna suspensión de manifiesto de la cual copiar las variables.
    if (d.tipo === 'SUSPENSION') throw invalido('La suspensión del manifiesto aún no está soportada');
    if (d.fechaEntregaDocumentos == null) throw invalido('El cumplido del manifiesto exige fechaEntregaDocumentos');
    const adicional = (d.valorAdicionalFlete ?? 0) + (d.valorAdicionalHorasCargue ?? 0) + (d.valorAdicionalHorasDescargue ?? 0);
    if (adicional > 0 && !d.motivoValorAdicional) throw invalido('Un valor adicional exige motivoValorAdicional');
    if ((d.valorDescuentoFlete ?? 0) > 0 && !d.motivoDescuento) throw invalido('Un descuento exige motivoDescuento');
    const datos: Partial<CumplidoManifiesto> = {
      tipo: d.tipo,
      motivoSuspension: d.motivoSuspension ?? null,
      consecuenciaSuspension: d.consecuenciaSuspension ?? null,
      fechaEntregaDocumentos: d.fechaEntregaDocumentos ?? null,
      valorAdicionalFlete: d.valorAdicionalFlete ?? 0,
      valorAdicionalHorasCargue: d.valorAdicionalHorasCargue ?? 0,
      valorAdicionalHorasDescargue: d.valorAdicionalHorasDescargue ?? 0,
      motivoValorAdicional: d.motivoValorAdicional ?? null,
      valorDescuentoFlete: d.valorDescuentoFlete ?? 0,
      motivoDescuento: d.motivoDescuento ?? null,
      valorSobreAnticipo: d.valorSobreAnticipo ?? 0,
      observaciones: d.observaciones ?? null,
      estado,
      rndcError: null,
    };
    const [previo] = await this.r.cumplidosManifiesto.find([{ campo: 'manifiestoId', op: 'eq', valor: id }]);
    if (previo && !['BORRADOR', 'RECHAZADO'].includes(previo.estado)) {
      throw conflicto(`El manifiesto ya tiene un cumplido en estado ${previo.estado}`);
    }
    return previo
      ? (await this.r.cumplidosManifiesto.update(previo.id, datos))!
      : this.r.cumplidosManifiesto.insert({ ...datos, manifiestoId: id });
  }

  private vinculos(manifiestoId: string) {
    return this.r.manifiestoRemesas.find([{ campo: 'manifiestoId', op: 'eq', valor: manifiestoId }], [{ campo: 'orden' }]);
  }

  async remesasDe(manifiestoId: string) {
    const ids = (await this.vinculos(manifiestoId)).map((v) => v.remesaId);
    return this.r.remesas.find([{ campo: 'id', op: 'in', valor: ids }], [{ campo: 'consecutivo' }]);
  }

  private async vincular(manifiestoId: string, ids: string[]) {
    for (const [i, remesaId] of ids.entries()) {
      await this.r.manifiestoRemesas.insert({ manifiestoId, remesaId, orden: i + 1 });
    }
  }

  private async nitMonitoreoPorDefecto(): Promise<string | null> {
    const clave = 'nit_monitoreo_flota';
    const { items } = await this.r.parametros.list({ clave, vigenteEn: hoyColombia(), pageSize: 1, pageNumber: 1 });
    if (!items[0]) return null;
    const nit = texto.safeParse(items[0].valor);
    if (!nit.success) throw regla(`El parámetro ${clave} debe ser un texto con el NIT de la empresa de monitoreo`);
    return nit.data;
  }

  private async validarRemesas(nuevas: string[], viajeId: string | null, total = nuevas.length) {
    // Bloqueo en orden fijo para que dos peticiones cruzadas no se interbloqueen.
    for (const id of [...nuevas].sort()) {
      const remesa = await obtener(this.r.remesas, id, 'Remesa', { bloquear: true });
      if (remesa.estado === 'ANULADO') throw conflicto(`La remesa ${remesa.consecutivo} está anulada`);
      if (remesa.viajeId !== viajeId) {
        throw invalido(`La remesa ${remesa.consecutivo} no corresponde ${viajeId ? 'al viaje del manifiesto' : 'a un manifiesto sin viaje'}`);
      }
      const [otro] = await this.r.manifiestoRemesas.find([{ campo: 'remesaId', op: 'eq', valor: id }]);
      if (remesa.anulacionEstado === 'PENDIENTE') throw conflicto(`La remesa ${remesa.consecutivo} tiene una anulación en trámite`);
      if (otro) {
        // El vínculo de un manifiesto anulado libera la remesa para el nuevo.
        const previo = await this.r.manifiestos.get(otro.manifiestoId);
        if (previo?.estado !== 'ANULADO') throw conflicto(`La remesa ${remesa.consecutivo} ya pertenece a un manifiesto`);
        await this.r.manifiestoRemesas.delete(id);
      }
    }
    const clave = 'max_remesas_por_manifiesto';
    const { items } = await this.r.parametros.list({ clave, vigenteEn: hoyColombia(), pageSize: 1, pageNumber: 1 });
    if (!items[0]) return;
    const maximo = z.number().int().positive().safeParse(items[0].valor);
    if (!maximo.success) throw regla(`El parámetro ${clave} debe ser un entero positivo`);
    if (total > maximo.data) throw regla(`El máximo de remesas por manifiesto es ${maximo.data}`);
  }

  /** `solo` limita la validación a lo que cambia en una edición. */
  private async validarReferencias(
    d: z.infer<typeof crearManifiestoSchema>,
    solo: Partial<z.infer<typeof crearManifiestoSchema>> = d,
  ) {
    if (solo.titularId) await obtenerActivo(this.r.terceros, solo.titularId, 'Titular');
    if (solo.vehiculoId) {
      const v = await obtenerActivo(this.r.vehiculos, solo.vehiculoId, 'Vehículo');
      if (v.esRemolque) throw invalido('vehiculoId no puede ser un remolque');
    }
    if (solo.remolqueId) {
      const v = await obtenerActivo(this.r.vehiculos, solo.remolqueId, 'Remolque');
      if (!v.esRemolque) throw invalido('remolqueId debe ser un remolque');
    }
    if (solo.conductorId) await obtenerActivo(this.r.conductores, solo.conductorId, 'Conductor');
    if (solo.conductor2Id) await obtenerActivo(this.r.conductores, solo.conductor2Id, 'Segundo conductor');
    if (d.conductor2Id && d.conductor2Id === d.conductorId) throw invalido('El segundo conductor debe ser distinto');
    await validarMunicipios(this.r.catalogos, solo.origenMunicipio, solo.destinoMunicipio, solo.pagoSaldo?.municipio);
  }

  async vistas(filas: Manifiesto[]) {
    if (!filas.length) return [];
    const legibles = await decodificar(this.r.catalogos, filas, CATALOGOS);
    const vinculos = await this.r.manifiestoRemesas.find(
      [{ campo: 'manifiestoId', op: 'in', valor: filas.map((f) => f.id) }],
      [{ campo: 'orden' }],
    );
    const remesas = await this.r.remesas.find([{ campo: 'id', op: 'in', valor: vinculos.map((v) => v.remesaId) }]);
    const cumplidos = await this.r.cumplidosManifiesto.find([{ campo: 'manifiestoId', op: 'in', valor: filas.map((f) => f.id) }]);
    const porId = new Map(remesas.map((x) => [x.id, x]));
    return legibles.map((m) => {
      const {
        fletePactado, retencionFuente, retencionIca, valorNeto, anticipo, saldo, pagoSaldoMunicipio, pagoSaldoFecha,
        ...resto
      } = m;
      const propias = vinculos.filter((v) => v.manifiestoId === m.id);
      return {
        ...resto,
        valores: { fletePactado, retencionFuente, retencionIca, valorNeto, anticipo, saldo },
        pagoSaldo: pagoSaldoMunicipio ? { municipio: pagoSaldoMunicipio, fecha: pagoSaldoFecha } : null,
        remesaIds: propias.map((v) => v.remesaId),
        remesas: propias.map((v) => {
          const x = porId.get(v.remesaId)!;
          return { id: x.id, consecutivo: x.consecutivo, radicado: x.radicado, estado: x.estado, orden: v.orden };
        }),
        cumplido: cumplidos.find((c) => c.manifiestoId === m.id) ?? null,
      };
    });
  }

  private async vista(m: Manifiesto) {
    return (await this.vistas([m]))[0]!;
  }
}
