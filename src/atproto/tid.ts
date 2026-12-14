/**
 * AT Protocol Timestamp Identifier (TID) generator & validator.
 * Spec: https://atproto.com/specs/tid
 * 13-character base32-sortable string encoding 53-bit microsecond timestamp + 10-bit clock ID.
 */

const S32_CHAR = "234567abcdefghijklmnopqrstuvwxyz";
const TID_REGEX = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;

let lastTimestampUs = 0;
let clockId: number | null = null;

function getClockId(): number {
  if (clockId === null) {
    const buf = new Uint16Array(1);
    globalThis.crypto.getRandomValues(buf);
    clockId = buf[0] & 0x3ff; // 10 bits (0..1023)
  }
  return clockId;
}

function encodeS32(value: bigint, length: number): string {
  let remaining = value;
  const chars = new Array<string>(length);
  for (let i = length - 1; i >= 0; i--) {
    chars[i] = S32_CHAR[Number(remaining & 31n)];
    remaining >>= 5n;
  }
  return chars.join("");
}

/**
 * Generates a strictly monotonic, spec-valid 13-character ATProto TID.
 */
export function mintTid(): string {
  let nowUs = Date.now() * 1000;
  if (nowUs <= lastTimestampUs) {
    nowUs = lastTimestampUs + 1;
  }
  lastTimestampUs = nowUs;

  const tsPart = encodeS32(BigInt(nowUs), 11);
  const clockPart = encodeS32(BigInt(getClockId()), 2);
  return tsPart + clockPart;
}

/**
 * Returns true if `rkey` is a valid 13-char ATProto TID (and not a legacy path-hashed key).
 */
export function isTid(rkey: string): boolean {
  return TID_REGEX.test(rkey);
}
