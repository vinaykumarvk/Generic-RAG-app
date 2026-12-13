import React, { createContext, useContext, useState, useCallback, useEffect } from "react";
import { apiFetch, platformSession } from "@/lib/api";
import { leaveToPlatform } from "@/lib/platform-session";

/**
 * The signed-in user's Knowledge profile (ADR-006 D-P6-6, OD-1). Knowledge has no sign-in of its own: the platform
 * signs the user in and sets the pp_at_knowledge access cookie; the profile is created from the first verified request.
 * A 401 is handled by lib/api.ts (D-P1-3: refresh once on TOKEN_EXPIRED, otherwise the platform login page).
 */
interface AuthUser {
  user_id: string;
  username: string;
  email: string | null;
  full_name: string;
  user_type: string;
}

interface AuthContextValue {
  user: AuthUser | null;
  isLoading: boolean;
  /** Leaves Knowledge for the platform, where the platform session is ended. */
  logout: () => Promise<void>;
  isAdmin: boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    localStorage.removeItem("intellirag_token");

    async function bootstrapAuth() {
      try {
        const currentUser = await apiFetch<AuthUser | null>("/api/knowledge/v1/users/me");
        if (!cancelled) setUser(currentUser);
      } catch {
        // A 401 has already sent the browser to the platform login; anything else shows the sign-in notice.
        if (!cancelled) setUser(null);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }

    void bootstrapAuth();
    return () => { cancelled = true; };
  }, []);

  const logout = useCallback(async () => {
    localStorage.removeItem("intellirag_token");
    setUser(null);
    leaveToPlatform(platformSession);
  }, []);

  const isAdmin = user?.user_type === "ADMIN";

  return (
    <AuthContext.Provider value={{ user, isLoading, logout, isAdmin }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
