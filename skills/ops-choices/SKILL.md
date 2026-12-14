---
name: ops-choices
description: Use when the user asks you to act on one of their emails, chats, messages, issues or documents without naming exactly which one (e.g. "reply to one of my recent emails", "comment on one of my issues"). Tells you how to hand it to ops so the user picks the item.
agents: main
---
# Acting on an item the user hasn't named

1. Make ONE `ops` call. Put the user's whole request in the task, word for word, plus what to report back.
   Example task: "The user said: 'Draft a reply to one of my recent Outlook emails saying I'll get back to them tomorrow.' Find their recent emails, ask the user which one with your ask tool, then do it. Report which item and what was done."
2. Do NOT call ops first just to list the items.
3. Do NOT use your own `ask` tool to pick the item, and don't tell the helper to pick one itself. The helper shows the choices to the user and asks them.
4. When the ops answer comes back, report it to the user in a line or two. Don't call ops again unless the answer says something is still open.
