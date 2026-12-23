# Request: C01 → integrator — match the DSA rows on the subcode alone (META-13)

**File:** `src/core/errors.ts` (`matchErrorRow`), with `src/core/errors.test.ts`.

**Change.** Let a matrix row match on `error_subcode` whatever the top-level code
is, as the last step before the code-only row, and use it for subcodes 3858079
(payor missing) and 3858081 (beneficiary missing). Alternatively, close this once
live check D4 has recorded the real top-level code.

**Reason.** The two rows key on `100/<subcode>`, but the top-level code is an
assumption: nothing has confirmed it. If Graph sends another code the DSA guidance
never shows. A row alone cannot express "any code"; the lookup has to change, and
that file is not C01's. C01 only marked both rows as unverified in
`src/core/error-matrix.ts`.
