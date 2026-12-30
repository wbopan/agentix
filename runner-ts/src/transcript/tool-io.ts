import type { ToolIO } from "@agentix/protocol";

// Slice only the ends of a potentially huge result. Keep whole UTF-8 characters.
function bounded(text: string, bytes: number): string {
  if (text.length <= bytes && Buffer.byteLength(text) <= bytes) return text;
  const gap = "\n…\n";
  const n = Math.floor((bytes - Buffer.byteLength(gap)) / 2);
  const head = Buffer.from(text.slice(0, n + 1));
  const tail = Buffer.from(text.slice(-n - 1));
  let end = n, start = tail.length - n;
  while ((head[end] & 0xc0) === 0x80) end--;
  while ((tail[start] & 0xc0) === 0x80) start++;
  return head.toString("utf8", 0, end) + gap + tail.toString("utf8", start);
}

export const sensitiveFile = /\.(?:env|pem|key)\b|\bid_(?:rsa|ed25519|ecdsa|dsa)/i;

// Only called on a transient detail read. Never retain raw results in the session.
export function toolIO(args: Record<string, unknown>, command: string | undefined, output: string, result?: unknown): ToolIO {
  const io: ToolIO = {};
  const path = args.file_path || args.Path || args.path || args.TargetFile;
  const cmd = command || args.CommandLine;
  const input = cmd || path || args.Query || args.query;
  if (typeof input === "string" && input) io.input = bounded(input, 768);
  // Inspect the original path and command before clipping. Keep credential file
  // contents local even if the tool reports them as an error.
  if (output && ![path, cmd, args.CommandLine].some(v => typeof v === "string" && sensitiveFile.test(v))) io.output = bounded(output, 2048);
  const data = result as { exit_code?: number; exitCode?: number; metadata?: { exit_code?: number } } | undefined;
  const code = data?.metadata?.exit_code ?? data?.exit_code ?? data?.exitCode;
  if (Number.isSafeInteger(code)) io.exit_code = code;
  else if (cmd) {
    // Recognize engine headers only. A matching line inside stdout may be from a nested process.
    const match = /^(?:Exit code:? |(?:Chunk ID: [^\n]+\n)?(?:Wall time: [^\n]+\n)?Process exited with code )(-?\d+)(?:\r?\n|$)/.exec(output);
    if (match && Number.isSafeInteger(Number(match[1]))) io.exit_code = Number(match[1]);
  }
  return io;
}
