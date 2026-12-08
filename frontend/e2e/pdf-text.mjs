/**
 * The text of one of the server's PDFs (backend/src/pdf.rs): what it prints.
 *
 * The backend writes its PDFs with pdf-writer, uncompressed, in the standard
 * fonts with WinAnsiEncoding: every run of text is a string in a content
 * stream, literal `(...)` when it is ASCII and hexadecimal `<...>` otherwise.
 * This reads them all, in order, the same way `pdf::textos` does on the
 * server, so the end-to-end tests can check what a client's PDF says (its
 * figures, its digest, its seal) and what it must never say.
 */

const winAnsi = new TextDecoder("windows-1252");
const ESCAPES = { 0x6e: 0x0a, 0x72: 0x0d, 0x74: 0x09, 0x62: 0x08, 0x66: 0x0c };
const isOctal = (b) => b >= 0x30 && b <= 0x37;
const isHex = (b) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);
const isSpace = (b) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09 || b === 0x0c || b === 0x00;

/** Every string of the PDF, decoded from WinAnsi. */
export function pdfTexts(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x28) {
      // A literal string: nested parentheses balance, a backslash escapes.
      const s = [];
      let depth = 1;
      for (i++; i < bytes.length; i++) {
        const b = bytes[i];
        if (b === 0x5c && i + 1 < bytes.length) {
          const n = bytes[++i];
          if (ESCAPES[n] !== undefined) {
            s.push(ESCAPES[n]);
          } else if (isOctal(n)) {
            let v = n - 0x30;
            for (let k = 0; k < 2 && i + 1 < bytes.length && isOctal(bytes[i + 1]); k++)
              v = v * 8 + (bytes[++i] - 0x30);
            s.push(v & 0xff);
          } else {
            s.push(n);
          }
        } else if (b === 0x28) {
          depth++;
          s.push(b);
        } else if (b === 0x29) {
          if (--depth === 0) break;
          s.push(b);
        } else {
          s.push(b);
        }
      }
      out.push(winAnsi.decode(Uint8Array.from(s)));
    } else if (bytes[i] === 0x3c) {
      // `<<` opens a dictionary; `<` and hex digits up to `>`, a string.
      if (bytes[i + 1] === 0x3c) {
        i++;
        continue;
      }
      let j = i + 1;
      const digits = [];
      while (j < bytes.length && (isHex(bytes[j]) || isSpace(bytes[j]))) {
        if (isHex(bytes[j])) digits.push(bytes[j]);
        j++;
      }
      if (bytes[j] !== 0x3e) continue;
      if (digits.length % 2 === 1) digits.push(0x30);
      const hex = String.fromCharCode(...digits);
      out.push(winAnsi.decode(Uint8Array.from(Buffer.from(hex, "hex"))));
      i = j;
    }
  }
  return out;
}

/** The PDF's text as one string, a line per string. */
export function pdfText(bytes) {
  return pdfTexts(bytes).join("\n");
}
