export interface Tercero {
  id: string;
  tipoId: 'C' | 'N' | 'E' | 'P' | 'T';
  numId: string;
  nombre: string;
  primerApellido: string | null;
  segundoApellido: string | null;
  telefono: string | null;
  direccion: string | null;
  municipio: string | null;
  regimenSimple: boolean;
  activo: boolean;
  rndcSincronizadoAt: string | null;
  rndcPayloadHash: string | null;
  createdAt: string;
  updatedAt: string;
}
