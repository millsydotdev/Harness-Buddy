export const MCP_SESSION_REQUEST_ID_LIMITS = Object.freeze({
  maxIds: 100_000,
  maxEncodedBytes: 4 * 1024 * 1024
});

export type McpRequestIdReservation =
  | { status: 'reserved'; key: string; idBytes: number; nextBytes: number }
  | { status: 'duplicate'; key: string; idBytes: number; nextBytes: number }
  | { status: 'count-limit'; key: string; idBytes: number; nextBytes: number }
  | { status: 'byte-limit'; key: string; idBytes: number; nextBytes: number };

export function assessMcpRequestIdReservation(
  usedIds: ReadonlySet<string>,
  usedBytes: number,
  id: string | number,
  limits: { maxIds: number; maxEncodedBytes: number } = MCP_SESSION_REQUEST_ID_LIMITS
): McpRequestIdReservation {
  const key = JSON.stringify(id);
  const idBytes = Buffer.byteLength(key, 'utf8');
  const nextBytes = usedBytes + idBytes;
  if (usedIds.has(key)) return { status: 'duplicate', key, idBytes, nextBytes };
  if (usedIds.size >= limits.maxIds) return { status: 'count-limit', key, idBytes, nextBytes };
  if (nextBytes > limits.maxEncodedBytes) return { status: 'byte-limit', key, idBytes, nextBytes };
  return { status: 'reserved', key, idBytes, nextBytes };
}
