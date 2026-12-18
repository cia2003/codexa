export async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const configuredUrl = process.env.NEXT_PUBLIC_API_URL?.trim();

  if (!configuredUrl) {
    throw new Error("NEXT_PUBLIC_API_URL belum dikonfigurasi.");
  }

  const baseUrl = configuredUrl.replace(/\/+$/, "");
  const normalizedPath = path.replace(/^\/+/, "");
  const headers = new Headers(init.headers);

  let response: Response;

  try {
    response = await fetch(`${baseUrl}/${normalizedPath}`, {
      ...init,
      headers,
    });
  } catch {
    throw new Error("Tidak dapat terhubung ke server API.");
  }

  if (
    response.status === 401 &&
    headers.has("Authorization") &&
    typeof window !== "undefined"
  ) {
    window.dispatchEvent(new Event("codexa-auth-expired"));
  }

  let result: unknown;

  try {
    result = await response.json();
  } catch {
    throw new Error("Server mengirim respons yang tidak valid.");
  }

  if (!response.ok) {
    const payload = typeof result === "object" && result !== null
      ? result as { message?: unknown; error?: unknown }
      : {};
    const message = typeof payload.message === "string"
      ? payload.message
      : typeof payload.error === "string"
        ? payload.error
        : "Permintaan ke server gagal.";

    throw new Error(message);
  }

  return result as T;
}

export async function apiFetchBlob(
  path: string,
  init: RequestInit = {},
): Promise<Blob> {
  const configuredUrl = process.env.NEXT_PUBLIC_API_URL?.trim();
  if (!configuredUrl) {
    throw new Error("NEXT_PUBLIC_API_URL belum dikonfigurasi.");
  }

  const baseUrl = configuredUrl.replace(/\/+$/, "");
  const normalizedPath = path.replace(/^\/+/, "");
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/${normalizedPath}`, init);
  } catch {
    throw new Error("Tidak dapat terhubung ke server API.");
  }

  if (
    response.status === 401 &&
    new Headers(init.headers).has("Authorization") &&
    typeof window !== "undefined"
  ) {
    window.dispatchEvent(new Event("codexa-auth-expired"));
  }

  if (!response.ok) {
    let message = "Permintaan ke server API gagal.";
    const payload = await response.json().catch(() => null) as
      | { error?: unknown; message?: unknown }
      | null;
    if (typeof payload?.error === "string") message = payload.error;
    else if (typeof payload?.message === "string") message = payload.message;
    throw new Error(message);
  }

  return response.blob();
}
