// The simplified TensorBank mark, from branding/tensorbank-icon-simple-*.svg (cropped to its paths).
// Its colour follows the theme through --brand.

export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg className="logo" width={Math.round((size * 302) / 320)} height={size} viewBox="127 280 302 320" aria-hidden="true" focusable="false">
      <path d="M337 280C347 280 352 286 352 296V331C352 340 347 345 338 345H232C203 345 191 361 191 388V468C191 483 197 490 212 490H304C314 490 320 495 320 503C320 515 308 523 295 523H202L188 539H176C143 539 127 516 127 482V349C127 307 153 280 191 280Z" />
      <path d="M364 341C399 341 429 357 429 385V545C429 577 404 600 370 600H229C218 600 211 589 211 576V554C211 542 222 535 239 535H325C341 535 349 526 349 511V408C349 400 344 395 335 395H252C245 395 242 400 242 408V466C242 472 239 475 233 475H221C215 475 212 470 212 464V396C212 374 224 364 246 364H335C347 364 357 355 364 341Z" />
    </svg>
  );
}

/** The full wordmark; the variant matching the current theme is shown. */
export function Wordmark() {
  return (
    <span className="wordmark">
      <img className="only-dark" src="/brand/wordmark-dark.png" alt="TensorBank" width={320} height={80} />
      <img className="only-light" src="/brand/wordmark-light.png" alt="TensorBank" width={320} height={80} />
    </span>
  );
}
