/**
 * Clearance comes from the token's roles (ADR-006 D-P6-7). No token carries a clearance claim; before the fix every
 * caller silently fell back to INTERNAL whatever their role.
 */
import { describe, expect, it } from "vitest";
import { clearanceOf } from "../../scope/clearance";

function req(roles: string[] | undefined) {
  return {
    authUser: roles === undefined ? undefined : { userId: "u", userType: "VIEWER", roles, jti: "", unitId: null },
  };
}

describe("clearanceOf(request)", () => {
  it("maps Knowledge roles to a clearance, highest wins", () => {
    expect(clearanceOf(req(["admin"]))).toBe("SEALED");
    expect(clearanceOf(req(["viewer", "admin"]))).toBe("SEALED");
    expect(clearanceOf(req(["editor"]))).toBe("INTERNAL");
    expect(clearanceOf(req(["viewer"]))).toBe("INTERNAL");
  });

  it("keeps the INTERNAL floor for no or unknown roles", () => {
    expect(clearanceOf(req([]))).toBe("INTERNAL");
    expect(clearanceOf(req(["SHO", "DGP"]))).toBe("INTERNAL");
    expect(clearanceOf(req(undefined))).toBe("INTERNAL");
  });

  it("ignores any clearance-like field on the request (roles are the only source)", () => {
    const r = req(["viewer"]) as { authUser: Record<string, unknown> };
    r.authUser.clearance = "SEALED";
    expect(clearanceOf(r as never)).toBe("INTERNAL");
  });
});
