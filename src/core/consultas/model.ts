export interface Job {
  id: string;
  proceso: number;
  documentoTipo:
    | 'remesa'
    | 'manifiesto'
    | 'cumplido_remesa'
    | 'cumplido_manifiesto'
    | 'tercero'
    | 'vehiculo'
    | 'sede_tercero';
  documentoId: string;
  clave: string;
  ambiente: string;
  estado: 'EN_COLA' | 'PROCESANDO' | 'OK' | 'RECHAZADO' | 'ERROR_REINTENTABLE' | 'DLQ';
  intentos: number;
  proximoIntentoAt: string | null;
  ultimoError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Transaccion {
  id: string;
  jobId: string | null;
  proceso: number;
  tipoSolicitud: number;
  ambiente: string;
  requestXml: string;
  responseXml: string | null;
  radicado: number | null;
  errorCodigo: string | null;
  errorMensaje: string | null;
  duracionMs: number | null;
  createdAt: string;
}

export interface Usuario {
  id: string;
  cognitoSub: string;
  email: string;
  rol: string;
  activo: boolean;
}

export interface Tenant {
  id: string;
  nit: string;
  razonSocial: string;
  prefijoConsecutivo: string;
}

export interface Municipio {
  codigo: string;
  nombre: string;
  departamento: string;
}

export interface EntradaCatalogo {
  codigo: string;
  alias: string;
  descripcion: string;
}
