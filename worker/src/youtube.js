// Shared by the scheduled collector and Studio's YouTube search tools.
export async function youtubeData(resource, { access, key } = {}) {
  if (!access && !key) throw new Error("Connect YouTube in Settings → Connections.");
  const url = new URL("https://www.googleapis.com/youtube/v3/" + resource);
  const headers = {};
  if (access) headers.authorization = "Bearer " + access;
  else url.searchParams.set("key", key);
  const response = await fetch(url.href, { headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("YouTube: " + (data.error?.message || response.status));
  return data;
}
