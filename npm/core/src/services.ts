import type { PilelyService } from "./types.js";

/** The five reserved service labels, checked at runtime wherever a service
 *  name decides a host. */
export const SERVICES: readonly PilelyService[] = [
  "simple-db",
  "simple-db-v3",
  "simple-group",
  "simple-email",
  "simple-limiter",
];
