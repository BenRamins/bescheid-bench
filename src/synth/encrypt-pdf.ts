import { createHash } from 'node:crypto';

/**
 * A minimal password-protected PDF, built by hand.
 *
 * One of the three adversarial files has to actually refuse to open without a
 * password — otherwise the pipeline's `OcrFailure: password_protected` branch is
 * never exercised by the corpus. No library in this stack writes encrypted PDFs,
 * so this implements the standard security handler at revision 2 (40-bit RC4)
 * from ISO 32000-1 § 7.6.3 directly: Algorithm 3 for /O, Algorithm 2 for the
 * file key, Algorithm 4 for /U, Algorithm 1 for the per-object key.
 *
 * RC4 is long broken, which is exactly why it is safe to write here: this is a
 * test fixture whose only job is to be unopenable, not to protect anything.
 */

const PAD = Uint8Array.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

/** Fixed so the adversarial file is byte-reproducible across runs. */
const FILE_ID = Uint8Array.from([
  0xbe, 0x5c, 0x4d, 0x11, 0x9a, 0x03, 0x47, 0x2f, 0x81, 0x6d, 0xe4, 0x70, 0x2c, 0x55, 0xa8, 0x13,
]);

export function rc4(key: Uint8Array, data: Uint8Array): Uint8Array {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 0xff;
    [s[i], s[j]] = [s[j]!, s[i]!];
  }
  const out = new Uint8Array(data.length);
  let a = 0;
  let b = 0;
  for (let k = 0; k < data.length; k++) {
    a = (a + 1) & 0xff;
    b = (b + s[a]!) & 0xff;
    [s[a], s[b]] = [s[b]!, s[a]!];
    out[k] = data[k]! ^ s[(s[a]! + s[b]!) & 0xff]!;
  }
  return out;
}

function md5(...parts: Uint8Array[]): Uint8Array {
  const hash = createHash('md5');
  for (const part of parts) hash.update(part);
  return new Uint8Array(hash.digest());
}

function padPassword(password: string): Uint8Array {
  const bytes = new TextEncoder().encode(password);
  const out = new Uint8Array(32);
  const take = Math.min(32, bytes.length);
  out.set(bytes.subarray(0, take), 0);
  out.set(PAD.subarray(0, 32 - take), take);
  return out;
}

function int32le(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setInt32(0, value, true);
  return out;
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Algorithm 3: the /O entry. */
function ownerEntry(ownerPassword: string, userPassword: string): Uint8Array {
  const key = md5(padPassword(ownerPassword)).subarray(0, 5);
  return rc4(key, padPassword(userPassword));
}

/** Algorithm 2: the 40-bit file encryption key. */
function fileKey(userPassword: string, owner: Uint8Array, permissions: number): Uint8Array {
  return md5(padPassword(userPassword), owner, int32le(permissions), FILE_ID).subarray(0, 5);
}

/** Algorithm 1: the per-object key. */
function objectKey(key: Uint8Array, objectNumber: number, generation: number): Uint8Array {
  const extra = Uint8Array.from([
    objectNumber & 0xff,
    (objectNumber >> 8) & 0xff,
    (objectNumber >> 16) & 0xff,
    generation & 0xff,
    (generation >> 8) & 0xff,
  ]);
  return md5(key, extra).subarray(0, Math.min(key.length + 5, 16));
}

/**
 * Build a one-page PDF encrypted with `password`, which a reader must supply to
 * open the file at all.
 */
export function buildEncryptedPdf(password = 'geheim'): Uint8Array {
  const permissions = -1;
  const owner = ownerEntry(password, password);
  const key = fileKey(password, owner, permissions);
  const user = rc4(key, PAD);

  const content = new TextEncoder().encode(
    'BT /F1 12 Tf 72 760 Td (Dieses Dokument ist kennwortgeschuetzt.) Tj ET\n',
  );
  const encryptedContent = rc4(objectKey(key, 4, 0), content);

  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R ' +
      '/Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${encryptedContent.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Filter /Standard /V 1 /R 2 /O <${hex(owner)}> /U <${hex(user)}> /P ${permissions} >>`,
  ];

  const chunks: Uint8Array[] = [];
  const encoder = new TextEncoder();
  let offset = 0;
  const offsets: number[] = [];

  const push = (bytes: Uint8Array): void => {
    chunks.push(bytes);
    offset += bytes.length;
  };
  const pushText = (text: string): void => push(encoder.encode(text));

  pushText('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  objects.forEach((body, index) => {
    const number = index + 1;
    offsets[number] = offset;
    pushText(`${number} 0 obj\n${body}\n`);
    if (number === 4) {
      pushText('stream\n');
      push(encryptedContent);
      pushText('\nendstream\n');
    }
    pushText('endobj\n');
  });

  const xrefOffset = offset;
  const rows = [
    '0000000000 65535 f \n',
    ...objects.map((_, index) => `${String(offsets[index + 1]).padStart(10, '0')} 00000 n \n`),
  ];
  pushText(`xref\n0 ${objects.length + 1}\n${rows.join('')}`);
  pushText(
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 6 0 R ` +
      `/ID [<${hex(FILE_ID)}> <${hex(FILE_ID)}>] >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );

  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
