import { setCurrentUserId } from "~/lib/session";

export async function createFormRequest(
  userId?: number,
  fields: Record<string, string> = {}
) {
  const headers = new Headers();
  if (userId)
    headers.set(
      "Cookie",
      await setCurrentUserId(new Request("https://cadence.test"), userId)
    );
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return new Request("https://cadence.test", {
    method: "POST",
    headers,
    body: form,
  });
}
