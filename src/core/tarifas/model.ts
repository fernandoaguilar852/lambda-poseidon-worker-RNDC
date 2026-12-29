export interface Tarifa {
  id: string;
  clienteId: string;
  origenMunicipio: string;
  destinoMunicipio: string;
  configuracion: string | null;
  valorFlete: number;
  unidadCobro: 'VIAJE' | 'CAJA' | 'KILOGRAMO';
  vigenteDesde: string;
  vigenteHasta: string | null;
  createdAt: string;
  updatedAt: string;
}
