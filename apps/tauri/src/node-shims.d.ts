/** Minimal node surface for TEST-ONLY file reads — the app config ships
 * no @types/node (the bundle never needs it); vitest injects the real
 * `node:fs` at runtime (#2310 U12's sample↔binary desync gate). */
declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function readdirSync(
    path: string,
    opts: { withFileTypes: true },
  ): { name: string; isDirectory(): boolean }[];
}
declare module "node:path" {
  export function join(...parts: string[]): string;
}
declare const process: { cwd(): string };
