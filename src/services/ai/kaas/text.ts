// File: text.ts
// Path: src/services/ai/kaas/text.ts
// Two small text helpers shared by the KaaS mail files.

export const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
export const words = (s: string) => (s.match(/[\p{L}\p{N}]+/gu) ?? []).length;
