import type { JSX } from "preact";

/** The Terafactory wordmark (corners and name) in the theme's variant, and the square mark where the rail is too narrow for it. */
export function BrandLogo(): JSX.Element {
  return (
    <>
      <img class="brand__logo brand__logo--dark" src="/assets/brand/terafactory-primary.svg" alt="" width="148" height="26" />
      <img class="brand__logo brand__logo--light" src="/assets/brand/terafactory-inverse.svg" alt="" width="148" height="26" />
      <img class="brand__mark" src="/assets/brand/terafactory-mark.svg" alt="" width="28" height="28" />
      <span class="visually-hidden">Terafactory</span>
    </>
  );
}
