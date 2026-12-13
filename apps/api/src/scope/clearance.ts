/**
 * Sensitivity clearance from the token's roles (ADR-006 D-P6-7). Platform tokens carry no clearance claim; the routes
 * used to read a per-user clearance field that no token ever set, so every caller fell back to INTERNAL.
 *
 * Mapping (packages/api-core CLEARANCE_BY_ROLE, highest wins; unknown roles add nothing):
 *   admin  -> SEALED    (sees every sensitivity level)
 *   editor -> INTERNAL
 *   viewer -> INTERNAL
 *   none   -> INTERNAL  (the floor every signed-in officer had before)
 * RESTRICTED and SEALED documents stay reachable for non-admins through explicit access_grant rows, as before.
 * Clearance never widens the split-corpus scope (document-scope.ts): it filters by sensitivity inside that scope.
 */
import type { FastifyRequest } from "fastify";
import { clearanceFromRoles } from "@puda/api-core";

export function clearanceOf(request: Pick<FastifyRequest, "authUser">): string {
  return clearanceFromRoles(request.authUser?.roles ?? []);
}
