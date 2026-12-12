// Module marks. TensorSquare's is its simplified mark (branding/tensorsquare-icon-simple-*.svg),
// drawn as one even-odd path rather than the files' mask so several on a page never share an id; it takes the
// theme's --brand colour (#24baff dark, #1256be light, as the two files are).
// TensorBank's is its simplified mark, as in TensorBank (branding/tensorbank-icon-simple-*.svg).

export function SquareMark({ size = 20 }: { size?: number }) {
  return (
    <svg className="module-mark" width={Math.round((size * 288) / 260)} height={size} viewBox="0 0 288 260" aria-hidden="true" focusable="false">
      <path
        fillRule="evenodd"
        d="M36 0H252A36 36 0 0 1 288 36V224A36 36 0 0 1 252 260H245V160H220V260H36A36 36 0 0 1 0 224V36A36 36 0 0 1 36 0Z M61 55H224A6 6 0 0 1 230 61V160H220V174Q220 160 206 160H184Q170 160 170 174V195H61A6 6 0 0 1 55 189V61A6 6 0 0 1 61 55Z"
      />
    </svg>
  );
}

/**
 * TensorHall's mark (brand kit v1.1, branding/tensorhall-mark-*.svg; the kit's TensorHallIcon.tsx): its
 * three paths, flat, in the theme's --brand colour. The kit's rule binds everywhere it is drawn: never a checkmark, a
 * status dot or a badge on it or beside it (it would read as a passed evaluation); the Hall's counts and alerts go in its
 * own navigation.
 */
export function HallMark({ size = 20 }: { size?: number }) {
  return (
    <svg className="module-mark hall-mark" width={size} height={size} viewBox="0 0 64 64" fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M26 8H14C11.791 8 10 9.791 10 12V52C10 54.209 11.791 56 14 56H26V46H20V18H26Z" />
      <path d="M38 8H50C52.209 8 54 9.791 54 12V52C54 54.209 52.209 56 50 56H38V46H44V18H38Z" />
      <path d="M20 27H44V37H20Z" />
    </svg>
  );
}

export function BankMark({ size = 20 }: { size?: number }) {
  return (
    <svg className="logo" width={Math.round((size * 302) / 320)} height={size} viewBox="127 280 302 320" aria-hidden="true" focusable="false">
      <path d="M337 280C347 280 352 286 352 296V331C352 340 347 345 338 345H232C203 345 191 361 191 388V468C191 483 197 490 212 490H304C314 490 320 495 320 503C320 515 308 523 295 523H202L188 539H176C143 539 127 516 127 482V349C127 307 153 280 191 280Z" />
      <path d="M364 341C399 341 429 357 429 385V545C429 577 404 600 370 600H229C218 600 211 589 211 576V554C211 542 222 535 239 535H325C341 535 349 526 349 511V408C349 400 344 395 335 395H252C245 395 242 400 242 408V466C242 472 239 475 233 475H221C215 475 212 470 212 464V396C212 374 224 364 246 364H335C347 364 357 355 364 341Z" />
    </svg>
  );
}
