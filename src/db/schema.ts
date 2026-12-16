// Tipos del esquema de la BD. El archivo original no viene en la entrega (los tipos se borran al compilar).
// Las consultas usan nombres de tabla/columna controlados en repositories/columnas.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Database = Record<string, any>;
export type Rol = 'admin' | 'despachador' | 'consulta' | 'conductor';
