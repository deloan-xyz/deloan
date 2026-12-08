// A realm's address, derived the way gno.land derives it:
// bech32("g", sha256("pkgPath:" + path)[:20]), as scripts/pkgaddr.py does.
// The app approves this address, never one a node reports.

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function polymod(values) {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= gen[i];
  }
  return chk;
}

export function bech32(hrp, bytes) {
  const data = [];
  let acc = 0, bits = 0;
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffff; // at most 4 bits are left over between bytes
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      data.push((acc >>> bits) & 31);
    }
  }
  if (bits) data.push((acc << (5 - bits)) & 31);
  const codes = [...hrp].map((c) => c.charCodeAt(0));
  const exp = [...codes.map((c) => c >> 5), 0, ...codes.map((c) => c & 31)];
  const pm = polymod([...exp, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const chk = [0, 1, 2, 3, 4, 5].map((i) => (pm >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...chk].map((d) => CHARSET[d]).join("")}`;
}

export async function pkgAddress(path) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("This browser cannot check the market contract's address on a page served without HTTPS.");
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(`pkgPath:${path}`));
  return bech32("g", new Uint8Array(digest).slice(0, 20));
}
