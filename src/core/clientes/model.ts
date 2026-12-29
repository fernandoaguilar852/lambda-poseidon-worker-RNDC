export interface Cliente {
  id: string;
  terceroId: string;
  condiciones: Record<string, unknown>;
  activo: boolean;
  createdAt: string;
  updatedAt: string;
}
