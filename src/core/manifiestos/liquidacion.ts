import { z } from 'zod';
import { invalido, regla } from '../shared/errors.js';
import type { Repos } from '../shared/ports.js';

export const CLAVE_RETENCION_FUENTE = 'retencion_fuente_pct';
export const CLAVE_RETENCION_ICA = 'retencion_ica_por_mil';

const porcentaje = z.number().min(0).max(100);
/** Máximo de la tarifa de ICA por mil que admite el RNDC (manual v3.0), con dos decimales. */
export const MAXIMO_ICA_POR_MIL = 20;
const porMil = z.number().min(0).max(MAXIMO_ICA_POR_MIL).multipleOf(0.01);
const redondear = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
/** Las retenciones se liquidan al peso (decisión 2026-11-30); el flete y el anticipo admiten centavos. */
const alPeso = (n: number) => Math.round(n + 1e-7);

async function parametroVigente(r: Repos, clave: string, fecha: string, esquema: z.ZodNumber): Promise<number> {
  const { items } = await r.parametros.list({ clave, vigenteEn: fecha, pageSize: 1, pageNumber: 1 });
  if (!items[0]) throw regla(`Falta el parámetro ${clave} vigente en ${fecha}`);
  const valor = esquema.safeParse(items[0].valor);
  if (!valor.success) throw regla(`El parámetro ${clave} no tiene un valor numérico válido (el de ICA va de 0 a 20 por mil, con máximo dos decimales)`);
  return valor.data;
}

/** D9: el servidor calcula retenciones, neto y saldo con los parámetros vigentes del tenant. */
export async function liquidar(r: Repos, d: { fletePactado: number; anticipo: number; fecha: string }) {
  const pctFuente = await parametroVigente(r, CLAVE_RETENCION_FUENTE, d.fecha, porcentaje);
  const icaPorMil = await parametroVigente(r, CLAVE_RETENCION_ICA, d.fecha, porMil);
  const retencionFuente = alPeso((d.fletePactado * pctFuente) / 100);
  const retencionIca = alPeso((d.fletePactado * icaPorMil) / 1000);
  const valorNeto = redondear(d.fletePactado - retencionFuente - retencionIca);
  if (d.anticipo > valorNeto) throw invalido(`El anticipo no puede superar el valor neto (${valorNeto})`);
  return {
    fletePactado: d.fletePactado,
    anticipo: d.anticipo,
    retencionFuente,
    retencionIca,
    valorNeto,
    saldo: redondear(valorNeto - d.anticipo),
    parametrosAplicados: { [CLAVE_RETENCION_FUENTE]: pctFuente, [CLAVE_RETENCION_ICA]: icaPorMil },
  };
}
