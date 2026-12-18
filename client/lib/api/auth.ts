import { apiFetch } from "@/lib/api";

const AUTH_STORAGE_KEY = "codexa-auth";
const AUTH_EXPIRED_EVENT = "codexa-auth-expired";

export type AuthUser = {
  id: string;
  email: string;
  display_name: string | null;
};

export type AuthResponse = {
  status: "success";
  message: string;
  user: AuthUser;
  access_token?: string;
  token_type?: "Bearer";
};

async function postAuth(
  endpoint: "login" | "register",
  payload: Record<string, string>,
): Promise<AuthResponse> {
  return apiFetch<AuthResponse>(`/auth/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function registerUser(payload: {
  email: string;
  password: string;
  display_name: string;
}) {
  return postAuth("register", payload);
}

export function loginUser(payload: { email: string; password: string }) {
  return postAuth("login", payload);
}

export function requestPasswordReset(email: string) {
  return apiFetch<{ status: "success"; message: string }>(
    "/auth/forgot-password",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    },
  );
}

export function resetPassword(payload: { token: string; new_password: string }) {
  return apiFetch<{ status: "success"; message: string }>(
    "/auth/reset-password",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
}

async function authenticatedAuthRequest<T>(path: string, init: RequestInit) {
  const accessToken = getStoredAccessToken();
  if (!accessToken) {
    throw new Error("Sesi login tidak ditemukan. Silakan login kembali.");
  }

  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${accessToken}`);

  return apiFetch<T>(path, { ...init, headers });
}

export function changePassword(payload: {
  current_password: string;
  new_password: string;
}) {
  return authenticatedAuthRequest<{ status: "success"; message: string }>(
    "/auth/change-password",
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
}

export function deleteAccount(currentPassword: string) {
  return authenticatedAuthRequest<{ status: "success"; message: string }>(
    "/auth/account",
    {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_password: currentPassword }),
    },
  );
}

export function saveAuthSession(response: AuthResponse) {
  if (!response.access_token) {
    throw new Error("Server tidak mengembalikan token autentikasi.");
  }

  localStorage.setItem(
    AUTH_STORAGE_KEY,
    JSON.stringify({
      accessToken: response.access_token,
      user: response.user,
    }),
  );
  window.dispatchEvent(new Event("codexa-auth-change"));
}

type StoredAuthSession = {
  accessToken?: unknown;
  user?: AuthUser;
};

function readStoredAuthSession(): StoredAuthSession | null {
  const storedSession = localStorage.getItem(AUTH_STORAGE_KEY);
  if (!storedSession) return null;

  try {
    const session: StoredAuthSession = JSON.parse(storedSession);
    if (typeof session.accessToken !== "string" || !session.user) {
      clearAuthSession();
      return null;
    }

    const encodedClaims = session.accessToken.split(".")[1];
    if (!encodedClaims) throw new Error("Invalid access token");
    const base64Claims = encodedClaims
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(encodedClaims.length / 4) * 4, "=");
    const claims = JSON.parse(atob(base64Claims)) as { exp?: unknown };
    if (typeof claims.exp !== "number" || claims.exp * 1000 <= Date.now()) {
      clearAuthSession();
      return null;
    }

    return session;
  } catch {
    clearAuthSession();
    return null;
  }
}

export function getStoredAuthUser(): AuthUser | null {
  return readStoredAuthSession()?.user ?? null;
}

export function getStoredAccessToken(): string | null {
  const accessToken = readStoredAuthSession()?.accessToken;
  return typeof accessToken === "string" ? accessToken : null;
}

export function clearAuthSession() {
  localStorage.removeItem(AUTH_STORAGE_KEY);
  window.dispatchEvent(new Event("codexa-auth-change"));
}

if (typeof window !== "undefined") {
  window.addEventListener(AUTH_EXPIRED_EVENT, clearAuthSession);
}
