export interface Vehiculo {
  id: string;
  placa: string;
  esRemolque: boolean;
  configuracion: string | null;
  marca: string | null;
  linea: string | null;
  anioFabricacion: number | null;
  propietarioId: string | null;
  tenedorId: string | null;
  combustible: string | null;
  pesoVacioKg: number | null;
  capacidadKg: number | null;
  color: string | null;
  carroceria: string | null;
  soatAseguradoraNit: string | null;
  soatNumero: string | null;
  soatVence: string | null;
  activo: boolean;
  rndcSincronizadoAt: string | null;
  rndcPayloadHash: string | null;
  createdAt: string;
  updatedAt: string;
}
