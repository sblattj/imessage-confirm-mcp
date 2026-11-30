// Decode the typedstream `attributedBody` blob Messages stores when `message.text` is NULL.
// Recent macOS versions often leave `text` empty and store the body only in this blob.
// Format: "NSString", then a 0x2b ('+') marker, then a length, then that many UTF-8 bytes.
//   len < 0x80  -> the byte itself
//   len == 0x81 -> uint16 LE follows
//   len == 0x82 -> uint32 LE follows
export function decodeAttributedBody(blob: Uint8Array | null | undefined): string | null {
  if (!blob || blob.length === 0) return null;
  const buf = Buffer.from(blob);
  const marker = buf.indexOf("NSString", 0, "utf8");
  if (marker === -1) return null;
  let i = buf.indexOf(0x2b, marker);
  if (i === -1) return null;
  i += 1;
  let len: number | undefined = buf[i];
  if (len === undefined) return null;
  i += 1;
  if (len === 0x81) {
    if (i + 2 > buf.length) return null;
    len = buf.readUInt16LE(i);
    i += 2;
  } else if (len === 0x82) {
    if (i + 4 > buf.length) return null;
    len = buf.readUInt32LE(i);
    i += 4;
  }
  if (!len || i + len > buf.length) return null;
  return buf.subarray(i, i + len).toString("utf8");
}

/** Body text of a message row: `text` when present, else the decoded `attributedBody`. */
export function bodyOf(text: string | null | undefined, attributedBody: Uint8Array | null | undefined): string | null {
  if (text != null && text !== "") return text;
  return decodeAttributedBody(attributedBody);
}

/** Build a minimal typedstream-like blob for tests (same framing the decoder reads). */
export function encodeAttributedBodyForTests(s: string): Uint8Array {
  const body = Buffer.from(s, "utf8");
  let len: Buffer;
  if (body.length < 0x80) len = Buffer.from([body.length]);
  else if (body.length <= 0xffff) {
    len = Buffer.alloc(3);
    len[0] = 0x81;
    len.writeUInt16LE(body.length, 1);
  } else {
    len = Buffer.alloc(5);
    len[0] = 0x82;
    len.writeUInt32LE(body.length, 1);
  }
  const head = Buffer.from("\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01", "latin1");
  const tail = Buffer.from("\x86\x84\x02iI\x01", "latin1");
  return new Uint8Array(Buffer.concat([head, Buffer.from([0x2b]), len, body, tail]));
}
