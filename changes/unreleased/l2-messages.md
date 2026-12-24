### Added

- **Evidence for Messenger writes (SEC-03).** The approval prompt and the preview of `facebook_send_message` show the recipient's name and the whole text (or the whole attachment URL), `facebook_react_to_message` the name and the message reacted to, `facebook_upload_message_attachment` the URL, and `facebook_delete_label` the label name. With only a `recipient_id`, the preview makes one extra read to find the name; if it fails, the evidence says that the name is not known.
- **A conversation that another app controls is a typed refusal.** When Conversation Routing gives the thread to another app (code 10, subcode 2018300), a send or a reaction returns `reason: "thread_owned_by_other_app"` with what a Page admin can do. The error signature comes from developer reports and is not confirmed live (`verified: false`); it is also not known whether the Meta Business Agent answers with the same subcode.
- **`facebook_send_message` and `facebook_delete_label` declare an `outputSchema`** (the write envelope).

### Changed

- **BREAKING: every `facebook_send_message` needs a human's approval (SD-1).** Its tier is now `irreversible`, because a sent message has no unsend. Preview and apply with `plan_id` is no longer enough: the client asks its user, or the operator supplies `confirm_token`. An agent that sends in two steps today now gets a prompt; with a client that cannot prompt and without `FB_CONFIRM_TOKEN` the send is refused with `confirmation_denied`. `FB_WRITE_MODE` does not change this.
- **BREAKING: `facebook_list_conversations` and `facebook_get_conversation` return their rows in one untrusted-content envelope.** `conversations[]` is now `conversations.content[]` and `messages[]` is now `messages.content[]`. The rendered `untrusted` string of each row is gone: `snippet`, `participantNames`, `body`, `fromName` and `attachmentNames` are fields of the row, and each entry of `reactions` carries its own `reaction` instead of an `index`. One warning per list leaves room for more rows (AUX-02).
- **`facebook_react_to_message` and `facebook_upload_message_attachment` are outbound writes (SEC-01).** Once untrusted content has entered the session they need a preview and a human's approval; before that they behave as before. Both accept `confirm_token`.
- **`facebook_save_reply` and `facebook_delete_saved_reply` advertise `destructiveHint: true`,** because they can replace or remove a saved reply.
- **The advice for a closed 24-hour window is corrected (META-06).** It names what Meta allows outside the window (`HUMAN_AGENT`, templates) and says that this server supports neither. A closed window is still refused before anything is sent.
- **Label descriptions say what a label may describe (LEG-07):** the conversation or order, never a sensitive trait of the person.

### Deprecated

- **`user_id` of `facebook_list_conversations` and `psid` of `facebook_list_labels` and `facebook_assign_label` are now `recipient_id` (AUX-07).** The old names keep working.
