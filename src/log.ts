// stderr-only logging (stdout is the MCP channel). Callers pass ids and counts, never message
// text, handles or numbers.
export function log(msg: string) {
  if (process.env.IMESSAGE_MCP_QUIET === "1") return;
  process.stderr.write(`[imessage-mcp] ${msg}\n`);
}
