export interface Parametro {
  id: string;
  clave: string;
  valor: unknown;
  /** YYYY-MM-DD */
  vigenteDesde: string;
  vigenteHasta: string | null;
  createdAt: string;
}
