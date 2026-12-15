/**
 * Filter worker (#2084) — the Flutter isolate's Tauri twin. Rows above the
 * threshold are evaluated off the main thread; the request/response shapes
 * live in gridFilterEngine.ts.
 */
import { filterRowIndices } from "./gridFilterEngine";

type FilterWorkerRequest = {
  id: number;
  filterText: string;
  columns: string[];
  rows: string[][];
};

type FilterWorkerResponse = { id: number; indices: number[] };

self.addEventListener("message", (ev: MessageEvent<FilterWorkerRequest>) => {
  const req = ev.data;
  const indices = filterRowIndices(req.filterText, req.columns, req.rows);
  const response: FilterWorkerResponse = { id: req.id, indices };
  (self as unknown as Worker).postMessage(response);
});