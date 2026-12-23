# D06 → integrator: remove the 0.8.0 version notes when the next release is cut

README and the site are published from `main`, but release 0.8.0 does not know
`FB_TOOL_PACKAGES_READONLY`, `FB_TOOL_PACKAGES_DENY`, `FB_HTTP_BEARER` or
`FB_CONFIRM_TOKEN_MODE`. D06 added version notes for its users. They are wrong as soon as
the next release is out.

**Request:** the I-task that cuts the next release removes all seven notes in the same
change. Each follows this marker; remove the marker too:

```html
<!-- version-note: remove when the next release is cut -->
```

| File              | Place                                               | Remove                                                        |
| ----------------- | --------------------------------------------------- | ------------------------------------------------------------- |
| `README.md`       | "Renamed variables (1.x → 2.0)", before the table   | the block quote                                               |
| `README.md`       | "Tools", after the first paragraph                  | the block quote                                               |
| `README.md`       | "A one-time code per write (recommended)" list item | its last paragraph, "Not in release 0.8.0: …"                 |
| `docs/index.html` | install step "Point your client at it"              | the `note warn` paragraph                                     |
| `docs/index.html` | `#capabilities`, under the introduction             | the `note warn` paragraph                                     |
| `docs/index.html` | card "Confirmation happens out of band"             | the `note warn` paragraph                                     |
| `docs/index.html` | "The HTTP transport fails closed" list item         | the sentence "On release 0.8.0 …"; keep the closing `</span>` |

Afterwards `grep -rn "version-note" README.md docs/index.html` prints nothing. Keep the
migration table itself.
