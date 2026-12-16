import { z } from 'zod';
import { paginationSchema } from '../shared/pagination.js';

const fecha = z.iso.date();
const valor = z.json().refine((v) => v !== null, 'no puede ser null');

export const crearParametroSchema = z.strictObject({
  clave: z.string().trim().min(1).max(100),
  valor,
  vigenteDesde: fecha.optional(),
  vigenteHasta: fecha.nullable().optional(),
});

export const editarParametroSchema = z
  .strictObject({ valor: valor.optional(), vigenteHasta: fecha.nullable().optional() })
  .refine((v) => Object.keys(v).length > 0, 'envíe al menos un campo: valor o vigenteHasta');

export const filtrosParametroSchema = paginationSchema.extend({
  clave: z.string().min(1).optional(),
  vigenteEn: fecha.optional(),
});

export type CrearParametro = z.infer<typeof crearParametroSchema>;
export type EditarParametro = z.infer<typeof editarParametroSchema>;
export type FiltrosParametro = z.infer<typeof filtrosParametroSchema>;
