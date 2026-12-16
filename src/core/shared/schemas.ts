import { z } from 'zod';

export const id = z.uuid();
export const fecha = z.iso.date();
export const fechaHora = z.iso.datetime({ offset: true });
export const municipio = z.string().regex(/^\d{8}$/, 'código DANE de 8 dígitos');
export const texto = z.string().trim().min(1).max(200);
export const textoLargo = z.string().trim().max(2000);
export const dinero = z.number().nonnegative().max(999_999_999_999).multipleOf(0.01);
export const cantidad = z.number().positive().max(99_999_999);
export const tipoId = z.enum(['C', 'N', 'E', 'P', 'T']);
/** Por `PUT` solo se reactiva; desactivar es `DELETE` (admin y sin documentos abiertos). */
export const reactivar = z.literal(true, 'solo admite true; para desactivar use DELETE');
export const booleanoQuery = z.stringbool();
