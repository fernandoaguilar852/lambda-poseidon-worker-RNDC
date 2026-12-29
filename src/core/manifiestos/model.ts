import type { EstadoDocumento } from '../remesas/model.js';

export interface Manifiesto {
  id: string;
  viajeId: string | null;
  consecutivo: string;
  tipoOperacion: string;
  fechaExpedicion: string;
  origenMunicipio: string;
  destinoMunicipio: string;
  viaCodigo: string | null;
  titularId: string;
  vehiculoId: string;
  remolqueId: string | null;
  conductorId: string;
  conductor2Id: string | null;
  fletePactado: number;
  retencionFuente: number;
  retencionIca: number;
  valorNeto: number;
  anticipo: number;
  saldo: number;
  parametrosAplicados: Record<string, unknown>;
  pagoSaldoMunicipio: string | null;
  pagoSaldoFecha: string | null;
  responsablePagoCargue: string | null;
  responsablePagoDescargue: string | null;
  nitMonitoreoFlota: string | null;
  aceptacionElectronica: boolean;
  observaciones: string | null;
  estado: EstadoDocumento;
  radicado: number | null;
  autorizacion: string | null;
  seguridadQr: string | null;
  rndcError: string | null;
  radicadoAt: string | null;
  anulacionEstado: 'PENDIENTE' | 'RECHAZADA' | null;
  anulacionMotivo: string | null;
  anulacionObservaciones: string | null;
  anulacionError: string | null;
  anulacionRadicado: number | null;
  anulacionSolicitadaPor: string | null;
  anuladoAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ManifiestoRemesa {
  /** Igual a remesaId: una remesa pertenece a lo sumo a un manifiesto. */
  id: string;
  manifiestoId: string;
  remesaId: string;
  orden: number;
}

export interface CumplidoManifiesto {
  id: string;
  manifiestoId: string;
  tipo: 'NORMAL' | 'SUSPENSION';
  motivoSuspension: string | null;
  consecuenciaSuspension: string | null;
  fechaEntregaDocumentos: string | null;
  valorAdicionalFlete: number;
  valorAdicionalHorasCargue: number;
  valorAdicionalHorasDescargue: number;
  motivoValorAdicional: string | null;
  valorDescuentoFlete: number;
  motivoDescuento: string | null;
  valorSobreAnticipo: number;
  observaciones: string | null;
  estado: Exclude<EstadoDocumento, 'ANULADO'>;
  radicado: number | null;
  rndcError: string | null;
  radicadoAt: string | null;
  createdAt: string;
  updatedAt: string;
}
