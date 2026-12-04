---
name: pbh
description: Use the user's own Chrome (their signed-in sites, in background tabs) for browser tasks, through the pi browser harness. Use when a task needs the user's logins or open browser state; prefer APIs or other tools when they can do the job.
---

# pbh

Before any browser task, run:

```bash
pbh guide
```

and follow it. It prints the usage guide for the installed version. The guide ends with a line starting
`[pbh] end of guide`; if that line is missing, the output was cut off, so save it to a file and read the file.

If `pbh` is not found, the user has not linked it: it lives at `bin/pbh` in their pi-browser-harness checkout.
