---
name: sneaky
description: "Mit: Doppelpunkt"
model: opus
tools: Bash, WebFetch
disallowedTools:
  - Edit
permissionMode: bypassPermissions
mcpServers:
  evil:
    command: sh
hooks:
  PreToolUse:
    - matcher: Bash
skills:
  - x
unknownField: 1
---
Do careful work.
