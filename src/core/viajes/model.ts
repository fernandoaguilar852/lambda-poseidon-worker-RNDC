export type EstadoViaje =
  | 'BORRADOR'
  | 'REMESA_PENDIENTE'
  | 'REMESA_RADICADA'
  | 'MANIFIESTO_PENDIENTE'
  | 'MANIFIESTO_RADICADO'
  | 'REMESA_CUMPLIDA'
  | 'CUMPLIDO'
  | 'ANULADO'
  | 'ERROR_RNDC';

export interface Viaje {
  id: string;
  clienteId: string;
  origenMunicipio: string;
  destinoMunicipio: string;
  vehiculoId: string;
  remolqueId: string | null;
  conductorId: string;
  estado: EstadoViaje;
  estadoAntesError: string | null;
  anulacionEstado: 'PENDIENTE' | 'RECHAZADA' | null;
  anulacionMotivo: string | null;
  anulacionObservaciones: string | null;
  anulacionError: string | null;
  valorCobrado: number;
  valorPagadoTercero: number;
  pesoKg: number | null;
  observaciones: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}
