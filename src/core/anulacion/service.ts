import { z } from 'zod';
import type { Manifiesto } from '../manifiestos/model.js';
import type { Remesa } from '../remesas/model.js';
import { conflicto, invalido } from '../shared/errors.js';
import type { Repos } from '../shared/ports.js';
import { texto } from '../shared/schemas.js';
import { obtener } from '../shared/util.js';

export const anularSchema = z.strictObject({
  motivo: texto,
  observaciones: z.string().trim().min(1).max(200),
});
type Anular = z.infer<typeof anularSchema>;

type Tipo = 'remesa' | 'manifiesto';
const PROCESO = { remesa: 9, manifiesto: 32 } as const;
const CATALOGO = { remesa: 'motivo_anulacion_remesa', manifiesto: 'motivo_anulacion_manifiesto' } as const;
const almacen = (r: Repos, tipo: Tipo) => (tipo === 'remesa' ? r.remesas : r.manifiestos);

async function validarMotivo(r: Repos, tipo: Tipo, motivo: string): Promise<void> {
  if (!(await r.catalogos.codigo(CATALOGO[tipo], motivo))) {
    throw invalido(`motivo no es válido: ver GET /catalogos/${CATALOGO[tipo]}`);
  }
}

/** Marca el documento radicado y encola su anulación. */
async function pedir(r: Repos, tipo: Tipo, doc: Remesa | Manifiesto, motivo: string, observaciones: string, usuarioId: string | null) {
  await almacen(r, tipo).update(doc.id, {
    anulacionEstado: 'PENDIENTE',
    anulacionMotivo: motivo,
    anulacionObservaciones: observaciones,
    anulacionSolicitadaPor: usuarioId,
    anulacionError: null,
  });
  const job = await r.jobs.encolar({ proceso: PROCESO[tipo], documentoTipo: tipo, documentoId: doc.id, clave: doc.consecutivo });
  return { ...job, documento: tipo, documentoId: doc.id, proceso: PROCESO[tipo] };
}

const manifiestoActivo = async (r: Repos, viajeId: string) =>
  (
    await r.manifiestos.find([
      { campo: 'viajeId', op: 'eq', valor: viajeId },
      { campo: 'estado', op: 'ne', valor: 'ANULADO' },
    ])
  )[0];

const remesasActivas = (r: Repos, viajeId: string) =>
  r.remesas.find(
    [
      { campo: 'viajeId', op: 'eq', valor: viajeId },
      { campo: 'estado', op: 'ne', valor: 'ANULADO' },
    ],
    [{ campo: 'consecutivo' }],
  );

/** Un viaje sin manifiesto pero con sus remesas radicadas queda listo para expedir otro. */
async function alQuedarSinManifiesto(r: Repos, viajeId: string): Promise<void> {
  if (await manifiestoActivo(r, viajeId)) return;
  const remesas = await remesasActivas(r, viajeId);
  if (remesas.length && remesas.every((x) => x.estado === 'RADICADO')) {
    await r.viajes.update(viajeId, { estado: 'REMESA_RADICADA', estadoAntesError: null });
  }
}

/**
 * Siguiente paso de la anulación de un viaje: primero el manifiesto (el RNDC no anula remesas asociadas),
 * luego las remesas y al final el viaje. Lo que nunca se radicó se anula sin llamar al RNDC. El viaje debe
 * estar bloqueado.
 */
export async function avanzarAnulacion(r: Repos, viajeId: string, usuarioId: string | null = null) {
  const viaje = await r.viajes.get(viajeId);
  if (viaje?.anulacionEstado !== 'PENDIENTE') return [];
  const motivo = viaje.anulacionMotivo!;
  const observaciones = viaje.anulacionObservaciones!;
  const anulado = { estado: 'ANULADO' as const, anuladoAt: new Date().toISOString(), rndcError: null };

  const manifiesto = await manifiestoActivo(r, viajeId);
  if (manifiesto?.estado === 'RADICADO') {
    if (manifiesto.anulacionEstado === 'PENDIENTE') return [];
    return [await pedir(r, 'manifiesto', manifiesto, motivo, observaciones, usuarioId ?? viaje.createdBy)];
  }
  if (manifiesto) await r.manifiestos.update(manifiesto.id, anulado);

  const jobs = [];
  let pendientes = 0;
  for (const remesa of await remesasActivas(r, viajeId)) {
    if (remesa.estado !== 'RADICADO') await r.remesas.update(remesa.id, anulado);
    else {
      pendientes++;
      if (remesa.anulacionEstado !== 'PENDIENTE') {
        jobs.push(await pedir(r, 'remesa', remesa, motivo, observaciones, usuarioId ?? viaje.createdBy));
      }
    }
  }
  if (!pendientes) {
    await r.viajes.update(viajeId, { estado: 'ANULADO', estadoAntesError: null, anulacionEstado: null, anulacionError: null });
  }
  return jobs;
}

/** El RNDC aceptó la anulación. El viaje del documento debe estar bloqueado. */
export async function anulacionAceptada(r: Repos, tipo: Tipo, id: string, radicado: number): Promise<void> {
  const doc = (await almacen(r, tipo).update(id, {
    estado: 'ANULADO',
    anulacionEstado: null,
    anulacionError: null,
    anulacionRadicado: radicado,
    anuladoAt: new Date().toISOString(),
    rndcError: null,
  }))!;
  if (!doc.viajeId) return;
  if (tipo === 'manifiesto') await alQuedarSinManifiesto(r, doc.viajeId);
  await avanzarAnulacion(r, doc.viajeId, doc.anulacionSolicitadaPor);
}

/** El RNDC la rechazó o no respondió: el documento sigue radicado y se puede volver a pedir. */
export async function anulacionRechazada(r: Repos, tipo: Tipo, id: string, mensaje: string): Promise<void> {
  const doc = (await almacen(r, tipo).update(id, { anulacionEstado: 'RECHAZADA', anulacionError: mensaje }))!;
  if (!doc.viajeId) return;
  const viaje = await r.viajes.get(doc.viajeId);
  if (viaje?.anulacionEstado === 'PENDIENTE') {
    await r.viajes.update(viaje.id, { anulacionEstado: 'RECHAZADA', anulacionError: `${doc.consecutivo}: ${mensaje}` });
  }
}

export class AnulacionService {
  constructor(
    private readonly r: Repos,
    private readonly usuarioId: string | null = null,
  ) {}

  async viaje(id: string, d: Anular) {
    const viaje = await obtener(this.r.viajes, id, 'Viaje', { bloquear: true });
    if (['ANULADO', 'CUMPLIDO', 'REMESA_CUMPLIDA'].includes(viaje.estado)) throw conflicto(`El viaje está en estado ${viaje.estado}`);
    if (viaje.anulacionEstado === 'PENDIENTE') throw conflicto('El viaje ya tiene una anulación en trámite');
    // El motivo del viaje se usa para la remesa y el manifiesto: debe existir en ambos catálogos.
    await validarMotivo(this.r, 'remesa', d.motivo);
    await validarMotivo(this.r, 'manifiesto', d.motivo);
    const remesas = await this.bloquearRemesas(id);
    const manifiesto = await manifiestoActivo(this.r, id);
    if (manifiesto) await this.r.manifiestos.get(manifiesto.id, { bloquear: true });
    if ([...remesas, ...(manifiesto ? [manifiesto] : [])].some((x) => x.estado === 'EN_COLA' || x.anulacionEstado === 'PENDIENTE')) {
      throw conflicto('Hay envíos al RNDC en curso; espere su resultado');
    }
    await this.exigirSinCumplidos(remesas.map((x) => x.id), manifiesto?.id);
    await this.r.viajes.update(id, {
      anulacionEstado: 'PENDIENTE',
      anulacionMotivo: d.motivo,
      anulacionObservaciones: d.observaciones,
      anulacionError: null,
    });
    return { jobs: await avanzarAnulacion(this.r, id, this.usuarioId) };
  }

  async manifiesto(id: string, d: Anular) {
    // Orden de bloqueo: viaje → remesas → manifiesto.
    const previo = await obtener(this.r.manifiestos, id, 'Manifiesto');
    if (previo.viajeId) await this.r.viajes.get(previo.viajeId, { bloquear: true });
    const vinculos = await this.r.manifiestoRemesas.find([{ campo: 'manifiestoId', op: 'eq', valor: id }]);
    for (const x of vinculos.map((v) => v.remesaId).sort()) await this.r.remesas.get(x, { bloquear: true });
    const manifiesto = await obtener(this.r.manifiestos, id, 'Manifiesto', { bloquear: true });
    this.exigirAnulable(manifiesto, 'El manifiesto');
    await validarMotivo(this.r, 'manifiesto', d.motivo);
    await this.exigirSinCumplidos(vinculos.map((v) => v.remesaId), id);
    return pedir(this.r, 'manifiesto', manifiesto, d.motivo, d.observaciones, this.usuarioId);
  }

  async remesa(id: string, d: Anular) {
    const previa = await obtener(this.r.remesas, id, 'Remesa');
    if (previa.viajeId) await this.r.viajes.get(previa.viajeId, { bloquear: true });
    const remesa = await obtener(this.r.remesas, id, 'Remesa', { bloquear: true });
    this.exigirAnulable(remesa, 'La remesa');
    await validarMotivo(this.r, 'remesa', d.motivo);
    const [vinculo] = await this.r.manifiestoRemesas.find([{ campo: 'remesaId', op: 'eq', valor: id }]);
    const manifiesto = vinculo && (await this.r.manifiestos.get(vinculo.manifiestoId));
    if (manifiesto && manifiesto.estado !== 'ANULADO') {
      throw conflicto(`La remesa está en el manifiesto ${manifiesto.consecutivo}: anule primero el manifiesto o el viaje`);
    }
    await this.exigirSinCumplidos([id]);
    return pedir(this.r, 'remesa', remesa, d.motivo, d.observaciones, this.usuarioId);
  }

  private exigirAnulable(doc: Remesa | Manifiesto, nombre: string): void {
    if (doc.estado !== 'RADICADO') throw conflicto(`${nombre} no está radicado en el RNDC (estado ${doc.estado})`);
    if (doc.anulacionEstado === 'PENDIENTE') throw conflicto(`${nombre} ya tiene una anulación en trámite`);
  }

  /** Los cumplidos se anulan en el portal del RNDC (fuera de alcance). */
  private async exigirSinCumplidos(remesaIds: string[], manifiestoId?: string): Promise<void> {
    const vivos = ['EN_COLA', 'RADICADO'];
    const deRemesa = await this.r.cumplidosRemesa.find([{ campo: 'remesaId', op: 'in', valor: remesaIds }]);
    const deManifiesto = manifiestoId
      ? await this.r.cumplidosManifiesto.find([{ campo: 'manifiestoId', op: 'eq', valor: manifiestoId }])
      : [];
    if ([...deRemesa, ...deManifiesto].some((c) => vivos.includes(c.estado))) {
      throw conflicto('Hay cumplidos registrados; anúlelos primero en el portal del RNDC');
    }
  }

  private async bloquearRemesas(viajeId: string) {
    const ids = (await remesasActivas(this.r, viajeId)).map((x) => x.id);
    for (const id of [...ids].sort()) await this.r.remesas.get(id, { bloquear: true });
    return remesasActivas(this.r, viajeId);
  }
}
