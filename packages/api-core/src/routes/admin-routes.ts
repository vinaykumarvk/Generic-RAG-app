import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { QueryFn } from "../types";
import { send403, send404 } from "../errors";

export interface AdminRouteDeps {
  queryFn: QueryFn;
}

function requireAdmin(request: FastifyRequest, reply: FastifyReply): boolean {
  const roles = request.authUser?.roles ?? [];
  if (!roles.includes("ADMINISTRATOR") && !roles.includes("PLATFORM_ADMINISTRATOR")) {
    send403(reply, "FORBIDDEN", "Administrator access required");
    return false;
  }
  return true;
}

export function createAdminRoutes(deps: AdminRouteDeps) {
  const { queryFn } = deps;

  return async function registerAdminRoutes(app: FastifyInstance): Promise<void> {
    app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
      if (!requireAdmin(request, reply)) return;
    });

    app.get("/api/v1/users", async () => {
      const result = await queryFn(
        `SELECT u.user_id, u.username, u.full_name, u.user_type, u.is_active, u.created_at,
                COALESCE(array_agg(r.role_key) FILTER (WHERE r.role_key IS NOT NULL), '{}') AS roles
         FROM user_account u
         LEFT JOIN user_role ur ON ur.user_id = u.user_id
         LEFT JOIN role r ON r.role_id = ur.role_id
         GROUP BY u.user_id
         ORDER BY u.created_at DESC`,
      );
      return { users: result.rows, total: result.rows.length };
    });

    // POST /api/v1/users (local user with a password) is removed: users are platform accounts and their
    // Knowledge profile is created from the first verified access token (ADR-006 D-P6-6, OD-1).

    app.put("/api/v1/users/:id/role", {
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
        body: { type: "object", additionalProperties: false, required: ["roleId"], properties: {
          roleId: { type: "string" },
          action: { type: "string", enum: ["assign", "revoke"] },
          permissionSetJson: { type: "object", additionalProperties: true },
        } },
      },
    }, async (request, reply) => {
      const { id } = request.params as { id: string };
      const { roleId, action, permissionSetJson } = request.body as { roleId: string; action?: "assign" | "revoke"; permissionSetJson?: Record<string, unknown> };

      if (id === request.authUser?.userId) {
        return send403(reply, "SELF_ROLE_CHANGE", "Cannot modify your own roles");
      }

      const userCheck = await queryFn(`SELECT 1 FROM user_account WHERE user_id = $1`, [id]);
      if (userCheck.rows.length === 0) {
        return send404(reply, "USER_NOT_FOUND", "User not found");
      }

      const roleCheck = await queryFn(`SELECT role_id FROM role WHERE role_id = $1`, [roleId]);
      if (roleCheck.rows.length === 0) {
        return send404(reply, "ROLE_NOT_FOUND", "Role not found");
      }

      if (action === "revoke") {
        await queryFn(`DELETE FROM user_role WHERE user_id = $1 AND role_id = $2`, [id, roleId]);
      } else {
        // FR-14 AC-03: Support permission_set_json on role assignment
        await queryFn(
          `INSERT INTO user_role (user_id, role_id, permission_set_json) VALUES ($1, $2, $3)
           ON CONFLICT (user_id, role_id) DO UPDATE SET permission_set_json = COALESCE($3, user_role.permission_set_json)`,
          [id, roleId, permissionSetJson ? JSON.stringify(permissionSetJson) : null],
        );
      }

      return { success: true };
    });
  };
}
