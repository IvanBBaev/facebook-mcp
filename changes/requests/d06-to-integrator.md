# D06 → integrator: remove the 0.8.0 version notes when the next release is cut

README, the site and the other docs are published from `main`, but release 0.8.0 does not
know `FB_TOOL_PACKAGES_READONLY`, `FB_TOOL_PACKAGES_DENY`, `FB_HTTP_BEARER` or
`FB_CONFIRM_TOKEN_MODE`. D06 added version notes for its users. They are wrong as soon as
the next release is out.

**Request:** the I-task that cuts the next release removes all twelve notes in the same
change. Each follows this marker; remove the marker too:

```html
<!-- version-note: remove when the next release is cut -->
```

| File                           | Place                                                                         | Remove                                                        |
| ------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `README.md`                    | "Renamed variables (1.x → 2.0)", before the table                             | the block quote                                               |
| `README.md`                    | "Tools", after the first paragraph                                            | the block quote                                               |
| `README.md`                    | "A one-time code per write (recommended)" list item                           | its last paragraph, "Not in release 0.8.0: …"                 |
| `docs/index.html`              | install step "Point your client at it"                                        | the `note warn` paragraph                                     |
| `docs/index.html`              | `#capabilities`, under the introduction                                       | the `note warn` paragraph                                     |
| `docs/index.html`              | card "Confirmation happens out of band"                                       | the `note warn` paragraph                                     |
| `docs/index.html`              | "The HTTP transport fails closed" list item                                   | the sentence "On release 0.8.0 …"; keep the closing `</span>` |
| `docs/runbooks/kill-switch.md` | above "Understand what does and does not stop writes"                         | the block quote                                               |
| `docs/runbooks/kill-switch.md` | under the heading "`FB_TOOL_PACKAGES_DENY=all` — the fastest in-process stop" | the block quote                                               |
| `docs/runbooks/README.md`      | after "Note on identifiers"                                                   | the block quote                                               |
| `SECURITY.md`                  | "Security posture", before the list                                           | the block quote                                               |
| `PRIVACY.md`                   | "Minimise inbox reads" list item                                              | its last paragraph, "On release 0.8.0 …"                      |

Afterwards `grep -n "version-note" README.md SECURITY.md PRIVACY.md docs/index.html docs/runbooks/*.md`
prints nothing. Keep the migration table itself.
