/** Errores de dominio. No conocen HTTP: la API los traduce a códigos de estado. */
export type DomainErrorKind = 'validacion' | 'no_encontrado' | 'conflicto' | 'regla';

export class DomainError extends Error {
  constructor(
    readonly kind: DomainErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export const invalido = (m: string) => new DomainError('validacion', m);
export const noEncontrado = (m: string) => new DomainError('no_encontrado', m);
export const conflicto = (m: string) => new DomainError('conflicto', m);
export const regla = (m: string) => new DomainError('regla', m);
