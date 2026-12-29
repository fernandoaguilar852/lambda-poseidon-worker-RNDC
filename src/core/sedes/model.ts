export interface Sede {
  id: string;
  terceroId: string;
  codSede: string;
  nombre: string;
  municipio: string | null;
  direccion: string | null;
  latitud: number | null;
  longitud: number | null;
  activo: boolean;
  rndcSincronizadoAt: string | null;
  rndcPayloadHash: string | null;
  createdAt: string;
  updatedAt: string;
}
