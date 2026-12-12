// A body read into one growing buffer (QC43-4, as QC41-3 for uploads): never kept as the pieces it came in, so an answer
// sent a byte at a time costs what its bytes do, not an object per byte. The callers keep their own size limits.

export class Bytes {
  #buf = Buffer.allocUnsafe(0);
  #n = 0;

  push(c: Buffer): void {
    const need = this.#n + c.length;
    if (need > this.#buf.length) {
      const grown = Buffer.allocUnsafe(Math.max(need, this.#buf.length * 2, 4096));
      this.#buf.copy(grown, 0, 0, this.#n);
      this.#buf = grown;
    }
    c.copy(this.#buf, this.#n);
    this.#n = need;
  }

  get length(): number {
    return this.#n;
  }

  toBuffer(): Buffer {
    return this.#buf.subarray(0, this.#n);
  }
}
