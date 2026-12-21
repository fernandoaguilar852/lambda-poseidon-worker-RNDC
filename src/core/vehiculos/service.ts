import { z } from 'zod';
import { conflicto } from '../shared/errors.js';
import { paginationSchema, toPage } from '../shared/pagination.js';
import type { Cond, Repos } from '../shared/ports.js';
import { booleanoQuery, fecha, id as uuid, reactivar, texto } from '../shared/schemas.js';
import { codificar, decodificar, definidos, huella, igualdades, obtener, obtenerActivo, type MapaCatalogo } from '../shared/util.js';
import type { Vehiculo } from './model.js';

export const CATALOGOS_VEHICULO: MapaCatalogo = {
  configuracion: 'configuracion_vehiculo',
  marca: 'marca',
  linea: 'linea',
  combustible: 'combustible',
  color: 'color',
  carroceria: 'carroceria',
};

const placa = z.string().trim().toUpperCase().regex(/^[A-Z]{1,3}\d{3,5}$/, 'placa inválida');
const soat = z.strictObject({ aseguradoraNit: texto, numero: texto, vence: fecha });
const opcional = texto.nullable().optional();
const campos = {
  esRemolque: z.boolean(),
  configuracion: opcional,
  marca: opcional,
  linea: opcional,
  anioFabricacion: z.number().int().min(1950).max(2100).nullable().optional(),
  propietarioId: uuid.nullable().optional(),
  tenedorId: uuid.nullable().optional(),
  combustible: opcional,
  pesoVacioKg: z.number().min(1).max(99_999_999).nullable().optional(),
  capacidadKg: z.number().min(100).max(99_999).nullable().optional(),
  color: opcional,
  carroceria: opcional,
  soat: soat.nullable().optional(),
};
export const crearVehiculoSchema = z.strictObject({ placa, ...campos });
export const editarVehiculoSchema = z.strictObject({ ...campos, activo: reactivar.optional() }).partial();
export const filtrosVehiculoSchema = paginationSchema.extend({
  placa: z.string().toUpperCase().optional(),
  esRemolque: booleanoQuery.optional(),
  soatVenceAntes: fecha.optional(),
  activo: booleanoQuery.optional(),
  sincronizado: booleanoQuery.optional(),
});

export class VehiculoService {
  constructor(private readonly r: Repos) {}

  async listar(f: z.infer<typeof filtrosVehiculoSchema>) {
    const where: Cond<Vehiculo>[] = igualdades<Vehiculo>({ placa: f.placa, esRemolque: f.esRemolque, activo: f.activo ?? true });
    if (f.soatVenceAntes) where.push({ campo: 'soatVence', op: 'lte', valor: f.soatVenceAntes });
    if (f.sincronizado !== undefined) {
      where.push({ campo: 'rndcSincronizadoAt', op: f.sincronizado ? 'notNull' : 'isNull' });
    }
    const { items, total } = await this.r.vehiculos.list(where, f, [{ campo: 'placa' }]);
    return toPage(await this.vistas(items), total, f);
  }

  async obtener(id: string) {
    return this.vista(await obtener(this.r.vehiculos, id, 'Vehículo'));
  }

  async crear(d: z.infer<typeof crearVehiculoSchema>) {
    return this.vista(await this.r.vehiculos.insert(await this.preparar(d)));
  }

  async editar(id: string, cambios: z.infer<typeof editarVehiculoSchema>) {
    await obtener(this.r.vehiculos, id, 'Vehículo', { bloquear: true });
    const datos = await this.preparar(cambios);
    const cambiaRndc = Object.keys(datos).some((k) => k !== 'activo');
    const nuevo = await this.r.vehiculos.update(id, { ...datos, ...(cambiaRndc && { rndcSincronizadoAt: null }) });
    return this.vista(nuevo!);
  }

  async desactivar(id: string) {
    await obtener(this.r.vehiculos, id, 'Vehículo', { bloquear: true });
    const abiertos = await this.r.viajes.find([
      { campo: 'estado', op: 'in', valor: ESTADOS_VIAJE_ABIERTO },
      { o: [{ campo: 'vehiculoId', op: 'eq', valor: id }, { campo: 'remolqueId', op: 'eq', valor: id }] },
    ]);
    const manifiestos = await this.r.manifiestos.find([
      { campo: 'estado', op: 'in', valor: ['BORRADOR', 'EN_COLA', 'RECHAZADO'] },
      { o: [{ campo: 'vehiculoId', op: 'eq', valor: id }, { campo: 'remolqueId', op: 'eq', valor: id }] },
    ]);
    if (abiertos.length || manifiestos.length) throw conflicto('El vehículo está en un viaje o manifiesto abierto');
    return this.vista((await this.r.vehiculos.update(id, { activo: false }))!);
  }

  async sincronizar(id: string) {
    const v = await obtener(this.r.vehiculos, id, 'Vehículo', { bloquear: true });
    if (!v.activo) throw conflicto('El vehículo está inactivo');
    const faltan = faltantesVehiculo(v);
    if (faltan.length) throw conflicto(`Faltan datos para registrar en el RNDC: ${faltan.join(', ')}`);
    for (const [rol, terceroId] of [['propietario', v.propietarioId!], ['tenedor', v.tenedorId!]] as const) {
      if (!(await obtener(this.r.terceros, terceroId, rol)).activo) throw conflicto(`El ${rol} está inactivo`);
    }
    if (v.rndcPayloadHash === huellaVehiculo(v)) {
      // Una edición sin cambios reales pudo dejarlo marcado como pendiente.
      if (v.rndcSincronizadoAt === null) await this.r.vehiculos.update(id, { rndcSincronizadoAt: new Date().toISOString() });
      return { estado: 'YA_SINCRONIZADO' as const };
    }
    return this.r.jobs.encolar({ proceso: 12, documentoTipo: 'vehiculo', documentoId: id, clave: v.placa });
  }

  private async preparar(d: z.infer<typeof editarVehiculoSchema> & { placa?: string }): Promise<Partial<Vehiculo>> {
    const { soat: s, ...resto } = d;
    for (const [campo, valor] of [['Propietario', d.propietarioId], ['Tenedor', d.tenedorId]] as const) {
      if (valor) await obtenerActivo(this.r.terceros, valor, campo);
    }
    const soatPlano =
      s === undefined ? {} : { soatAseguradoraNit: s?.aseguradoraNit ?? null, soatNumero: s?.numero ?? null, soatVence: s?.vence ?? null };
    return codificar(this.r.catalogos, definidos({ ...resto, ...soatPlano }), CATALOGOS_VEHICULO);
  }

  private async vistas(filas: Vehiculo[]) {
    const legibles = await decodificar(this.r.catalogos, filas, CATALOGOS_VEHICULO);
    return legibles.map(({ rndcPayloadHash: _, soatAseguradoraNit, soatNumero, soatVence, ...v }) => ({
      ...v,
      soat: soatNumero === null ? null : { aseguradoraNit: soatAseguradoraNit, numero: soatNumero, vence: soatVence },
    }));
  }

  private async vista(fila: Vehiculo) {
    return (await this.vistas([fila]))[0]!;
  }
}

export const ESTADOS_VIAJE_ABIERTO = [
  'BORRADOR',
  'REMESA_PENDIENTE',
  'REMESA_RADICADA',
  'MANIFIESTO_PENDIENTE',
  'MANIFIESTO_RADICADO',
  'REMESA_CUMPLIDA',
  'ERROR_RNDC',
];

const REQUERIDOS = ['configuracion', 'marca', 'anioFabricacion', 'pesoVacioKg', 'propietarioId', 'tenedorId', 'carroceria'] as const;
/** Un remolque no tiene motor ni SOAT: el RNDC pide no reportarlos. */
const REQUERIDOS_MOTOR = ['linea', 'combustible', 'soatAseguradoraNit', 'soatNumero', 'soatVence'] as const;

/** Datos sin los que no se puede registrar en el RNDC. Lo usan la API (antes de encolar) y el worker. */
export const faltantesVehiculo = (v: Vehiculo): string[] =>
  [...REQUERIDOS, ...(v.esRemolque ? [] : REQUERIDOS_MOTOR)].filter((c) => v[c] === null);

export const huellaVehiculo = (v: Vehiculo): string => {
  const { id: _i, activo: _a, rndcSincronizadoAt: _s, rndcPayloadHash: _h, createdAt: _c, updatedAt: _u, ...datos } = v;
  return huella(datos);
};
