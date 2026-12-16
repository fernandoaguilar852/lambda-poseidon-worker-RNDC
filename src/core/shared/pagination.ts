import { z } from 'zod';

export const paginationSchema = z.object({
  pageSize: z.coerce.number().int().min(1).max(200),
  pageNumber: z.coerce.number().int().min(1),
});

export type PageRequest = z.infer<typeof paginationSchema>;

export interface Page<T> {
  data: T[];
  pagination: { totalElement: number; pageSize: number; pageNumber: number; hasMoreElements: boolean };
}

export function toPage<T>(data: T[], totalElement: number, { pageSize, pageNumber }: PageRequest): Page<T> {
  return {
    data,
    pagination: { totalElement, pageSize, pageNumber, hasMoreElements: pageNumber * pageSize < totalElement },
  };
}
