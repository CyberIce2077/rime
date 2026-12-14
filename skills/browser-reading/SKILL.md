---
name: browser-reading
description: How the helper reads web pages with few tokens: find first, then a part of the page, a full snapshot last.
agents: ops
always: true
---
Browser pages are big (a Teams page is ~18k tokens) and every later step re-reads them, so look at as little as you can. Opening or clicking doesn't return the page: after it, use browser_find for the text you need (names, "unread", a subject); then browser_snapshot with target (one element) or depth (a few levels); a full browser_snapshot only when nothing smaller answers the task. Use browser_take_screenshot only when the task is about how the page looks.
