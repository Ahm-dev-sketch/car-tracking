export interface ApiErrorPayload {
  errorCode?: string;
  message?: string;
}

export async function readErrorPayload(res: Response): Promise<ApiErrorPayload | null> {
  const text = await res.text();
  if (!text) return null;
  try {
    const json = JSON.parse(text) as {
      errorCode?: string;
      error?: { code?: string; message?: string };
      message?: string;
    };
    return {
      errorCode: json.errorCode ?? json.error?.code,
      message: json.error?.message ?? json.message ?? text,
    };
  } catch {
    return { message: text };
  }
}
