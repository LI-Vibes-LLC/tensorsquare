// The public halves of the keys that sign new versions. The private halves are not in this repository, and never on a server.
// Two of them, so that one can be lost or stolen: a version signed with the other one replaces both. Made by scripts/release.mjs.
export const KEYS: readonly string[] = [
  'MCowBQYDK2VwAyEA3C6X86s65qzlTxJs3RQCB4iebrHaxr/v8z14dJfF/rs=',
  'MCowBQYDK2VwAyEAoWN4cDeq82gfj9c40fr7pFQT1sWTqyTuGjY7342XAlU=',
];
