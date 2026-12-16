import { z } from 'zod';
import { conflicto, invalido, noEncontrado } from '../shared/errors.js';
import { paginationSchema, toPage } from '../shared/pagination.js';
import type { Cond, Repos } from '../shared/ports.js';
import { dinero, fecha, id as uuid, municipio, texto } from '../shared/schemas.js';
import { codificar, decodificar, definidos, igualdades, obtener, obtenerActivo, validarMunicipios, type MapaCatalogo } from '../shared/util.js';
import { hoyColombia } from '../parametros/service.js';
import type { Tarifa } from './model.js';

const CATALOGOS: MapaCatalogo = { configuracion: 'configuracion_vehiculo' };
const unidadCobro = z.enum(['VIAJE', 'CAJA', 'KILOGRAMO']);
const ruta = { clienteId: uuid, origenMunicipio: municipio, destinoMunicipio: municipio, configuracion: texto.nullable().optional() };

export const crearTarifaSchema = z.strictObject({
  ...ruta,
  valorFlete: dinero,
  unidadCobro,
  vigenteDesde: fecha.optional(),
  vigenteHasta: fecha.nullable().optional(),
});
export const editarTarifaSchema = z
  .strictObject({ valorFlete: dinero, unidadCobro, vigenteHasta: fecha.nullable() })
  .partial();
export const cotizarSchema = z.strictObject({ ...ruta, fecha: fecha.optional() });
export const filtrosTarifaSchema = paginationSchema.extend({
  clienteId: uuid.optional(),
  origenMunicipio: municipio.optional(),
  destinoMunicipio: municipio.optional(),
  vigenteEn: fecha.optional(),
});

const vigenteEn = (en: string): Cond<Tarifa>[] => [
  { campo: 'vigenteDesde', op: 'lte', valor: en },
  { o: [{ campo: 'vigenteHasta', op: 'isNull' }, { campo: 'vigenteHasta', op: 'gte', valor: en }] },
];

export class TarifaService {
  constructor(
    private readonly r: Repos,
    private readonly hoy: () => string = hoyColombia,
  ) {}

  async listar(f: z.infer<typeof filtrosTarifaSchema>) {
    const where = igualdades<Tarifa>({
      clienteId: f.clienteId,
      origenMunicipio: f.origenMunicipio,
      destinoMunicipio: f.destinoMunicipio,
    });
    if (f.vigenteEn) where.push(...vigenteEn(f.vigenteEn));
    const { items, total } = await this.r.tarifas.list(where, f, [{ campo: 'vigenteDesde', desc: true }]);
    return toPage(await decodificar(this.r.catalogos, items, CATALOGOS), total, f);
  }

  async obtener(id: string) {
    return this.vista(await obtener(this.r.tarifas, id, 'Tarifa'));
  }

  async crear(d: z.infer<typeof crearTarifaSchema>) {
    // Bloquear el cliente serializa altas simultáneas y evita vigencias traslapadas.
    await obtener(this.r.clientes, d.clienteId, 'Cliente', { bloquear: true });
    await obtenerActivo(this.r.clientes, d.clienteId, 'Cliente');
    await validarMunicipios(this.r.catalogos, d.origenMunicipio, d.destinoMunicipio);
    const datos = await codificar(
      this.r.catalogos,
      { ...definidos(d), vigenteDesde: d.vigenteDesde ?? this.hoy() },
      CATALOGOS,
    );
    await this.sinTraslape({ ...datos, configuracion: datos.configuracion ?? null, vigenteHasta: datos.vigenteHasta ?? null } as Tarifa);
    return this.vista(await this.r.tarifas.insert(datos));
  }

  async editar(id: string, cambios: z.infer<typeof editarTarifaSchema>) {
    const previa = await obtener(this.r.tarifas, id, 'Tarifa');
    await obtener(this.r.clientes, previa.clienteId, 'Cliente', { bloquear: true });
    const datos = definidos(cambios);
    await this.sinTraslape({ ...previa, ...datos } as Tarifa, id);
    return this.vista((await this.r.tarifas.update(id, datos))!);
  }

  async cerrar(id: string) {
    const t = await obtener(this.r.tarifas, id, 'Tarifa', { bloquear: true });
    const hoy = this.hoy();
    if (t.vigenteDesde > hoy) throw conflicto('La vigencia aún no inicia; no se puede cerrar con fecha de hoy');
    if (t.vigenteHasta !== null && t.vigenteHasta <= hoy) return this.vista(t);
    return this.vista((await this.r.tarifas.update(id, { vigenteHasta: hoy }))!);
  }

  async cotizar(d: z.infer<typeof cotizarSchema>) {
    const { configuracion } = await codificar(this.r.catalogos, { configuracion: d.configuracion ?? null }, CATALOGOS);
    const candidatas = await this.r.tarifas.find(
      [
        ...igualdades<Tarifa>({ clienteId: d.clienteId, origenMunicipio: d.origenMunicipio, destinoMunicipio: d.destinoMunicipio }),
        ...vigenteEn(d.fecha ?? this.hoy()),
      ],
      [{ campo: 'vigenteDesde', desc: true }],
    );
    const t =
      candidatas.find((c) => configuracion !== null && c.configuracion === configuracion) ??
      candidatas.find((c) => c.configuracion === null);
    if (!t) throw noEncontrado('No hay tarifa vigente para esa ruta');
    return {
      tarifaId: t.id,
      valorFlete: t.valorFlete,
      unidadCobro: t.unidadCobro,
      vigenteDesde: t.vigenteDesde,
      vigenteHasta: t.vigenteHasta,
    };
  }

  private async sinTraslape(nueva: Tarifa, excluir?: string) {
    if (nueva.vigenteHasta !== null && nueva.vigenteHasta < nueva.vigenteDesde) {
      throw invalido('vigenteHasta no puede ser anterior a vigenteDesde');
    }
    const mismas = await this.r.tarifas.find(
      igualdades<Tarifa>({
        clienteId: nueva.clienteId,
        origenMunicipio: nueva.origenMunicipio,
        destinoMunicipio: nueva.destinoMunicipio,
      }),
    );
    const traslapa = mismas.some(
      (t) =>
        t.id !== excluir &&
        t.configuracion === nueva.configuracion &&
        t.vigenteDesde <= (nueva.vigenteHasta ?? '9999-12-31') &&
        nueva.vigenteDesde <= (t.vigenteHasta ?? '9999-12-31'),
    );
    if (traslapa) throw conflicto('La vigencia se traslapa con otra tarifa del mismo cliente, ruta y configuración');
  }

  private async vista(t: Tarifa) {
    return (await decodificar(this.r.catalogos, [t], CATALOGOS))[0]!;
  }
}
