/**
 * Embedded license texts for production-closure packages that ship NO license
 * file in their published npm tarball (T7.2 F1).
 *
 * `third-party-notices.mjs` looks for a license file in every installed
 * closure package first; only when none exists does it fall back to this map
 * (keyed by the exact `name@version`) and reproduce the complete license text
 * in `THIRD-PARTY-NOTICES.md` section 2.1. `host-bundle.test.ts` imports this
 * map to verify that every package of the closure is covered either by an
 * installed license file or by an entry here.
 *
 * The key is version-specific on purpose: an entry is valid only for the
 * installed version whose text it was verified against. If a closure package
 * changes version and still ships no license file, the generator fails and
 * asks for a fresh text here (it never guesses a license text).
 *
 * Current state (2026-12-27, 102-package closure of the 12 runtime
 * dependencies): only `saxes@5.0.1` has no license file. It is a transitive
 * dependency of `word-extractor@1.0.4`, and its npm tarball contains just
 * `package.json`, `README.md`, `saxes.d.ts`, `saxes.js` and `saxes.js.map`.
 * `pnpm -r licenses list --json` reports `license: "ISC"`,
 * `author: "Louis-Dominique Dubeau"`.
 */

export const EMBEDDED_LICENSE_TEXTS = {
  'saxes@5.0.1': {
    license: 'ISC',
    author: 'Louis-Dominique Dubeau <ldd@lddubeau.com>',
    copyright: 'Louis-Dominique Dubeau and contributors (upstream ISC notice: Copyright (c) Contributors)',
    source: 'https://github.com/lddubeau/saxes/blob/v5.0.1/LICENSE',
    note:
      'The npm tarball of saxes@5.0.1 contains no LICENSE file. This is the complete upstream LICENSE at tag v5.0.1, reproduced verbatim: the ISC license of saxes, the ISC license of sax-js (from which saxes was forked) and the historical MIT notice for Mathias Bynens\' String.fromCodePoint.',
    text: `The ISC License

Copyright (c) Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

====

The following license is the one that governed sax, from which saxes
was forked. Isaac Schlueter is not *directly* involved with saxes so
don't go bugging him for saxes issues.

The ISC License

Copyright (c) Isaac Z. Schlueter and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

====

\`String.fromCodePoint\` by Mathias Bynens is no longer used, but it can
still be found in old commits. It was once used according to terms of
MIT License, as follows:

    Copyright Mathias Bynens <https://mathiasbynens.be/>

    Permission is hereby granted, free of charge, to any person obtaining
    a copy of this software and associated documentation files (the
    "Software"), to deal in the Software without restriction, including
    without limitation the rights to use, copy, modify, merge, publish,
    distribute, sublicense, and/or sell copies of the Software, and to
    permit persons to whom the Software is furnished to do so, subject to
    the following conditions:

    The above copyright notice and this permission notice shall be
    included in all copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
    EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
    MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
    NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
    LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
    OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
    WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`,
  },
};
