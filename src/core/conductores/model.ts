export interface Conductor {
  id: string;
  terceroId: string;
  numLicencia: string | null;
  categoriaLicencia: string | null;
  licenciaVence: string | null;
  activo: boolean;
  createdAt: string;
  updatedAt: string;
}
