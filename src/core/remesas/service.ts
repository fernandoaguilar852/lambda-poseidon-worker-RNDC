import { z } from 'zod';
import { hoyColombia } from '../parametros/service.js';
import { TOMADORES_POLIZA } from '../rndc/remesa.js';
import { conflicto, invalido, regla } from '../shared/errors.js';
import { paginationSchema, toPage } from '../shared/pagination.js';
import type { Cond, Repos } from '../shared/ports.js';
import { cantidad, dinero, fecha, fechaHora, id as uuid, texto, textoLargo } from '../shared/schemas.js';
import { codificar, decodificar, definidos, igualdades, obtener, obtenerActivo, rangoFechaHora, type MapaCatalogo } from '../shared/util.js';
import type { CumplidoRemesa, Remesa } from './model.js';

const CATALOGOS: MapaCatalogo = { naturalezaCarga: 'naturaleza_carga', empaque: 'empaque', unidadMedida: 'unidad_medida' };
const parte = z.strictObject({ terceroId: uuid, sedeId: uuid });
const pacto = z.strictObject({ horas: z.number().int().min(0).max(999), minutos: z.number().int().min(0).max(59) });
const poliza = z.strictObject({ dueno: z.enum(TOMADORES_POLIZA), numero: texto, companiaNit: texto, vence: fecha });

const campos = {
  tipoOperacion: texto.optional(),
  naturalezaCarga: texto,
  empaque: texto,
  producto: z.strictObject({ codigo: texto.nullable().optional(), descripcion: texto }),
  cantidad,
  unidadMedida: texto,
  pesoContenedorVacio: cantidad.nullable().optional(),
  remitente: parte,
  destinatario: parte,
  propietarioCarga: parte.nullable().optional(),
  poliza: poliza.nullable().optional(),
  pactoCargue: pacto.optional(),
  pactoDescargue: pacto.optional(),
  citaCargue: fechaHora.nullable().optional(),
  citaDescargue: fechaHora.nullable().optional(),
  ordenServicioGenerador: texto.nullable().optional(),
  valorCobrado: dinero.optional(),
  extra: z.record(z.string(), z.json()).optional(),
};
/** Remesa dentro de `POST /viajes`: sin viajeId ni clienteId, que los pone el viaje. */
export const remesaDeViajeSchema = z.strictObject(campos);
export const crearRemesaSchema = z.strictObject({ viajeId: uuid.nullable().optional(), clienteId: uuid, ...campos });
export const editarRemesaSchema = z.strictObject({ clienteId: uuid, ...campos }).partial();
export const filtrosRemesaSchema = paginationSchema.extend({
  estado: z.string().optional(),
  viajeId: uuid.optional(),
  clienteId: uuid.optional(),
  consecutivo: z.string().optional(),
  radicado: z.coerce.number().int().positive().optional(),
  desde: fecha.optional(),
  hasta: fecha.optional(),
});

const tiempos = z.strictObject({
  llegadaCargue: fechaHora.nullable().optional(),
  entradaCargue: fechaHora.nullable().optional(),
  salidaCargue: fechaHora.nullable().optional(),
  llegadaDescargue: fechaHora.nullable().optional(),
  entradaDescargue: fechaHora.nullable().optional(),
  salidaDescargue: fechaHora.nullable().optional(),
});
const camposCumplido = {
  tipo: z.enum(['NORMAL', 'SUSPENSION', 'DIFERENCIA_CANTIDAD']),
  motivoSuspension: texto.nullable().optional(),
  cantidadCargada: cantidad,
  cantidadEntregada: z.number().nonnegative().max(99_999_999),
  tiempos: tiempos.optional(),
  observaciones: textoLargo.nullable().optional(),
};
export const cumplidoRemesaSchema = z.strictObject(camposCumplido);
export const cumplidoRemesaDeViajeSchema = z.strictObject({ remesaId: uuid, ...camposCumplido });

export class RemesaService {
  constructor(
    private readonly r: Repos,
    private readonly usuarioId: string | null = null,
  ) {}

  async listar(f: z.infer<typeof filtrosRemesaSchema>) {
    const where: Cond<Remesa>[] = [
      ...igualdades<Remesa>({
        estado: f.estado,
        viajeId: f.viajeId,
        clienteId: f.clienteId,
        consecutivo: f.consecutivo,
        radicado: f.radicado,
      }),
      ...rangoFechaHora<Remesa>('createdAt', f.desde, f.hasta),
    ];
    const { items, total } = await this.r.remesas.list(where, f, [{ campo: 'createdAt', desc: true }]);
    const resumen = (await this.vistas(items)).map(({ extra: _e, poliza: _p, ...resto }) => resto);
    return toPage(resumen, total, f);
  }

  async obtener(id: string) {
    const remesa = await obtener(this.r.remesas, id, 'Remesa');
    const [cumplido] = await this.r.cumplidosRemesa.find([{ campo: 'remesaId', op: 'eq', valor: id }]);
    return { ...(await this.vista(remesa)), cumplido: cumplido ?? null };
  }

  async crear(d: z.infer<typeof crearRemesaSchema>) {
    await obtenerActivo(this.r.clientes, d.clienteId, 'Cliente');
    if (d.viajeId) {
      const viaje = await obtener(this.r.viajes, d.viajeId, 'Viaje', { bloquear: true });
      if (viaje.estado !== 'BORRADOR') throw conflicto('El viaje ya no admite remesas');
      if (viaje.clienteId !== d.clienteId) throw invalido('El cliente de la remesa debe ser el del viaje');
      const manifiestos = await this.r.manifiestos.find([{ campo: 'viajeId', op: 'eq', valor: d.viajeId }]);
      // Bloqueado hasta el commit: no puede radicarse mientras se agrega la remesa.
      for (const { id } of manifiestos) {
        const m = await obtener(this.r.manifiestos, id, 'Manifiesto', { bloquear: true });
        if (!['BORRADOR', 'RECHAZADO', 'ANULADO'].includes(m.estado)) {
          throw conflicto('El manifiesto del viaje ya no admite remesas');
        }
      }
    }
    const datos = await this.preparar(d);
    const cargue = d.pactoCargue ?? (await this.pactoPorDefecto('horas_pacto_cargue_default', 'pactoCargue'));
    const descargue = d.pactoDescargue ?? (await this.pactoPorDefecto('horas_pacto_descargue_default', 'pactoDescargue'));
    const remesa = await this.r.remesas.insert({
      ...datos,
      pactoCargueHoras: cargue.horas,
      pactoCargueMinutos: cargue.minutos,
      pactoDescargueHoras: descargue.horas,
      pactoDescargueMinutos: descargue.minutos,
      consecutivo: await this.r.siguienteConsecutivo('remesa'),
      createdBy: this.usuarioId,
    });
    return { ...(await this.vista(remesa)), cumplido: null };
  }

  async editar(id: string, cambios: z.infer<typeof editarRemesaSchema>) {
    const actual = await obtener(this.r.remesas, id, 'Remesa', { bloquear: true });
    if (!['BORRADOR', 'RECHAZADO'].includes(actual.estado)) {
      throw conflicto(`No se puede editar una remesa en estado ${actual.estado}`);
    }
    if (cambios.clienteId) {
      await obtenerActivo(this.r.clientes, cambios.clienteId, 'Cliente');
      if (actual.viajeId) {
        const viaje = await obtener(this.r.viajes, actual.viajeId, 'Viaje');
        if (viaje.clienteId !== cambios.clienteId) throw invalido('El cliente de la remesa debe ser el del viaje');
      }
    }
    const datos = await this.preparar(cambios);
    const nueva = await this.r.remesas.update(id, { ...datos, estado: 'BORRADOR', rndcError: null });
    return this.vista(nueva!);
  }

  async radicar(id: string) {
    const remesa = await obtener(this.r.remesas, id, 'Remesa', { bloquear: true });
    if (remesa.estado !== 'BORRADOR') throw conflicto(`La remesa está en estado ${remesa.estado}`);
    await this.r.remesas.update(id, { estado: 'EN_COLA', rndcError: null });
    return this.r.jobs.encolar({ proceso: 3, documentoTipo: 'remesa', documentoId: id, clave: remesa.consecutivo });
  }

  /** Guarda (o corrige tras un rechazo) el cumplido de una remesa radicada y lo encola. */
  async cumplir(id: string, d: z.infer<typeof cumplidoRemesaSchema>) {
    const remesa = await obtener(this.r.remesas, id, 'Remesa', { bloquear: true });
    if (remesa.estado !== 'RADICADO') throw conflicto('La remesa no está radicada');
    if (remesa.anulacionEstado === 'PENDIENTE') throw conflicto('La remesa tiene una anulación en trámite');
    if (d.tipo === 'SUSPENSION' && !d.motivoSuspension) throw invalido('SUSPENSION exige motivoSuspension');
    if (d.tipo === 'SUSPENSION' && !(await this.r.catalogos.codigo('motivo_suspension', d.motivoSuspension!))) {
      throw invalido('motivoSuspension no es válido: ver GET /catalogos/motivo_suspension');
    }
    const sinTiempos = (['llegadaCargue', 'entradaCargue', 'salidaCargue', 'llegadaDescargue', 'entradaDescargue', 'salidaDescargue'] as const).filter(
      (k) => !d.tiempos?.[k],
    );
    if (sinTiempos.length) throw invalido(`Faltan los tiempos del cumplido: ${sinTiempos.map((k) => `tiempos.${k}`).join(', ')}`);
    const difiere = d.cantidadCargada !== d.cantidadEntregada;
    if (d.tipo !== 'SUSPENSION' && difiere !== (d.tipo === 'DIFERENCIA_CANTIDAD')) {
      throw invalido('DIFERENCIA_CANTIDAD corresponde exactamente cuando la cantidad entregada difiere de la cargada');
    }
    const { tiempos: t, ...resto } = d;
    const datos: Partial<CumplidoRemesa> = {
      ...definidos(resto),
      motivoSuspension: d.motivoSuspension ?? null,
      observaciones: d.observaciones ?? null,
      llegadaCargue: t?.llegadaCargue ?? null,
      entradaCargue: t?.entradaCargue ?? null,
      salidaCargue: t?.salidaCargue ?? null,
      llegadaDescargue: t?.llegadaDescargue ?? null,
      entradaDescargue: t?.entradaDescargue ?? null,
      salidaDescargue: t?.salidaDescargue ?? null,
      estado: 'EN_COLA',
      rndcError: null,
    };
    const [previo] = await this.r.cumplidosRemesa.find([{ campo: 'remesaId', op: 'eq', valor: id }]);
    if (previo && !['BORRADOR', 'RECHAZADO'].includes(previo.estado)) {
      throw conflicto(`La remesa ya tiene un cumplido en estado ${previo.estado}`);
    }
    const cumplido = previo
      ? (await this.r.cumplidosRemesa.update(previo.id, datos))!
      : await this.r.cumplidosRemesa.insert({ ...datos, remesaId: id });
    return this.r.jobs.encolar({
      proceso: 5,
      documentoTipo: 'cumplido_remesa',
      documentoId: cumplido.id,
      clave: remesa.consecutivo,
    });
  }

  async vistas(filas: Remesa[]) {
    const legibles = await decodificar(this.r.catalogos, filas, CATALOGOS);
    return legibles.map((f) => {
      const {
        productoCodigo, productoDescripcion, remitenteId, remitenteSedeId, destinatarioId, destinatarioSedeId,
        propietarioCargaId, propietarioCargaSedeId, polizaDueno, polizaNumero, polizaCompaniaNit, polizaVence,
        pactoCargueHoras, pactoCargueMinutos, pactoDescargueHoras, pactoDescargueMinutos, ...resto
      } = f;
      return {
        ...resto,
        producto: { codigo: productoCodigo, descripcion: productoDescripcion },
        remitente: { terceroId: remitenteId, sedeId: remitenteSedeId },
        destinatario: { terceroId: destinatarioId, sedeId: destinatarioSedeId },
        propietarioCarga: propietarioCargaId ? { terceroId: propietarioCargaId, sedeId: propietarioCargaSedeId } : null,
        poliza:
          polizaNumero === null
            ? null
            : { dueno: polizaDueno, numero: polizaNumero, companiaNit: polizaCompaniaNit, vence: polizaVence },
        pactoCargue: { horas: pactoCargueHoras, minutos: pactoCargueMinutos },
        pactoDescargue: { horas: pactoDescargueHoras, minutos: pactoDescargueMinutos },
      };
    });
  }

  private async vista(fila: Remesa) {
    return (await this.vistas([fila]))[0]!;
  }

  private async preparar(d: z.infer<typeof editarRemesaSchema> & { viajeId?: string | null }): Promise<Partial<Remesa>> {
    const {
      producto, remitente, destinatario, propietarioCarga, poliza: p, pactoCargue, pactoDescargue, ...resto
    } = d;
    const plano: Partial<Remesa> = definidos(resto) as Partial<Remesa>;
    if (producto) {
      plano.productoDescripcion = producto.descripcion;
      plano.productoCodigo = producto.codigo ?? null;
    }
    if (remitente) {
      await this.validarParte(remitente, 'Remitente');
      Object.assign(plano, { remitenteId: remitente.terceroId, remitenteSedeId: remitente.sedeId });
    }
    if (destinatario) {
      await this.validarParte(destinatario, 'Destinatario');
      Object.assign(plano, { destinatarioId: destinatario.terceroId, destinatarioSedeId: destinatario.sedeId });
    }
    if (propietarioCarga !== undefined) {
      if (propietarioCarga) await this.validarParte(propietarioCarga, 'Propietario de la carga');
      Object.assign(plano, {
        propietarioCargaId: propietarioCarga?.terceroId ?? null,
        propietarioCargaSedeId: propietarioCarga?.sedeId ?? null,
      });
    }
    if (p !== undefined) {
      Object.assign(plano, {
        polizaDueno: p?.dueno ?? null,
        polizaNumero: p?.numero ?? null,
        polizaCompaniaNit: p?.companiaNit ?? null,
        polizaVence: p?.vence ?? null,
      });
    }
    if (pactoCargue) Object.assign(plano, { pactoCargueHoras: pactoCargue.horas, pactoCargueMinutos: pactoCargue.minutos });
    if (pactoDescargue) {
      Object.assign(plano, { pactoDescargueHoras: pactoDescargue.horas, pactoDescargueMinutos: pactoDescargue.minutos });
    }
    return codificar(this.r.catalogos, plano, CATALOGOS);
  }

  private async validarParte({ terceroId, sedeId }: { terceroId: string; sedeId: string }, nombre: string) {
    await obtenerActivo(this.r.terceros, terceroId, nombre);
    const sede = await obtenerActivo(this.r.sedes, sedeId, `Sede de ${nombre.toLowerCase()}`);
    if (sede.terceroId !== terceroId) throw invalido(`La sede de ${nombre.toLowerCase()} no pertenece a ese tercero`);
  }

  /** Si la remesa no trae el pacto, sale del parámetro vigente del tenant; sin él no se crea. */
  private async pactoPorDefecto(clave: string, campo: string): Promise<{ horas: number; minutos: number }> {
    const hoy = hoyColombia();
    const { items } = await this.r.parametros.list({ clave, vigenteEn: hoy, pageSize: 1, pageNumber: 1 });
    if (!items[0]) throw regla(`Falta el parámetro ${clave} vigente en ${hoy} o envíe ${campo} en la remesa`);
    const valor = pacto.safeParse(items[0].valor);
    if (!valor.success) throw regla(`El parámetro ${clave} debe ser {"horas", "minutos"}`);
    return valor.data;
  }
}
