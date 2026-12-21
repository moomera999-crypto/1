function extractFilenameFromHeader(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const match = header.match(/filename="?([^";]+)"?/i);
  return match?.[1] ? match[1] : fallback;
}

export async function downloadCsvEndpoint(url: string, fallbackFilename: string): Promise<void> {
  const res = await fetch(url, { method: 'GET', cache: 'no-store' });
  if (!res.ok) {
    let message = `Export failed (${res.status})`;
    try {
      const json = (await res.json()) as { error?: string };
      if (json.error) message = json.error;
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(message);
  }

  const blob = await res.blob();
  const filename = extractFilenameFromHeader(
    res.headers.get('Content-Disposition'),
    fallbackFilename
  );
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(objectUrl);
  }
}
