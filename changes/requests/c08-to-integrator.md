# C08 → integrator: open owner questions on the taint latch

C08 took the fail-closed default in each case. The owner decides whether it stays.

1. **Latch scope.** The latch is per server process, so on the HTTP transport one client that
   reads untrusted content latches every later session. Confirm whether it should be per MCP
   session.
2. **Confirming without elicitation.** An outbound tool that does not already accept
   `confirm_token` can only be confirmed by elicitation. A lane that opts a tool in should spread
   `confirmableWriteArgs`.
3. **Quoted markers.** The latch also sets on server text that merely quotes the
   untrusted-content markers. This over-confirms but never under-confirms.
