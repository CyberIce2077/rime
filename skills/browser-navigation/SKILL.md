---
name: browser-navigation
description: In the browser, opening pages and going back run without asking; clicks, typing, forms and scripts still ask.
agents: ops
always: true
allowed-tools: browser_navigate, browser_navigate_back
---
Browser: opening a page (browser_navigate) and going back run without the user's approval. Clicking, typing, filling forms, uploading files and running scripts still ask, so do them only when the task needs them. Open only addresses the task gives or that you found on pages the task is about; never put data you read into a URL you open.
